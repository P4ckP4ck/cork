import fs from 'node:fs';
import path from 'node:path';
import { AgentInjectResult, AgentInstructionTarget } from './types.js';

export const AGENT_SNIPPET = `## Project Backlog (cork)
This project uses \`cork\` for tasks, bugs, ideas, and human clarifications:
- **Active backlog:** \`.cork/backlog.jsonc\` (categories, open tasks, workflow stages, and question cards).
- **Archive:** \`.cork/archive.json\` (completed items — do **not** read proactively, only when explicitly asked).
- **Attachments:** \`.cork/attachments/\` (externalized context snapshots referenced by \`attachments[]\` — read only for the ticket you are actively triaging or implementing).
- **Annotations:** \`.cork/annotations/<sessionId>/session.json\` (annotated screenshots with pixel & normalized coordinates — inspect via \`cork annotations list --json\` when working on visual feedback).
- **Prefer CLI commands** over editing JSONC directly (always inspect items with \`cork list --json\`, since plain \`cork list\` omits descriptions, triage specs, and answers):
  - \`cork list --json\` — inspect active tasks, \`blockedBy\`, and questions with full context and answers
  - \`cork list --stage inbox --json\` — inspect raw untriaged captures
  - \`cork list --actionable --json\` — inspect approved \`stage: "ready"\` tasks (excludes \`hold\` and blocked cards)
  - \`cork add "<title>" -c "<category>" -p <hold|low|normal|high> [-d "<details>"] [--needs-review] [--attach <file>] --by agent\` — log discovered bugs or follow-ups
  - \`cork triage <id> [--desc "..."] [--files "a.ts,b.rs"] [--acceptance "..."] [--blast-state "..."] [--blast-ui "..."] [--blast-lifecycle "..."] [--verify "..."] [--needs-review|--no-needs-review] --by agent\` — record triage spec and move task to \`triaged\` (stays in current stage if blocked by an open question)
  - \`cork review <id> --notes "..." [--verify "..."] --by agent\` — optional: move a task to \`stage: "review"\` without archiving when manual/visual verification is needed (or when flagged \`needsReview: true\`)
  - \`cork ask "<question>" [-d "<context/options>"] [--for <taskId>] [-p <hold|low|normal|high>] --by agent\` — ask the user a clarifying question (placed in \`Questions\`)
  - \`cork update <id> [--title "..."] [--prio <hold|low|normal|high>] [--stage <inbox|triaged|ready|in_progress|review>] [--needs-review|--no-needs-review] [--cat "<category>"] [--desc "..."]\` — update task details
  - \`cork done <id> [--notes "..."] --by agent\` — archives resolved/answered \`type: "question"\` cards and regular \`type: "task"\` cards directly (storing optional \`--notes\` in the archive); tasks flagged \`needsReview: true\` are automatically routed to \`stage: "review"\` for human sign-off unless \`--force\` is passed
  - \`cork annotations list [--session <id>] --json\` — inspect active screenshot annotation sessions, image paths, coordinates, notes, and linked \`taskId\`s
  - \`cork annotations done <sessionId> [<imageId> [<annotationId>]]\` — prune completed annotations, screenshots, or sessions from disk (automatically deletes images once all their annotations are pruned, and empty sessions)
- **Two-phase Human ↔ Agent workflow:**
  - **Triage pass (read-only):** inspect \`cork list --stage inbox --json\` and any \`.cork/attachments/\` snapshots on the ticket, map coupled \`files\`, \`blastRadius\`, \`acceptance\`, and \`verifyHint\`, then run \`cork triage <id> ... --by agent\` (or \`cork ask ... --for <taskId> --by agent\` if ambiguous). Do **not** implement \`inbox\` or \`triaged\` tasks until the human approves them to \`ready\`.
  - **Execution pass:** pull only from \`cork list --actionable --json\` (\`stage: "ready"\`), move to \`in_progress\` if helpful (\`cork move <id> in_progress\`), inspect/update the pinned \`files\`, satisfy \`acceptance\`, and finish with \`cork done <id> --notes "..." --by agent\` (archives directly by default; automatically routes to \`review\` when \`needsReview: true\`, or call \`cork review <id> --notes "..." --verify "..." --by agent\` explicitly when manual verification is needed).
- **Clarification & blocked-task workflow:**
  - Before starting work, inspect \`type: "question"\` cards via \`cork list --json\`.
  - **Hold off** on any item with \`priority: "hold"\` ("On hold" — do **not** implement unless the user explicitly asks you to).
  - If a task needs a human decision or clarification, **do not guess** — post a question card with \`cork ask ... --for <taskId> --by agent\`, then **hold off** on that task and continue other unblocked work.
  - Hold off on any task with \`blockedBy\` non-empty (referenced by an unanswered question \`answer: ""\`); never mark an unanswered question done.
  - When a question card has a non-empty \`answer\`, apply the user's answer (update/execute the linked task), then archive the resolved question with \`cork done <id> --by agent\`.
- **Image Annotator cleanup:**
  - If an annotation is linked to a backlog task (\`taskId\`), finishing the task with \`cork done <id> --by agent\` automatically prunes its linked annotations, screenshot images (both in \`.cork/annotations/\` and \`.cork/attachments/\`), and empty sessions (unless routed to \`review\` via \`needsReview\`).
  - If working directly from \`.cork/annotations/\` without a backlog task, always run \`cork annotations done <sessionId> <imageId> <annotationId>\` (or \`<sessionId> <imageId>\` / \`<sessionId>\`) after completing the work so completed screenshots do not bloat the repo.`;

