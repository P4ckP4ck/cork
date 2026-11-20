#!/usr/bin/env node
import path from 'node:path';
import {
  getAgentInstructionStatus,
  injectAgentInstructions,
} from './agent-instructions.js';
import { normalizeProjectPath, probeRunningServer, registerProject } from './registry.js';
import { openBrowser, startServer } from './server.js';
import { BoardStorage } from './storage.js';
import { Actor, AgentInjectResult, Priority } from './types.js';

const BOOLEAN_FLAGS = new Set([
  'help',
  'h',
  'no-open',
  'standalone',
  'open',
  'json',
  'archive',
  'keep',
  'update',
]);

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        const key = arg.slice(2, eqIdx);
        flags[key] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('-')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg.startsWith('-') && arg.length === 2) {
      const key = arg.slice(1);
      const next = argv[i + 1];
      if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('-')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function getFlag(flags: Record<string, string | boolean>, ...names: string[]): string | undefined {
  for (const n of names) {
    if (typeof flags[n] === 'string') return flags[n] as string;
  }
  return undefined;
}

function tryRegisterCurrentProject(): void {
  try {
    registerProject(process.cwd());
  } catch {
    // Non-fatal if global registry directory is unavailable
  }
}

function formatInjectResult(result: AgentInjectResult): string {
  switch (result.status) {
    case 'added':
      return `Added cork agent instructions to ${result.file}.`;
    case 'updated':
      return `Updated cork agent instructions in ${result.file}.`;
    case 'already_present':
      return `Instructions already present in ${result.file}.`;
    case 'error':
      return `Error updating ${result.file}: ${result.error || 'Unknown error'}`;
  }
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = flags['help'] || flags['h'] ? 'help' : positional[0] || 'serve';
  const cwd = process.cwd();
  const storage = new BoardStorage(cwd);

  switch (cmd) {
    case 'serve': {
      const portRaw = getFlag(flags, 'port', 'p');
      const hasExplicitPort = portRaw !== undefined;
      let port = 4173;
      if (portRaw !== undefined) {
        const parsed = Number(portRaw);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          console.error(`Error: Invalid port "${portRaw}".`);
          process.exit(1);
        }
        port = parsed;
      }

      const noOpen = Boolean(flags['no-open']);
      const standalone = Boolean(flags['standalone']);

      if (!hasExplicitPort && !standalone) {
        const running = await probeRunningServer();
        if (running) {
          storage.ensureInitialized();
          tryRegisterCurrentProject();
          const resolvedCwd = normalizeProjectPath(cwd);
          const projectUrl = `${running.url}/?project=${encodeURIComponent(resolvedCwd)}`;
          console.log(`cork already running at ${running.url}`);
          console.log(`Opened project: ${resolvedCwd}`);
          console.log(`URL: ${projectUrl}`);
          if (!noOpen) {
            openBrowser(projectUrl);
          }
          return;
        }
      }

      storage.ensureInitialized();
      tryRegisterCurrentProject();
      await startServer(storage, {
        port,
        shouldOpen: !noOpen,
        registerAsSharedServer: !hasExplicitPort && !standalone,
      });
      break;
    }

    case 'list': {
      const board = storage.readBoard();
      tryRegisterCurrentProject();
      const onlyOpen = Boolean(flags['open']);
      const catFilter = getFlag(flags, 'cat', 'c')?.trim().toLowerCase();
      const prioFilter = getFlag(flags, 'prio', 'p')?.trim().toLowerCase();

      let tasks = onlyOpen ? board.tasks.filter((t) => !t.done) : board.tasks;
      if (catFilter) {
        const matchedCat = board.categories.find(
          (c) => c.id.toLowerCase() === catFilter || c.name.toLowerCase() === catFilter
        );
        tasks = matchedCat ? tasks.filter((t) => t.categoryId === matchedCat.id) : [];
      }
      if (prioFilter && ['low', 'normal', 'high'].includes(prioFilter)) {
        tasks = tasks.filter((t) => t.priority === prioFilter);
      }

      if (flags['json']) {
        console.log(
          JSON.stringify({
            categories: board.categories,
            tasks,
          })
        );
        return;
      }

      const catMap = new Map(board.categories.map((c) => [c.id, c.name]));
      if (tasks.length === 0) {
        console.log('No active tasks.');
        return;
      }
      for (const t of tasks) {
        const status = t.done ? '[x]' : '[ ]';
        const prio = t.priority.toUpperCase().padEnd(6);
        const cat = catMap.get(t.categoryId) || t.categoryId;
        console.log(`${status} ${t.id} | ${prio} | ${cat} | ${t.title}`);
      }
      break;
    }

    case 'add': {
      const title = positional[1] || getFlag(flags, 'title', 't');
      if (!title) {
        console.error(
          'Error: Title is required. Example: cork add "Fix OAuth callback" -c Bugs -p high'
        );
        process.exit(1);
      }
      const category = getFlag(flags, 'cat', 'c');
      const prioRaw = getFlag(flags, 'prio', 'p') || 'normal';
      const priority = (['low', 'normal', 'high'].includes(prioRaw) ? prioRaw : 'normal') as Priority;
      const description = getFlag(flags, 'desc', 'd') || '';
      const by = (getFlag(flags, 'by') === 'agent' ? 'agent' : 'human') as Actor;

      const task = storage.addTask({ title, category, priority, description, createdBy: by });
      tryRegisterCurrentProject();
      console.log(JSON.stringify(task));
      break;
    }

    case 'update': {
      const id = positional[1];
      if (!id) {
        console.error('Error: Task ID is required (e.g. t-101).');
        process.exit(1);
      }
      const prioRaw = getFlag(flags, 'prio', 'p');
      const updated = storage.updateTask(id, {
        title: getFlag(flags, 'title', 't'),
        description: getFlag(flags, 'desc', 'd'),
        category: getFlag(flags, 'cat', 'c'),
        priority:
          prioRaw && ['low', 'normal', 'high'].includes(prioRaw)
            ? (prioRaw as Priority)
            : undefined,
      });
      if (!updated) {
        console.error(`Task ${id} not found.`);
        process.exit(1);
      }
      tryRegisterCurrentProject();
      console.log(JSON.stringify(updated));
      break;
    }

    case 'done': {
      const id = positional[1];
      if (!id) {
        console.error('Error: Task ID is required.');
        process.exit(1);
      }
      const by = (getFlag(flags, 'by') === 'agent' ? 'agent' : 'human') as Actor;
      const updated = storage.updateTask(id, { done: true });
      if (!updated) {
        console.error(`Task ${id} not found.`);
        process.exit(1);
      }
      tryRegisterCurrentProject();
      if (flags['keep']) {
        console.log(JSON.stringify(updated));
      } else {
        const archived = storage.archiveDoneTasks(by, id);
        console.log(JSON.stringify(archived[0] ?? updated));
      }
      break;
    }

    case 'archive': {
      const by = (getFlag(flags, 'by') === 'agent' ? 'agent' : 'human') as Actor;
      const archived = storage.archiveDoneTasks(by);
      tryRegisterCurrentProject();
      console.log(
        `Archived ${archived.length} completed task(s) to ${storage.dirName}/${storage.archiveFilename}.`
      );
      break;
    }

    case 'reopen': {
      const id = positional[1];
      if (!id) {
        console.error('Error: Task ID is required.');
        process.exit(1);
      }
      const restored = storage.reopenTask(id);
      if (!restored) {
        console.error(`Task ${id} not found in backlog or archive.`);
        process.exit(1);
      }
      tryRegisterCurrentProject();
      console.log(JSON.stringify(restored));
      break;
    }

    case 'rm': {
      const id = positional[1];
      if (!id) {
        console.error('Error: Task ID is required.');
        process.exit(1);
      }
      const ok = storage.deleteTask(id);
      if (!ok) {
        console.error(`Task ${id} not found.`);
        process.exit(1);
      }
      tryRegisterCurrentProject();
      console.log(`Deleted task ${id}.`);
      break;
    }

    case 'history':
    case 'archived': {
      const archive = storage.readArchive();
      tryRegisterCurrentProject();
      const search = getFlag(flags, 'search', 's')?.toLowerCase();
      const items = search
        ? archive.archived.filter(
            (t) =>
              t.title.toLowerCase().includes(search) ||
              t.description.toLowerCase().includes(search) ||
              t.id.toLowerCase().includes(search)
          )
        : archive.archived;

      if (flags['json']) {
        console.log(JSON.stringify(items));
        return;
      }
      if (items.length === 0) {
        console.log('No archived tasks found.');
        return;
      }
      for (const t of items) {
        console.log(
          `[ARCHIVE] ${t.id} | ${t.categoryName} | ${t.title} (${t.completedAt.slice(0, 10)})`
        );
      }
      break;
    }

    case 'init-agent': {
      storage.ensureInitialized();
      tryRegisterCurrentProject();
      const updateExisting = Boolean(flags['update']);
      const explicitFile = positional[1];

      const filesToProcess = explicitFile
        ? [explicitFile]
        : (() => {
            const status = getAgentInstructionStatus(cwd);
            const existing = status.targets.filter((t) => t.exists).map((t) => t.file);
            return existing.length > 0 ? existing : ['AGENTS.md'];
          })();

      let hasError = false;
      for (const file of filesToProcess) {
        const result = injectAgentInstructions(cwd, file, { updateExisting });
        if (result.status === 'error') {
          hasError = true;
          console.error(formatInjectResult(result));
        } else {
          console.log(formatInjectResult(result));
        }
      }

      if (hasError) {
        process.exit(1);
      }
      break;
    }

    default:
      console.log(`Usage:
  cork [serve] [--port <n>] [--no-open] [--standalone]
                                     Start board UI (reuses shared server unless --port or --standalone)
  cork list [--json] [--open] [-c <category>] [-p <low|normal|high>]
                                     List active tasks
  cork add "<title>" [-c <category>] [-p low|normal|high] [-d "<details>"] [--by agent]
                                     Add a new task
  cork update <id> [--title ...] [--prio ...] [--cat ...] [--desc ...]
                                     Update an existing task
  cork done <id> [--keep] [--by agent]
                                     Mark a task done and archive automatically (--keep stays in backlog)
  cork archive                       Move all done tasks to ${storage.dirName}/${storage.archiveFilename}
  cork reopen <id>                   Restore task back to active backlog
  cork rm <id>                       Delete task from backlog or archive
  cork archived [--search "..."] [--json]
                                     Search/list archived tasks (alias: history)
  cork init-agent [file] [--update]  Add or update cork instructions for coding agents`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
