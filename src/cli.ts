#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import {
  getAgentInstructionStatus,
  injectAgentInstructions,
} from './agent-instructions.js';
import { AnnotationStorage, validateSessionId } from './annotations.js';
import { CORK_BUILD_ID, CORK_VERSION } from './build-info.js';
import {
  captureNativeScreenshot,
  normalizeCaptureTarget,
  readCaptureConfig,
} from './capture.js';
import { renderQrSvg, renderQrTerminal } from './qr.js';
import {
  normalizeProjectPath,
  probeRunningServer,
  registerProject,
  stopRunningServer,
} from './registry.js';
import { startRelayServer } from './relay.js';
import { openBrowser, startServer } from './server.js';
import {
  BoardStorage,
  MAX_ATTACHMENT_BYTES,
  TASK_STAGES,
  normalizeBlastRadius,
  normalizePriority,
  normalizeStage,
} from './storage.js';
import {
  DEFAULT_GITHUB_PWA_URL,
  buildConfigPairingUrl,
  clearSyncConfig,
  detectSyncEnvironment,
  getSyncStatus,
  readSyncConfig,
  setupGitHubSync,
  setupSync,
  syncAllProjects,
  syncProject,
} from './sync.js';
import {
  Actor,
  AgentInjectResult,
  CardType,
  ProjectSyncResult,
  TaskBlastRadius,
  TaskStage,
} from './types.js';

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
  'unanswered',
  'answered',
  'actionable',
  'force',
  'all',
  'push-only',
  'pull-only',
  'no-auto-sync',
  'github',
  'no-qr',
  'restart',
  'needs-review',
  'no-needs-review',
  'keep-empty',
]);

const VALUE_FLAGS = new Set([
  'port',
  'p',
  'cat',
  'c',
  'prio',
  'type',
  'stage',
  's',
  'title',
  't',
  'desc',
  'd',
  'context',
  'by',
  'answer',
  'a',
  'for',
  'task',
  'related',
  'question',
  'q',
  'files',
  'acceptance',
  'blast-state',
  'blast-ui',
  'blast-lifecycle',
  'verify',
  'notes',
  'review-notes',
  'attach',
  'search',
  'host',
  'data',
  'token',
  'public-url',
  'url',
  'u',
  'gist',
  'g',
  'key',
  'k',
  'pwa-url',
  'session',
  'target',
]);

function isKnownCliFlagToken(token: string): boolean {
  if (token.startsWith('--')) {
    const raw = token.slice(2);
    const name = raw.includes('=') ? raw.slice(0, raw.indexOf('=')) : raw;
    return BOOLEAN_FLAGS.has(name) || VALUE_FLAGS.has(name);
  }
  if (token.startsWith('-') && token.length === 2) {
    const name = token.slice(1);
    return BOOLEAN_FLAGS.has(name) || VALUE_FLAGS.has(name);
  }
  return false;
}

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const multiFlags: Record<string, string[]> = {};

  const recordStringFlag = (key: string, val: string) => {
    flags[key] = val;
    if (!multiFlags[key]) multiFlags[key] = [];
    multiFlags[key].push(val);
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        const key = arg.slice(2, eqIdx);
        recordStringFlag(key, arg.slice(eqIdx + 1));
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(key) && next !== undefined && (!next.startsWith('-') || !isKnownCliFlagToken(next))) {
          recordStringFlag(key, next);
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg.startsWith('-') && arg.length === 2) {
      const key = arg.slice(1);
      const next = argv[i + 1];
      if (!BOOLEAN_FLAGS.has(key) && next !== undefined && (!next.startsWith('-') || !isKnownCliFlagToken(next))) {
        recordStringFlag(key, next);
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags, multiFlags };
}

function getFlag(flags: Record<string, string | boolean>, ...names: string[]): string | undefined {
  for (const n of names) {
    if (typeof flags[n] === 'string') return flags[n] as string;
  }
  return undefined;
}

function getMultiFlag(multiFlags: Record<string, string[]>, ...names: string[]): string[] {
  const values: string[] = [];
  for (const n of names) {
    if (Array.isArray(multiFlags[n])) {
      values.push(...multiFlags[n]);
    }
  }
  return values;
}

function parseListFlag(
  multiFlags: Record<string, string[]>,
  splitCommas: boolean,
  ...names: string[]
): string[] | undefined {
  const rawValues = getMultiFlag(multiFlags, ...names);
  if (rawValues.length === 0) return undefined;
  const out: string[] = [];
  for (const raw of rawValues) {
    const parts = splitCommas ? raw.split(/[,\n]/) : raw.split(/\n/);
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

function parseBlastRadiusFlags(flags: Record<string, string | boolean>): TaskBlastRadius | undefined {
  const state = getFlag(flags, 'blast-state');
  const ui = getFlag(flags, 'blast-ui');
  const lifecycle = getFlag(flags, 'blast-lifecycle');
  if (state === undefined && ui === undefined && lifecycle === undefined) {
    return undefined;
  }
  return normalizeBlastRadius({ state, ui, lifecycle }) ?? {};
}

function validateAttachmentPaths(cwd: string, attachPaths: string[]): string[] {
  const resolvedPaths: string[] = [];
  for (const rawPath of attachPaths) {
    const resolved = path.resolve(cwd, rawPath);
    if (!fs.existsSync(resolved)) {
      console.error(`Error: Attachment file not found: ${rawPath}`);
      process.exit(1);
    }
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      console.error(`Error: Attachment path is not a file: ${rawPath}`);
      process.exit(1);
    }
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      console.error(
        `Error: Attachment "${rawPath}" exceeds maximum size of ${MAX_ATTACHMENT_BYTES} bytes.`
      );
      process.exit(1);
    }
    resolvedPaths.push(resolved);
  }
  return resolvedPaths;
}

