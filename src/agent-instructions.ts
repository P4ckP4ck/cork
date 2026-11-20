import fs from 'node:fs';
import path from 'node:path';
import { AgentInjectResult, AgentInstructionTarget } from './types.js';

export const AGENT_SNIPPET = `## Project Backlog (cork)
This project uses \`cork\` for tasks, bugs, and ideas:
- **Active backlog:** \`.cork/backlog.jsonc\` (categories & open tasks).
- **Archive:** \`.cork/archive.json\` (completed tasks — do **not** read proactively, only when explicitly asked).
- **Prefer CLI commands** over editing JSONC directly (always inspect tasks with \`cork list --json\`, since plain \`cork list\` omits descriptions):
  - \`cork list --json\` — inspect active tasks with full descriptions
  - \`cork add "<title>" -c "<category>" -p <low|normal|high> -d "<details>" --by agent\` — log discovered bugs or follow-ups
  - \`cork update <id> [--title "..."] [--prio <low|normal|high>] [--cat "<category>"] [--desc "..."]\` — update task details
  - \`cork done <id> --by agent\` — proactively mark verified tasks done (automatically completes & archives)`;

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