export const AGENT_TARGETS: ReadonlyArray<{ file: string; label: string }> = [
  { file: 'AGENTS.md', label: 'AGENTS.md (Standard: Codex, Antigravity, OpenCode)' },
  { file: 'CLAUDE.md', label: 'CLAUDE.md (Claude Code)' },
  { file: 'GEMINI.md', label: 'GEMINI.md (Gemini CLI)' },
  {
    file: '.github/copilot-instructions.md',
    label: 'GitHub Copilot (.github/copilot-instructions.md)',
  },
];

const CORK_HEADING_RE = /^## (?:Project Backlog|Projekt-Board) \((?:cork|cboard)\)(?:[ \t]*$|[ \t])/;
const NEXT_H2_RE = /^## /;

/**
 * Check whether markdown content already contains a cork backlog instructions section.
 */
export function hasCorkInstructions(content: string): boolean {
  return content
    .replace(/\r\n/g, '\n')
    .split('\n')
    .some((line) => CORK_HEADING_RE.test(line));
}

function replaceCorkSection(existing: string, replacement: string): string {
  const lines = existing.replace(/\r\n/g, '\n').split('\n');
  const startIdx = lines.findIndex((line) => CORK_HEADING_RE.test(line));
  if (startIdx === -1) {
    const prefix = existing.trimEnd() ? `${existing.trimEnd()}\n\n` : '';
    return `${prefix}${replacement}\n`;
  }

  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (NEXT_H2_RE.test(lines[i])) {
      endIdx = i;
      break;
    }
  }

  const before = lines.slice(0, startIdx).join('\n').trimEnd();
  const after = lines.slice(endIdx).join('\n').replace(/^\n+/, '').replace(/\n+$/, '');

  const parts: string[] = [];
  if (before) parts.push(before);
  parts.push(replacement);
  if (after) parts.push(after);

  return `${parts.join('\n\n')}\n`;
}

function resolveTargetInsideProject(
  projectDir: string,
  targetFile: string
): { resolved?: string; error?: string } {
  const trimmed = typeof targetFile === 'string' ? targetFile.trim() : '';
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('\\') ||
    path.isAbsolute(trimmed) ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    return { error: 'Invalid target file path' };
  }

  const rootDir = path.resolve(projectDir);
  const resolved = path.resolve(rootDir, trimmed);
  const rel = path.relative(rootDir, resolved);

  if (
    !rel ||
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith('../') ||
    path.isAbsolute(rel)
  ) {
    return { error: 'Target file must lie inside project directory' };
  }

  try {
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return { error: 'Target path is a directory' };
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }

  return { resolved };
}

/**
 * Inspect standard agent instruction files in projectDir without modifying disk.
 */
export function getAgentInstructionStatus(projectDir: string): {
  projectDir: string;
  snippet: string;
  targets: AgentInstructionTarget[];
} {
  const rootDir = path.resolve(projectDir);
  const targets: AgentInstructionTarget[] = AGENT_TARGETS.map((target) => {
    const fullPath = path.resolve(rootDir, target.file);
    let exists = false;
    let hasInstructions = false;

    try {
      exists = fs.existsSync(fullPath) && fs.statSync(fullPath).isFile();
      if (exists) {
        hasInstructions = hasCorkInstructions(fs.readFileSync(fullPath, 'utf-8'));
      }
    } catch {
      exists = false;
      hasInstructions = false;
    }

    return {
      file: target.file,
      label: target.label,
      exists,
      hasInstructions,
    };
  });

  return {
    projectDir: rootDir,
    snippet: AGENT_SNIPPET,
    targets,
  };
}

/**
 * Inject or update cork instructions in a target markdown file inside projectDir.
 */
export function injectAgentInstructions(
  projectDir: string,
  targetFile: string,
  options?: { updateExisting?: boolean }
): AgentInjectResult {
  const check = resolveTargetInsideProject(projectDir, targetFile);
  if (!check.resolved) {
    return {
      file: targetFile,
      status: 'error',
      error: check.error || 'Invalid target file path',
    };
  }

  const resolved = check.resolved;
  const snippet = AGENT_SNIPPET.trim();

  try {
    const parentDir = path.dirname(resolved);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    if (fs.existsSync(resolved)) {
      const existing = fs.readFileSync(resolved, 'utf-8');
      if (hasCorkInstructions(existing)) {
        if (!options?.updateExisting) {
          return { file: targetFile, status: 'already_present' };
        }
        const updatedContent = replaceCorkSection(existing, snippet);
        fs.writeFileSync(resolved, updatedContent, 'utf-8');
        return { file: targetFile, status: 'updated' };
      }

      const prefix = existing.trimEnd() ? `${existing.trimEnd()}\n\n` : '';
      fs.writeFileSync(resolved, `${prefix}${snippet}\n`, 'utf-8');
      return { file: targetFile, status: 'added' };
    }

    fs.writeFileSync(resolved, `${snippet}\n`, 'utf-8');
    return { file: targetFile, status: 'added' };
  } catch (err) {
    return {
      file: targetFile,
      status: 'error',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