function requireValidStageFlag(raw: string | undefined): TaskStage | undefined {
  if (raw === undefined) return undefined;
  const parsed = normalizeStage(raw);
  if (!parsed) {
    console.error(`Error: Invalid stage "${raw}". Valid stages: ${TASK_STAGES.join(', ')}`);
    process.exit(1);
  }
  return parsed;
}

function parseNeedsReviewFlag(flags: Record<string, string | boolean>): boolean | undefined {
  if (flags['needs-review']) return true;
  if (flags['no-needs-review']) return false;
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

function formatSyncProjectResult(res: ProjectSyncResult): string {
  const parts: string[] = [];
  if (res.appliedCount > 0) parts.push(`applied ${res.appliedCount} op(s)`);
  if (res.skippedCount > 0) parts.push(`skipped ${res.skippedCount}`);
  if (res.pushed) parts.push('pushed snapshot');
  if (parts.length === 0) parts.push('up to date');
  return `${res.projectName} (${res.projectId}): ${parts.join(', ')}`;
}

async function runSyncCommand(
  cwd: string,
  storage: BoardStorage,
  flags: Record<string, string | boolean>,
  forcePushOnly = false
): Promise<void> {
  const pushOnly = forcePushOnly || Boolean(flags['push-only']);
  const pullOnly = Boolean(flags['pull-only']);
  if (pushOnly && pullOnly) {
    console.error('Error: --push-only and --pull-only cannot be used together.');
    process.exit(1);
  }

  const jsonOutput = Boolean(flags['json']);
  if (flags['all']) {
    const result = await syncAllProjects({ pushOnly, pullOnly });
    if (jsonOutput) {
      console.log(JSON.stringify(result));
      if (result.errors.length > 0) process.exit(1);
      return;
    }

    if (result.synced.length === 0 && result.errors.length === 0) {
      console.log('No registered projects with a cork board to sync.');
    } else {
      for (const item of result.synced) {
        console.log(`  ✔ ${formatSyncProjectResult(item)}`);
        for (const w of item.warnings) {
          console.warn(`    ! ${w}`);
        }
      }
    }
    if (result.skippedMissing.length > 0) {
      console.log(`Skipped ${result.skippedMissing.length} missing project path(s).`);
    }
    if (result.errors.length > 0) {
      for (const err of result.errors) {
        console.error(`  ✖ ${err.projectPath}: ${err.error}`);
      }
      process.exit(1);
    }
    return;
  }

  storage.ensureInitialized();
  tryRegisterCurrentProject();
  const result = await syncProject(cwd, { pushOnly, pullOnly });
  if (jsonOutput) {
    console.log(JSON.stringify(result));
    return;
  }
  console.log(formatSyncProjectResult(result));
  for (const w of result.warnings) {
    console.warn(`  ! ${w}`);
  }
}

function printPairingQrBlock(pairingUrl: string, noQr: boolean): void {
  console.log(`\nMobile pairing URL (open on phone):\n  ${pairingUrl}`);
  if (!noQr) {
    console.log('\nScan this QR code with your phone camera:');
    console.log(renderQrTerminal(pairingUrl));
  }
  console.log('  Android Chrome: open link -> Install App (or menu -> Add to home screen)');
  console.log('  iPhone Safari:  open link -> Share -> Add to Home Screen');
}

async function runSyncWizardCli(autoSync: boolean, noQr: boolean): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log('\ncork Mobile Sync Guided Setup\n');
    const env = await detectSyncEnvironment();
    const tsHint = env.tailscale.httpsUrl ? ` (detected: ${env.tailscale.httpsUrl})` : '';

    console.log('Choose a sync method:');
    console.log('  [1] GitHub Gist (Recommended — Zero Server, AES-256-GCM E2E Encrypted)');
    console.log(`  [2] Tailscale + Built-in Relay (Private & Direct)${tsHint}`);
    console.log('  [3] Existing Relay / Cloudflare Workers / Docker');

    const choiceRaw = (await rl.question('\nSelect [1-3] (default 1): ')).trim() || '1';

    let pairingUrl = '';
    if (choiceRaw === '1') {
      console.log('\nStep 1: Create a GitHub token with the "gist" permission:');
      console.log(`  ${env.links.githubTokenUrl}`);
      const token = (await rl.question('\nPaste GitHub token: ')).trim();
      if (!token) {
        console.error('Error: Token is required.');
        process.exit(1);
      }
      const gistId = (await rl.question('Existing Gist ID (optional, press Enter to auto-create): ')).trim();
      let encryptionKey = '';
      if (gistId) {
        encryptionKey = (
          await rl.question('Encryption key (only if joining an already-encrypted Gist from another PC): ')
        ).trim();
      }
      const pwaUrlInput = (
        await rl.question(`Mobile App URL (default ${DEFAULT_GITHUB_PWA_URL}): `)
      ).trim();

      const res = await setupGitHubSync(token, {
        gistId: gistId || undefined,
        encryptionKey: encryptionKey || undefined,
        pwaUrl: pwaUrlInput || undefined,
        autoSync,
      });
      pairingUrl = res.pairingUrl;
      console.log(`\nConnected to GitHub Gist (${res.gistUrl}) [E2E encrypted: AES-256-GCM]`);
    } else {
      if (choiceRaw === '2') {
        if (env.tailscale.httpsUrl) {
          console.log(`\nDetected Tailscale HTTPS URL: ${env.tailscale.httpsUrl}`);
        } else {
          console.log(`\nTailscale download: ${env.links.tailscaleDownloadUrl}`);
          console.log(`Enable HTTPS in DNS: ${env.links.tailscaleDnsUrl}`);
        }
        console.log('Make sure your relay is running (e.g. `cork relay --port 4180` + `tailscale serve --bg 4180`).');
      }
      const defaultUrl = choiceRaw === '2' && env.tailscale.httpsUrl ? env.tailscale.httpsUrl : '';
      const urlPrompt = defaultUrl ? `Relay HTTPS URL (default ${defaultUrl}): ` : 'Relay HTTPS URL: ';
      const relayUrl = (await rl.question(`\n${urlPrompt}`)).trim() || defaultUrl;
      const token = (await rl.question('Relay Bearer Token: ')).trim();
      if (!relayUrl || !token) {
        console.error('Error: Both Relay URL and Token are required.');
        process.exit(1);
      }
      const res = await setupSync(relayUrl, token, autoSync);
      pairingUrl = res.pairingUrl;
      console.log(`\nConnected to cork relay: ${res.config.relayUrl}`);
    }

    const syncRes = await syncAllProjects();
    console.log(`Synced ${syncRes.synced.length} project(s).`);
    printPairingQrBlock(pairingUrl, noQr);
  } finally {
    rl.close();
  }
}

async function main() {
  const { positional, flags, multiFlags } = parseArgs(process.argv.slice(2));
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
      const forceRestart = Boolean(flags['restart']);

      if (!hasExplicitPort && !standalone) {
        const running = await probeRunningServer();
        if (running) {
          const isStaleBuild =
            !running.buildId ||
            running.buildId !== CORK_BUILD_ID ||
            running.version !== CORK_VERSION;

          if (!forceRestart && !isStaleBuild) {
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

          if (forceRestart) {
            console.log(`Restarting running cork server (PID ${running.pid})...`);
          } else {
            console.log(
              `Replacing outdated cork server (PID ${running.pid}, ${running.version || 'older version'} -> ${CORK_VERSION})...`
            );
          }
          const stopped = await stopRunningServer(running);
          if (!stopped) {
            console.warn(
              `Warning: Could not stop existing server (PID ${running.pid}); starting on a new port if needed.`
            );
          }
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
      const prioFilter = normalizePriority(getFlag(flags, 'prio', 'p'));
      const typeFilter = getFlag(flags, 'type')?.trim().toLowerCase();
      const stageFilterRaw = getFlag(flags, 'stage', 's');
      const stageFilter = requireValidStageFlag(stageFilterRaw);
      const onlyActionable = Boolean(flags['actionable']);
      const onlyUnanswered = Boolean(flags['unanswered']);
      const onlyAnswered = Boolean(flags['answered']);
      const blockedByMap = storage.getBlockingQuestionsMap(board);

      let tasks = onlyOpen ? board.tasks.filter((t) => !t.done) : board.tasks;
      if (catFilter) {
        const matchedCat = board.categories.find(
          (c) => c.id.toLowerCase() === catFilter || c.name.toLowerCase() === catFilter
        );
        tasks = matchedCat ? tasks.filter((t) => t.categoryId === matchedCat.id) : [];
      }
      if (prioFilter) {
        tasks = tasks.filter((t) => t.priority === prioFilter);
      }
      if (typeFilter === 'task' || typeFilter === 'question') {
        tasks = tasks.filter((t) => t.type === typeFilter);
      }
      if (stageFilter) {
        tasks = tasks.filter(
          (t) => t.type === 'task' && (normalizeStage(t.stage) ?? 'inbox') === stageFilter
        );
      }
      if (onlyActionable) {
        tasks = tasks.filter((t) => storage.isTaskActionable(t, blockedByMap));
      }
      if (onlyUnanswered && !onlyAnswered) {
        tasks = tasks.filter((t) => t.type === 'question' && !(t.answer || '').trim());
      } else if (onlyAnswered && !onlyUnanswered) {
        tasks = tasks.filter((t) => t.type === 'question' && Boolean((t.answer || '').trim()));
      } else if (onlyUnanswered && onlyAnswered) {
        tasks = tasks.filter((t) => t.type === 'question');
      }

      if (flags['json']) {
        console.log(
          JSON.stringify({
            categories: board.categories,
            tasks: tasks.map((t) => ({
              ...t,
              blockedBy: blockedByMap.get(t.id) ?? [],
            })),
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
        const prio = t.priority.toUpperCase().padEnd(6);
        const cat = catMap.get(t.categoryId) || t.categoryId;
        if (t.type === 'question') {
          const isAnswered = Boolean((t.answer || '').trim());
          const status = t.done ? '[x]' : isAnswered ? '[A]' : '[?]';
          const relSuffix = t.relatedTaskId ? ` (for ${t.relatedTaskId})` : '';
          const stateSuffix = isAnswered ? ' [ANSWERED]' : ' [UNANSWERED]';
          console.log(`${status} ${t.id} | ${prio} | ${cat} | ${t.title}${relSuffix}${stateSuffix}`);
        } else {
          const status = t.done ? '[x]' : '[ ]';
          const stage = normalizeStage(t.stage) ?? 'inbox';
          const holdSuffix = t.priority === 'hold' ? ' [ON HOLD]' : '';
          const reviewSuffix = t.needsReview && stage !== 'review' ? ' [NEEDS REVIEW]' : '';
          const blockingIds = blockedByMap.get(t.id);
          const blockedSuffix =
            blockingIds && blockingIds.length > 0 ? ` [BLOCKED by ${blockingIds.join(', ')}]` : '';
          const attachCount = t.attachments?.length ?? 0;
          const attachSuffix = attachCount > 0 ? ` [${attachCount} attach]` : '';
          console.log(
            `${status} ${t.id} | ${prio} | ${stage.padEnd(11)} | ${cat} | ${t.title}${holdSuffix}${reviewSuffix}${blockedSuffix}${attachSuffix}`
          );
        }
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
      const priority = normalizePriority(getFlag(flags, 'prio', 'p')) ?? 'normal';
      const stage = requireValidStageFlag(getFlag(flags, 'stage', 's'));
      const description = getFlag(flags, 'desc', 'd') || '';
      const by = (getFlag(flags, 'by') === 'agent' ? 'agent' : 'human') as Actor;
      const typeRaw = getFlag(flags, 'type')?.trim().toLowerCase();
      const type: CardType = typeRaw === 'question' ? 'question' : 'task';
      const answer = getFlag(flags, 'answer', 'a');
      const relatedTaskId = getFlag(flags, 'for', 'task', 'related');
      const files = parseListFlag(multiFlags, true, 'files');
      const acceptance = parseListFlag(multiFlags, false, 'acceptance');
      const blastRadius = parseBlastRadiusFlags(flags);
      const verifyHint = getFlag(flags, 'verify');
      const reviewNotes = getFlag(flags, 'notes', 'review-notes');
      const needsReview = parseNeedsReviewFlag(flags);
      const attachPaths = validateAttachmentPaths(cwd, getMultiFlag(multiFlags, 'attach'));

      let task = storage.addTask({
        title,
        category,
        priority,
        stage,
        needsReview,
        description,
        createdBy: by,
        type,
        answer,
        relatedTaskId,
        files,
        acceptance,
        blastRadius,
        verifyHint,
        reviewNotes,
      });
      for (const resolvedPath of attachPaths) {
        storage.attachFile(task.id, resolvedPath);
      }
      if (attachPaths.length > 0) {
        task = storage.readBoard().tasks.find((t) => t.id === task.id) ?? task;
      }
      tryRegisterCurrentProject();
      console.log(JSON.stringify(task));
      break;
    }

    case 'ask': {
      const title = positional[1] || getFlag(flags, 'title', 't', 'question', 'q');
      if (!title) {
        console.error(
          'Error: Question text is required. Example: cork ask "Should OAuth redirect to /app or /home?" --for t-101 --by agent'
        );
        process.exit(1);
      }
      const description = getFlag(flags, 'desc', 'd', 'context') || '';
      const relatedTaskId = getFlag(flags, 'for', 'task', 'related');
      const priority = normalizePriority(getFlag(flags, 'prio', 'p')) ?? 'normal';
      const category = getFlag(flags, 'cat', 'c');
      const by = (getFlag(flags, 'by') === 'human' ? 'human' : 'agent') as Actor;

      const question = storage.askQuestion({
        title,
        description,
        relatedTaskId,
        priority,
        category,
        createdBy: by,
      });
      tryRegisterCurrentProject();
      console.log(JSON.stringify(question));
      break;
    }

    case 'answer': {
      const id = positional[1];
      const answerText = (positional[2] ?? getFlag(flags, 'answer', 'a') ?? '').trim();
      if (!id || !answerText) {
        console.error(
          'Error: Question ID and answer text are required. Example: cork answer t-105 "Redirect to /app"'
        );
        process.exit(1);
      }
      let updated;
      try {
        updated = storage.answerQuestion(id, answerText);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
      if (!updated) {
        console.error(`Question ${id} not found.`);
        process.exit(1);
      }
      tryRegisterCurrentProject();
      console.log(JSON.stringify(updated));
      break;
    }

    case 'update': {
      const id = positional[1];
      if (!id) {
        console.error('Error: Task ID is required (e.g. t-101).');
        process.exit(1);
      }
      const priority = normalizePriority(getFlag(flags, 'prio', 'p'));
      const stage = requireValidStageFlag(getFlag(flags, 'stage', 's'));
      const typeRaw = getFlag(flags, 'type')?.trim().toLowerCase();
      const relatedRaw = getFlag(flags, 'for', 'task', 'related');
      const relatedTaskId =
        relatedRaw !== undefined ? (relatedRaw.trim() ? relatedRaw.trim() : null) : undefined;
      const files = parseListFlag(multiFlags, true, 'files');
      const acceptance = parseListFlag(multiFlags, false, 'acceptance');
      const blastRadius = parseBlastRadiusFlags(flags);
      const verifyHint = getFlag(flags, 'verify');
      const reviewNotes = getFlag(flags, 'notes', 'review-notes');
      const needsReview = parseNeedsReviewFlag(flags);
      const attachPaths = validateAttachmentPaths(cwd, getMultiFlag(multiFlags, 'attach'));

      let updated = storage.updateTask(id, {
        title: getFlag(flags, 'title', 't'),
        description: getFlag(flags, 'desc', 'd'),
        category: getFlag(flags, 'cat', 'c'),
        priority,
        stage,
        needsReview,
        type: typeRaw === 'task' || typeRaw === 'question' ? (typeRaw as CardType) : undefined,
        answer: getFlag(flags, 'answer', 'a'),
        relatedTaskId,
        files,
        acceptance,
        blastRadius,
        verifyHint,
        reviewNotes,
      });
      if (!updated) {
        console.error(`Task ${id} not found.`);
        process.exit(1);
      }
      for (const resolvedPath of attachPaths) {
        storage.attachFile(id, resolvedPath);
      }
      if (attachPaths.length > 0) {
        updated = storage.readBoard().tasks.find((t) => t.id === id) ?? updated;
      }
      tryRegisterCurrentProject();
      console.log(JSON.stringify(updated));
      break;
    }

    case 'triage': {
      const id = positional[1];
      if (!id) {
        console.error(
          'Error: Task ID is required. Example: cork triage t-101 --files "a.ts,b.ts" --acceptance "npm test"'
        );
        process.exit(1);
      }
      const files = parseListFlag(multiFlags, true, 'files');
      const acceptance = parseListFlag(multiFlags, false, 'acceptance');
      const blastRadius = parseBlastRadiusFlags(flags);
      const verifyHint = getFlag(flags, 'verify');
      const description = getFlag(flags, 'desc', 'd');
      const needsReview = parseNeedsReviewFlag(flags);

      let result;
      try {
        result = storage.triageTask(id, {
          description,
          files,
          acceptance,
          blastRadius,
          verifyHint,
          needsReview,
        });
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
      if (!result) {
        console.error(`Task ${id} not found.`);
        process.exit(1);
      }
      tryRegisterCurrentProject();
      if (result.blockedBy.length > 0) {
        console.error(
          `Task ${id} is blocked by unanswered question(s) (${result.blockedBy.join(', ')}); triage metadata saved, stage kept as "${result.task.stage}".`
        );
      }
      console.log(JSON.stringify(result.task));
      break;
    }

    case 'move': {
      const id = positional[1];
      const stageRaw = positional[2] ?? getFlag(flags, 'stage', 's');
      if (!id || !stageRaw) {
        console.error(
          `Error: Task ID and stage are required. Valid stages: ${TASK_STAGES.join(', ')}`
        );
        process.exit(1);
      }
      const stage = requireValidStageFlag(stageRaw)!;
      let moved;
      try {
        moved = storage.moveTaskStage(id, stage);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
      if (!moved) {
        console.error(`Task ${id} not found.`);
        process.exit(1);
      }
      tryRegisterCurrentProject();
      console.log(JSON.stringify(moved));
      break;
    }

    case 'review': {
      const id = positional[1];
      if (!id) {
        console.error('Error: Task ID is required. Example: cork review t-101 --notes "Fixed"');
        process.exit(1);
      }
      const reviewNotes = getFlag(flags, 'notes', 'review-notes');
      const verifyHint = getFlag(flags, 'verify');
      let reviewed;
      try {
        reviewed = storage.submitTaskForReview(id, { reviewNotes, verifyHint });
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
      if (!reviewed) {
        console.error(`Task ${id} not found.`);
        process.exit(1);
      }
      tryRegisterCurrentProject();
      console.log(JSON.stringify(reviewed));
      break;
    }

    case 'done': {
      const id = positional[1];
      if (!id) {
        console.error('Error: Task ID is required.');
        process.exit(1);
      }
      const by = (getFlag(flags, 'by') === 'agent' ? 'agent' : 'human') as Actor;
      const force = Boolean(flags['force']);
      const reviewNotes = getFlag(flags, 'notes', 'review-notes');
      const verifyHint = getFlag(flags, 'verify');
      const existing = storage.readBoard().tasks.find((t) => t.id === id);
      if (!existing) {
        console.error(`Task ${id} not found.`);
        process.exit(1);
      }

      if (by === 'agent' && existing.type !== 'question' && Boolean(existing.needsReview) && !force) {
        const reviewed = storage.submitTaskForReview(id, { reviewNotes, verifyHint });
        tryRegisterCurrentProject();
        console.error(
          `Moved task ${id} to "review" instead of archiving because it is marked "needsReview" — human sign-off archives it (use --force to override, or "cork review ${id} --notes ..." directly).`
        );
        console.log(JSON.stringify(reviewed));
        return;
      }

      const updated = storage.updateTask(id, {
        done: true,
        ...(reviewNotes !== undefined ? { reviewNotes } : {}),
        ...(verifyHint !== undefined ? { verifyHint } : {}),
      });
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
              (t.reviewNotes || '').toLowerCase().includes(search) ||
              (t.answer || '').toLowerCase().includes(search) ||
              (t.relatedTaskId || '').toLowerCase().includes(search) ||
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
        const typeTag = t.type === 'question' ? ' [Q]' : '';
        console.log(
          `[ARCHIVE]${typeTag} ${t.id} | ${t.categoryName} | ${t.title} (${t.completedAt.slice(0, 10)})`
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

    case 'relay': {
      const portRaw = getFlag(flags, 'port', 'p') ?? process.env.CORK_RELAY_PORT;
      let port = 4180;
      if (portRaw !== undefined) {
        const parsed = Number(portRaw);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          console.error(`Error: Invalid port "${portRaw}".`);
          process.exit(1);
        }
        port = parsed;
      }
      const host = getFlag(flags, 'host') ?? process.env.CORK_RELAY_HOST ?? '127.0.0.1';
      const dataDir = getFlag(flags, 'data', 'd') ?? process.env.CORK_RELAY_DATA;
      const token = getFlag(flags, 'token', 't') ?? process.env.CORK_RELAY_TOKEN;
      const publicUrl = getFlag(flags, 'public-url') ?? process.env.CORK_RELAY_PUBLIC_URL;

      const handle = await startRelayServer({
        port,
        host,
        dataDir,
        token,
        publicUrl,
      });

      const shutdown = () => {
        void handle.close().finally(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      break;
    }

    case 'sync': {
      const sub = positional[1];
      const noQr = Boolean(flags['no-qr']);
      if (sub === 'wizard') {
        if (!process.stdin.isTTY) {
          console.error(
            'Error: Interactive wizard requires a TTY. Use "cork sync setup --github --token <token>" or "cork sync setup --url <url> --token <token>".'
          );
          process.exit(1);
        }
        await runSyncWizardCli(!Boolean(flags['no-auto-sync']), noQr);
        return;
      }

      if (sub === 'qr') {
        const cfg = readSyncConfig();
        if (!cfg) {
          console.error('Sync is not configured. Run "cork sync wizard" or "cork sync setup" first.');
          process.exit(1);
        }
        const pairingUrl = buildConfigPairingUrl(cfg);
        if (flags['json']) {
          console.log(
            JSON.stringify({
              ok: true,
              provider: cfg.provider || 'relay',
              pairingUrl,
              qrSvg: renderQrSvg(pairingUrl),
            })
          );
          return;
        }
        printPairingQrBlock(pairingUrl, noQr);
        return;
      }

      if (sub === 'setup' || sub === 'login') {
        const autoSync = !Boolean(flags['no-auto-sync']);
        const isGithub = Boolean(flags['github']);

        if (isGithub) {
          const token = getFlag(flags, 'token', 't') || positional[2];
          if (!token) {
            console.error(
              'Error: --token is required with --github. Create one at: https://github.com/settings/tokens/new?scopes=gist&description=cork-mobile-sync'
            );
            process.exit(1);
          }
          const gistId = getFlag(flags, 'gist', 'g');
          const encryptionKey = getFlag(flags, 'key', 'k');
          const pwaUrl = getFlag(flags, 'pwa-url');
          const res = await setupGitHubSync(token, { gistId, encryptionKey, pwaUrl, autoSync });
          if (flags['json']) {
            console.log(
              JSON.stringify({
                ok: true,
                provider: 'github-gist',
                gistId: res.config.gistId,
                gistUrl: res.gistUrl,
                githubUser: res.config.githubUser,
                pwaUrl: res.config.pwaUrl,
                autoSync: res.config.autoSync,
                encrypted: Boolean(res.config.encryptionKey),
                reusedExisting: res.reusedExisting,
                remoteProjects: res.state.projects.length,
                pendingOps: res.state.pendingOps.length,
                pairingUrl: res.pairingUrl,
              })
            );
            return;
          }
          console.log(`Connected to GitHub Gist: ${res.gistUrl}${res.reusedExisting ? ' (reused)' : ' (created)'}`);
          if (res.config.githubUser) {
            console.log(`GitHub user:      @${res.config.githubUser}`);
          }
          console.log(
            `Encryption:       ${res.config.encryptionKey ? 'End-to-end encrypted (AES-256-GCM)' : 'Not encrypted'}`
          );
          console.log(`Auto-sync:        ${res.config.autoSync ? 'enabled' : 'disabled'}`);
          console.log(`Remote projects:  ${res.state.projects.length}`);
          console.log(`Pending mobile ops: ${res.state.pendingOps.length}`);
          printPairingQrBlock(res.pairingUrl, noQr);
          return;
        }

        const url = getFlag(flags, 'url', 'u') || positional[2];
        const token = getFlag(flags, 'token', 't') || positional[3];
        if (!url && !token && process.stdin.isTTY) {
          await runSyncWizardCli(autoSync, noQr);
          return;
        }
        if (!url || !token) {
          console.error(
            'Error: Provide --github --token <token>, OR --url <url> --token <token>, OR run "cork sync wizard".'
          );
          process.exit(1);
        }
        const res = await setupSync(url, token, autoSync);
        if (flags['json']) {
          console.log(
            JSON.stringify({
              ok: true,
              provider: 'relay',
              relayUrl: res.config.relayUrl,
              autoSync: res.config.autoSync,
              remoteProjects: res.state.projects.length,
              pendingOps: res.state.pendingOps.length,
              pairingUrl: res.pairingUrl,
            })
          );
          return;
        }
        console.log(`Connected to cork relay: ${res.config.relayUrl}`);
        console.log(`Auto-sync:        ${res.config.autoSync ? 'enabled' : 'disabled'}`);
        console.log(`Remote projects:  ${res.state.projects.length}`);
        console.log(`Pending mobile ops: ${res.state.pendingOps.length}`);
        printPairingQrBlock(res.pairingUrl, noQr);
        return;
      }

      if (sub === 'status') {
        const status = await getSyncStatus();
        if (flags['json']) {
          console.log(JSON.stringify(status));
          return;
        }
        if (!status.configured || !status.config) {
          console.log('Sync is not configured. Run "cork sync wizard" or "cork sync setup --github --token <token>".');
          return;
        }
        if (status.config.provider === 'github-gist') {
          console.log(`Provider:        GitHub Gist${status.config.githubUser ? ` (@${status.config.githubUser})` : ''}`);
          console.log(`Gist:            ${status.config.gistUrl || status.config.gistId}`);
          console.log(
            `Encryption:      ${status.config.encrypted ? 'End-to-end encrypted (AES-256-GCM)' : 'Not encrypted (legacy — re-run setup or enable in UI)'}`
          );
          console.log(`Mobile PWA URL:  ${status.config.pwaUrl || DEFAULT_GITHUB_PWA_URL}`);
        } else {
          console.log(`Provider:        Self-Hosted Relay`);
          console.log(`Relay URL:       ${status.config.relayUrl}`);
        }
        console.log(`Auto-sync:       ${status.config.autoSync ? 'enabled' : 'disabled'}`);
        console.log(
          `Status:          ${status.relayReachable ? 'reachable' : `unreachable (${status.relayError || 'error'})`}`
        );
        console.log(`Remote projects: ${status.remoteProjectCount}`);
        console.log(`Pending ops:     ${status.pendingOpsTotal}`);
        if (status.projects.length > 0) {
          console.log('\nRegistered projects:');
          for (const p of status.projects) {
            const stateLabel = !p.exists
              ? 'missing'
              : !p.hasBoard
                ? 'no board'
                : `${p.openCount} open`;
            const syncLabel = p.lastSyncedAt ? `last sync ${p.lastSyncedAt}` : 'never synced';
            const pendingLabel = p.pendingOpsCount > 0 ? `, ${p.pendingOpsCount} pending` : '';
            console.log(`  - ${p.name} [${p.projectId || 'unassigned'}]: ${stateLabel}, ${syncLabel}${pendingLabel}`);
          }
        }
        return;
      }

      if (sub === 'disconnect') {
        const removed = clearSyncConfig();
        if (flags['json']) {
          console.log(JSON.stringify({ ok: true, removed }));
          return;
        }
        console.log(removed ? 'Disconnected from cork relay.' : 'Sync was not configured.');
        return;
      }

      await runSyncCommand(cwd, storage, flags, false);
      break;
    }

    case 'push': {
      await runSyncCommand(cwd, storage, flags, true);
      break;
    }

    case 'ann':
    case 'annotations': {
      const annStorage = new AnnotationStorage(cwd, storage.dirName);
      const sub = positional[1] || 'list';

      if (sub === 'list') {
        const requestedSession = getFlag(flags, 'session', 's');
        let sessions;
        if (requestedSession) {
          const cleanId = validateSessionId(requestedSession);
          const session = annStorage.readSession(cleanId);
          if (!session) {
            console.error(`Error: Annotation session "${cleanId}" not found.`);
            process.exit(1);
          }
          sessions = [{ ...session, jsonPath: annStorage.getSessionJsonRelPath(session.id) }];
        } else {
          sessions = annStorage
            .listSessions()
            .map((summary) => {
              const session = annStorage.readSession(summary.id);
              if (!session) return null;
              return { ...session, jsonPath: annStorage.getSessionJsonRelPath(session.id) };
            })
            .filter((s): s is NonNullable<typeof s> => s !== null);
        }

        if (flags['json']) {
          console.log(JSON.stringify(requestedSession ? sessions[0] : { sessions }));
          return;
        }

        if (sessions.length === 0) {
          console.log('No active annotation sessions.');
          return;
        }
        for (const session of sessions) {
          console.log(`${session.id} (${session.name}) — ${session.jsonPath}`);
          if (session.images.length === 0) {
            console.log('  (no images)');
            continue;
          }
          for (const img of session.images) {
            const imgTaskSuffix = img.taskId ? ` [task ${img.taskId}]` : '';
            console.log(
              `  ${img.id} | ${img.filename} (${img.width}x${img.height}) | ${img.path}${imgTaskSuffix}`
            );
            for (const ann of img.annotations) {
              const coords =
                ann.kind === 'box'
                  ? `box (${ann.x},${ann.y} ${ann.w}x${ann.h})`
                  : `point (${ann.x},${ann.y})`;
              const taskSuffix = ann.taskId ? ` [task ${ann.taskId}]` : '';
              const note = ann.text?.trim() ? ann.text.trim() : '(no note)';
              console.log(`    ${ann.id} | ${coords}${taskSuffix}: ${note}`);
            }
          }
        }
        return;
      }

      if (sub === 'done' || sub === 'rm') {
        const forTaskId = getFlag(flags, 'for', 'task', 'related');
        if (forTaskId) {
          const result = annStorage.pruneByTaskIds([forTaskId]);
          console.log(JSON.stringify({ ok: true, ...result }));
          return;
        }

        const rawSessionId = positional[2] ?? getFlag(flags, 'session', 's');
        const imageId = positional[3];
        const annotationId = positional[4];
        if (!rawSessionId) {
          console.error(
            'Error: Session ID (or --for <taskId>) is required. Example: cork annotations done <sessionId> [<imageId> [<annotationId>]]'
          );
          process.exit(1);
        }

        const cleanSessionId = validateSessionId(rawSessionId);
        const pruneEmpty = !Boolean(flags['keep-empty']);

        if (annotationId) {
          const result = annStorage.completeAnnotation(cleanSessionId, imageId, annotationId, {
            pruneEmpty,
          });
          if (!result) {
            console.error(
              `Annotation "${annotationId}" on image "${imageId}" in session "${cleanSessionId}" not found.`
            );
            process.exit(1);
          }
          console.log(JSON.stringify({ ok: true, ...result }));
          return;
        }

        if (imageId) {
          const result = annStorage.completeImage(cleanSessionId, imageId, {
            pruneEmptySession: pruneEmpty,
          });
          if (!result) {
            console.error(`Image "${imageId}" in session "${cleanSessionId}" not found.`);
            process.exit(1);
          }
          console.log(JSON.stringify({ ok: true, ...result }));
          return;
        }

        const existing = annStorage.readSession(cleanSessionId);
        if (!existing) {
          console.error(`Annotation session "${cleanSessionId}" not found.`);
          process.exit(1);
        }
        const removedAnnotations = existing.images.reduce(
          (acc, img) => acc + img.annotations.length,
          0
        );
        const removedImages = existing.images.map((img) => img.id);
        annStorage.deleteSession(cleanSessionId);
        console.log(
          JSON.stringify({
            ok: true,
            removedAnnotations,
            removedImages,
            removedSessions: [cleanSessionId],
            touchedSessions: [],
          })
        );
        return;
      }

      if (sub === 'prune') {
        const taskId = getFlag(flags, 'for', 'task', 'related') ?? positional[2];
        if (!taskId) {
          console.error(
            'Error: Task ID is required. Example: cork annotations prune --for t-101'
          );
          process.exit(1);
        }
        const result = annStorage.pruneByTaskIds([taskId]);
        console.log(JSON.stringify({ ok: true, ...result }));
        return;
      }

      console.error(
        `Error: Unknown annotations subcommand "${sub}". Use: list, done, rm, or prune.`
      );
      process.exit(1);
      break;
    }

    case 'capture': {
      storage.ensureInitialized();
      const annStorage = new AnnotationStorage(cwd, storage.dirName);
      const requestedSession = getFlag(flags, 'session', 's');
      let sessionId: string;
      if (requestedSession) {
        sessionId = validateSessionId(requestedSession);
        if (!annStorage.readSession(sessionId)) {
          console.error(`Error: Annotation session "${sessionId}" not found.`);
          process.exit(1);
        }
      } else {
        const existing = annStorage.listSessions();
        sessionId = existing.length > 0 ? existing[0].id : annStorage.createSession().id;
      }

      const rawTarget = getFlag(flags, 'target');
      const target =
        rawTarget === 'screen' || rawTarget === 'window'
          ? normalizeCaptureTarget(rawTarget)
          : readCaptureConfig().target;

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cork-cli-cap-'));
      const tmpFile = path.join(tmpDir, 'snap.png');
      try {
        const dims = await captureNativeScreenshot(tmpFile, target);
        const buf = fs.readFileSync(tmpFile);
        const image = annStorage.addImageBuffer(sessionId, buf, {
          mime: 'image/png',
          width: dims.width,
          height: dims.height,
          source: `cli:${target}`,
        });
        const sessionJsonPath = annStorage.getSessionJsonRelPath(sessionId);
        if (flags['json']) {
          console.log(
            JSON.stringify({
              ok: true,
              sessionId,
              sessionJsonPath,
              image,
            })
          );
        } else {
          console.log(`Captured ${image.path} (${image.width}x${image.height})`);
          console.log(`Session JSON: ${sessionJsonPath}`);
        }
      } finally {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup errors
        }
      }
      break;
    }

    default:
      console.log(`Usage:
  cork [serve] [--port <n>] [--no-open] [--standalone] [--restart]
                                     Start board UI (reuses matching shared server unless --port, --standalone, or --restart)
  cork list [--json] [--open] [-c <category>] [-p <hold|low|normal|high>] [--stage <inbox|triaged|ready|in_progress|review>] [--actionable] [--type task|question] [--unanswered] [--answered]
                                     List active tasks and questions
  cork add "<title>" [-c <category>] [-p hold|low|normal|high] [--stage <stage>] [--needs-review] [-d "<details>"] [--files "a.ts,b.ts"] [--acceptance "..."] [--verify "..."] [--attach <file>] [--type task|question] [--for <id>] [--by agent]
                                     Add a new task
  cork triage <id> [--desc "..."] [--files "a.ts,b.rs"] [--acceptance "..."] [--blast-state "..."] [--blast-ui "..."] [--blast-lifecycle "..."] [--verify "..."] [--needs-review|--no-needs-review] [--by agent]
                                     Populate triage metadata and move task to triaged (unless blocked)
  cork move <id> <inbox|triaged|ready|in_progress|review>
                                     Move a task to a workflow stage
  cork review <id> [--notes "..."] [--verify "..."] [--by agent]
                                     Optional: move task to review without archiving when manual verification is needed
  cork ask "<question>" [-d "<context>"] [--for <taskId>] [-p hold|low|normal|high] [-c <category>] [--by agent]
                                     Create a question card for human clarification
  cork answer <id> "<answer>"        Record a human answer on a question card
  cork update <id> [--title ...] [--prio ...] [--stage ...] [--needs-review|--no-needs-review] [--cat ...] [--desc ...] [--files ...] [--acceptance ...] [--verify ...] [--notes ...] [--attach <file>] [--type ...] [--for ...] [--answer ...]
                                     Update an existing task or question
  cork done <id> [--notes "..."] [--verify "..."] [--keep] [--force] [--by agent]
                                     Archive task/resolved question (with --by agent, routes tasks marked needsReview to review unless --force)
  cork archive                       Move all done tasks to ${storage.dirName}/${storage.archiveFilename}
  cork reopen <id>                   Restore task back to active backlog
  cork rm <id>                       Delete task from backlog or archive
  cork archived [--search "..."] [--json]
                                     Search/list archived tasks (alias: history)
  cork capture [--session <id>] [--target screen|window] [--json]
                                     Capture a screenshot into an image annotation session
  cork annotations [list] [--session <id>] [--json]
                                     List active screenshot annotation sessions and markup
  cork annotations done <sessionId> [<imageId> [<annotationId>]] [--keep-empty]
                                     Prune completed annotations, screenshots, or sessions (alias: rm)
  cork annotations prune --for <taskId>
                                     Prune annotations and screenshots linked to a task ID
  cork init-agent [file] [--update]  Add or update cork instructions for coding agents
  cork relay [--port <n>] [--host <addr>] [--data <dir>] [--token <secret>] [--public-url <url>]
                                     Start self-hosted Mobile PWA & sync relay server
  cork sync wizard                   Interactive guided mobile sync setup + QR code
  cork sync setup --github --token <token> [--gist <id>] [--key <e2eKey>] [--pwa-url <url>] [--no-auto-sync]
                                     Configure zero-server E2E encrypted sync via GitHub Gist
  cork sync setup --url <url> --token <token> [--no-auto-sync]
                                     Configure connection to a cork relay server
  cork sync qr [--json]              Show mobile pairing link & QR code
  cork sync [--all] [--push-only] [--pull-only] [--json]
                                     Pull mobile ops and push project snapshot(s)
  cork sync status [--json]          Show sync connection and per-project sync status
  cork sync disconnect               Remove saved sync connection settings
  cork push [--all] [--json]         Alias for cork sync --push-only`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
