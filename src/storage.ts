import fs from 'node:fs';
import path from 'node:path';
import {
  ActiveBoard,
  Actor,
  ArchivedTask,
  ArchiveStore,
  CardType,
  Category,
  Priority,
  Task,
  TaskAttachment,
  TaskBlastRadius,
  TaskStage,
} from './types.js';

export const QUESTIONS_CATEGORY_ID = 'cat-questions';
export const QUESTIONS_CATEGORY_NAME = 'Questions';
export const PRIORITIES: readonly Priority[] = ['hold', 'low', 'normal', 'high'];
export const TASK_STAGES: readonly TaskStage[] = [
  'inbox',
  'triaged',
  'ready',
  'in_progress',
  'review',
];
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

export function normalizePriority(value: unknown): Priority | undefined {
  if (typeof value !== 'string') return undefined;
  const norm = value.trim().toLowerCase();
  if (norm === 'hold' || norm === 'on-hold' || norm === 'on_hold' || norm === 'on hold') {
    return 'hold';
  }
  if (norm === 'low' || norm === 'normal' || norm === 'high') {
    return norm;
  }
  return undefined;
}

export function normalizeStage(value: unknown): TaskStage | undefined {
  if (typeof value !== 'string') return undefined;
  const norm = value.trim().toLowerCase();
  if (norm === 'in-progress' || norm === 'in progress' || norm === 'inprogress') {
    return 'in_progress';
  }
  if (
    norm === 'inbox' ||
    norm === 'triaged' ||
    norm === 'ready' ||
    norm === 'in_progress' ||
    norm === 'review'
  ) {
    return norm;
  }
  return undefined;
}

export function normalizeStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

export function normalizeBlastRadius(value: unknown): TaskBlastRadius | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  const out: TaskBlastRadius = {};
  if (typeof obj.state === 'string' && obj.state.trim()) {
    out.state = obj.state.trim();
  }
  if (typeof obj.ui === 'string' && obj.ui.trim()) {
    out.ui = obj.ui.trim();
  }
  if (typeof obj.lifecycle === 'string' && obj.lifecycle.trim()) {
    out.lifecycle = obj.lifecycle.trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeOptionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function cleanAttachmentBasename(base: string): string {
  const replaced = base.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/-+/g, '-');
  const stripped = replaced.replace(/^[-.]+/, '').replace(/-+$/, '');
  if (!stripped) return 'attachment.bin';
  if (stripped.length <= 100) return stripped;
  const ext = path.posix.extname(stripped);
  if (ext && ext.length < 24) {
    const stem = stripped.slice(0, 100 - ext.length).replace(/[-.]+$/, '') || 'attachment';
    return stem + ext;
  }
  return stripped.slice(0, 100);
}

export function validateAttachmentName(rawName: string): string {
  const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.startsWith('.') ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    throw new Error('Invalid attachment filename: path traversal is not allowed');
  }
  return cleanAttachmentBasename(trimmed);
}

export function sanitizeAttachmentName(rawName: string): string {
  const normalized = typeof rawName === 'string' ? rawName.replace(/\\/g, '/').trim() : '';
  const base = path.posix.basename(normalized);
  return cleanAttachmentBasename(base);
}

export function inferMimeType(filename: string): string {
  const ext = path.posix.extname(filename.toLowerCase());
  switch (ext) {
    case '.json':
      return 'application/json';
    case '.txt':
    case '.log':
      return 'text/plain; charset=utf-8';
    case '.md':
      return 'text/markdown; charset=utf-8';
    case '.csv':
      return 'text/csv; charset=utf-8';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    case '.svg':
      return 'image/svg+xml';
    default:
      return 'application/octet-stream';
  }
}

function normalizeAttachments(value: unknown, _dirName: string): TaskAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: TaskAttachment[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    const relPath = typeof obj.path === 'string' ? obj.path.replace(/\\/g, '/').trim() : '';
    if (
      !name ||
      !relPath ||
      relPath.includes('\0') ||
      relPath.startsWith('/') ||
      /^[a-zA-Z]:/.test(relPath) ||
      relPath.split('/').some((seg) => seg === '..')
    ) {
      continue;
    }
    const mime = normalizeOptionalText(obj.mime);
    const summary = normalizeOptionalText(obj.summary);
    out.push({
      name,
      path: relPath,
      ...(mime ? { mime } : {}),
      ...(summary ? { summary } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

const BACKLOG_JSONC_HEADER = [
  '// cork — Active project backlog (managed by `cork` CLI & local web UI).',
  '// Archive: `.cork/archive.json` (completed tasks — do NOT read unless explicitly asked).',
  '// Attachments: `.cork/attachments/` (externalized context snapshots — read only when triaging/executing a card).',
  '// Prefer CLI for updates (keeps IDs, timestamps & atomic writes consistent):',
  '//   cork list [--stage inbox|triaged|ready|in_progress|review] [--actionable] --json',
  '//   cork add "<title>" -c "<category>" -p <hold|low|normal|high> [--stage <stage>] [--needs-review] -d "<details>" [--attach <file>] --by agent',
  '//   cork triage <id> [--desc "..."] [--files "a.ts,b.rs"] [--acceptance "..."] [--blast-state ...] [--blast-ui ...] [--blast-lifecycle ...] [--verify ...] [--needs-review|--no-needs-review] --by agent',
  '//   cork move <id> <inbox|triaged|ready|in_progress|review>',
  '//   cork review <id> [--notes "..."] [--verify "..."] --by agent',
  '//   cork ask "<question>" [-d "<context>"] [--for <taskId>] [-p <hold|low|normal|high>] --by agent',
  '//   cork answer <id> "<answer>"',
  '//   cork update <id> [--title ...] [--cat ...] [--prio ...] [--stage ...] [--needs-review|--no-needs-review] [--desc ...] [--attach <file>]',
  '//   cork done <id> [--notes "..."] --by agent  (archives tasks & answered questions; routes tasks with needsReview:true to review unless --force)',
  '',
].join('\n');

function stripJsonc(raw: string): string {
  const input = raw.replace(/^\uFEFF/, '');

  // Pass 1: strip // line comments and /* */ block comments outside string literals
  let noComments = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];

    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      noComments += ch;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n' && input[i] !== '\r') {
        i++;
      }
      i--; // let outer loop preserve newline
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
        if (input[i] === '\n') {
          noComments += '\n';
        }
        i++;
      }
      i++; // skip closing '/'
      continue;
    }

    noComments += ch;
  }

  // Pass 2: strip trailing commas before ] or } outside string literals
  let out = '';
  inString = false;
  escaped = false;

  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) {
        j++;
      }
      if (noComments[j] === ']' || noComments[j] === '}') {
        continue;
      }
    }

    out += ch;
  }

  return out;
}

function parseJsonc<T>(raw: string): T {
  return JSON.parse(stripJsonc(raw)) as T;
}

/**
 * Atomically write JSON (with optional leading header) via temp file and rename with retry.
 */
export function writeJsonAtomic(targetPath: string, data: unknown, header = ''): void {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const rand = Math.random().toString(36).slice(2, 6);
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  fs.writeFileSync(tmpPath, header + JSON.stringify(data, null, 2) + '\n', 'utf-8');

  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code === 'EPERM' || code === 'EBUSY') && attempt < maxAttempts) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        continue;
      }
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  }
}

export class BoardStorage {
  public readonly projectRoot: string;
  public readonly dirPath: string;
  public readonly backlogPath: string;
  public readonly archivePath: string;
  public readonly attachmentsDir: string;
  private readonly isJsoncBacklog: boolean;

  constructor(cwd: string = process.cwd()) {
    this.projectRoot = path.resolve(cwd);
    const corkDir = path.join(cwd, '.cork');
    const legacyDir = path.join(cwd, '.cboard');
    this.dirPath = !fs.existsSync(corkDir) && fs.existsSync(legacyDir) ? legacyDir : corkDir;

    const defaultBacklog = path.join(this.dirPath, 'backlog.jsonc');
    const legacyBoard = path.join(this.dirPath, 'board.json');
    if (!fs.existsSync(defaultBacklog) && fs.existsSync(legacyBoard)) {
      this.backlogPath = legacyBoard;
      this.isJsoncBacklog = false;
    } else {
      this.backlogPath = defaultBacklog;
      this.isJsoncBacklog = true;
    }

    const defaultArchive = path.join(this.dirPath, 'archive.json');
    const legacyHistory = path.join(this.dirPath, 'history.json');
    if (!fs.existsSync(defaultArchive) && fs.existsSync(legacyHistory)) {
      this.archivePath = legacyHistory;
    } else {
      this.archivePath = defaultArchive;
    }

    this.attachmentsDir = path.join(this.dirPath, 'attachments');
  }

  private normalizeMetadataFields(src: {
    files?: unknown;
    acceptance?: unknown;
    blastRadius?: unknown;
    verifyHint?: unknown;
    reviewNotes?: unknown;
    attachments?: unknown;
  }): Partial<Task> {
    const files = normalizeStringList(src.files);
    const acceptance = normalizeStringList(src.acceptance);
    const blastRadius = normalizeBlastRadius(src.blastRadius);
    const verifyHint = normalizeOptionalText(src.verifyHint);
    const reviewNotes = normalizeOptionalText(src.reviewNotes);
    const attachments = normalizeAttachments(src.attachments, this.dirName);
    return {
      ...(files ? { files } : {}),
      ...(acceptance ? { acceptance } : {}),
      ...(blastRadius ? { blastRadius } : {}),
      ...(verifyHint ? { verifyHint } : {}),
      ...(reviewNotes ? { reviewNotes } : {}),
      ...(attachments ? { attachments } : {}),
    };
  }

  public get dirName(): string {
    return path.basename(this.dirPath);
  }

  public get backlogFilename(): string {
    return path.basename(this.backlogPath);
  }

  public get archiveFilename(): string {
    return path.basename(this.archivePath);
  }

  public ensureInitialized(): void {
    if (!fs.existsSync(this.dirPath)) {
      fs.mkdirSync(this.dirPath, { recursive: true });
    }

    if (!fs.existsSync(this.backlogPath)) {
      const initialBoard: ActiveBoard = {
        version: 1,
        nextTaskId: 101,
        categories: [
          { id: 'cat-backlog', name: 'Backlog', order: 0 },
          { id: 'cat-bugs', name: 'Bugs', order: 1 },
          { id: QUESTIONS_CATEGORY_ID, name: QUESTIONS_CATEGORY_NAME, order: 2 },
        ],
        tasks: [],
      };
      writeJsonAtomic(
        this.backlogPath,
        initialBoard,
        this.isJsoncBacklog ? BACKLOG_JSONC_HEADER : ''
      );
    }

    if (!fs.existsSync(this.archivePath)) {
      const initialArchive: ArchiveStore = {
        version: 1,
        archived: [],
      };
      writeJsonAtomic(this.archivePath, initialArchive);
    }
  }

  public readBoard(): ActiveBoard {
    this.ensureInitialized();
    const raw = parseJsonc<Partial<ActiveBoard>>(fs.readFileSync(this.backlogPath, 'utf-8'));
    const categories = (Array.isArray(raw.categories) ? [...raw.categories] : []).sort(
      (a, b) => (a.order ?? 0) - (b.order ?? 0)
    );
    const tasks = Array.isArray(raw.tasks)
      ? raw.tasks.map((t) => {
          const id = String(t.id);
          const type: CardType = t.type === 'question' ? 'question' : 'task';
          const related = typeof t.relatedTaskId === 'string' ? t.relatedTaskId.trim() : '';
          const stage = type === 'task' ? normalizeStage(t.stage) ?? 'inbox' : undefined;
          const normalized: Task = {
            id,
            categoryId: String(t.categoryId || categories[0]?.id || 'cat-backlog'),
            type,
            title: String(t.title || 'Untitled'),
            description: String(t.description || ''),
            ...(type === 'question' ? { answer: String(t.answer || '') } : {}),
            ...(related && related !== id ? { relatedTaskId: related } : {}),
            priority: normalizePriority(t.priority) ?? 'normal',
            ...(stage ? { stage } : {}),
            ...(type === 'task' && t.needsReview === true ? { needsReview: true } : {}),
            ...this.normalizeMetadataFields(t),
            done: Boolean(t.done),
            createdBy: (t.createdBy === 'agent' ? 'agent' : 'human') as Actor,
            updatedAt: t.updatedAt || new Date().toISOString(),
          };
          return normalized;
        })
      : [];

    // Ensure nextTaskId is always greater than existing numeric IDs
    let maxId = typeof raw.nextTaskId === 'number' ? raw.nextTaskId : 101;
    for (const t of tasks) {
      const num = Number(t.id.replace(/^t-/, ''));
      if (!Number.isNaN(num) && num >= maxId) {
        maxId = num + 1;
      }
    }

    return {
      version: 1,
      nextTaskId: maxId,
      categories,
      tasks,
    };
  }

  public saveBoard(board: ActiveBoard): ActiveBoard {
    this.ensureInitialized();
    writeJsonAtomic(
      this.backlogPath,
      board,
      this.isJsoncBacklog ? BACKLOG_JSONC_HEADER : ''
    );
    return board;
  }

  public readArchive(): ArchiveStore {
    this.ensureInitialized();
    const raw = parseJsonc<Partial<ArchiveStore>>(fs.readFileSync(this.archivePath, 'utf-8'));
    return {
      version: 1,
      archived: Array.isArray(raw.archived) ? raw.archived : [],
    };
  }

  public saveArchive(archive: ArchiveStore): ArchiveStore {
    this.ensureInitialized();
    writeJsonAtomic(this.archivePath, archive);
    return archive;
  }

  public resolveCategoryId(board: ActiveBoard, input?: string): string {
    if (!board.categories.length) {
      const fallback: Category = { id: 'cat-general', name: 'General', order: 0 };
      board.categories.push(fallback);
      return fallback.id;
    }
    if (!input) return board.categories[0].id;

    const norm = input.trim().toLowerCase();
    const match = board.categories.find(
      (c) => c.id.toLowerCase() === norm || c.name.toLowerCase() === norm
    );
    return match ? match.id : board.categories[0].id;
  }

  public ensureQuestionsCategory(board: ActiveBoard): Category {
    const existing = board.categories.find(
      (c) =>
        c.id.toLowerCase() === QUESTIONS_CATEGORY_ID ||
        c.name.trim().toLowerCase() === QUESTIONS_CATEGORY_NAME.toLowerCase()
    );
    if (existing) return existing;

    const cat: Category = {
      id: QUESTIONS_CATEGORY_ID,
      name: QUESTIONS_CATEGORY_NAME,
      order: board.categories.length,
    };
    board.categories.push(cat);
    return cat;
  }

  public addCategory(name: string): Category {
    const board = this.readBoard();
    const slug =
      name
        .toLowerCase()
        .replace(/[^a-z0-9äöüß]+/g, '-')
        .replace(/^-|-$/g, '') || 'category';
    const id = `cat-${slug}-${Math.floor(100 + Math.random() * 900)}`;
    const cat: Category = {
      id,
      name: name.trim(),
      order: board.categories.length,
    };
    board.categories.push(cat);
    this.saveBoard(board);
    return cat;
  }

  public updateCategory(id: string, name: string): Category | null {
    const trimmed = name.trim();
    if (!trimmed) return null;
    const board = this.readBoard();
    const cat = board.categories.find((c) => c.id === id);
    if (!cat) return null;
    cat.name = trimmed;
    this.saveBoard(board);
    return cat;
  }

  public deleteCategory(id: string): boolean {
    const board = this.readBoard();
    if (board.categories.length <= 1) return false; // Protect the last remaining category
    const idx = board.categories.findIndex((c) => c.id === id);
    if (idx === -1) return false;

    board.categories.splice(idx, 1);
    const fallbackId = board.categories[0].id;
    for (const t of board.tasks) {
      if (t.categoryId === id) {
        t.categoryId = fallbackId;
      }
    }
    board.categories.forEach((c, i) => (c.order = i));
    this.saveBoard(board);
    return true;
  }

  /**
   * Reorder categories so matching orderedIds appear first, followed by any omitted categories.
   */
  public reorderCategories(orderedIds: string[]): Category[] {
    const board = this.readBoard();
    const byId = new Map(board.categories.map((c) => [c.id, c]));
    const seen = new Set<string>();
    const reordered: Category[] = [];

    for (const id of orderedIds) {
      if (seen.has(id)) continue;
      const cat = byId.get(id);
      if (cat) {
        seen.add(id);
        reordered.push(cat);
      }
    }

    for (const cat of board.categories) {
      if (!seen.has(cat.id)) {
        reordered.push(cat);
      }
    }

    reordered.forEach((c, i) => {
      c.order = i;
    });
    board.categories = reordered;
    this.saveBoard(board);
    return board.categories;
  }

  public addTask(params: {
    title: string;
    category?: string;
    priority?: Priority;
    stage?: TaskStage;
    needsReview?: boolean;
    description?: string;
    createdBy?: Actor;
    done?: boolean;
    type?: CardType;
    answer?: string;
    relatedTaskId?: string;
    files?: string[];
    acceptance?: string[];
    blastRadius?: TaskBlastRadius;
    verifyHint?: string;
    reviewNotes?: string;
    attachments?: TaskAttachment[];
  }): Task {
    const board = this.readBoard();
    const id = `t-${board.nextTaskId++}`;
    const type: CardType = params.type === 'question' ? 'question' : 'task';

    let categoryId: string;
    if (type === 'question') {
      const norm = params.category ? params.category.trim().toLowerCase() : '';
      const matched = norm
        ? board.categories.find(
            (c) => c.id.toLowerCase() === norm || c.name.trim().toLowerCase() === norm
          )
        : undefined;
      categoryId = matched ? matched.id : this.ensureQuestionsCategory(board).id;
    } else {
      categoryId = this.resolveCategoryId(board, params.category);
    }

    const related = typeof params.relatedTaskId === 'string' ? params.relatedTaskId.trim() : '';
    const stage = type === 'task' ? normalizeStage(params.stage) ?? 'inbox' : undefined;
    const task: Task = {
      id,
      categoryId,
      type,
      title: params.title.trim(),
      description: (params.description || '').trim(),
      ...(type === 'question' ? { answer: (params.answer || '').trim() } : {}),
      ...(type === 'question' && related && related !== id ? { relatedTaskId: related } : {}),
      priority: params.priority || 'normal',
      ...(stage ? { stage } : {}),
      ...(type === 'task' && params.needsReview === true ? { needsReview: true } : {}),
      ...this.normalizeMetadataFields(params),
      done: Boolean(params.done),
      createdBy: params.createdBy || 'human',
      updatedAt: new Date().toISOString(),
    };
    board.tasks.push(task);
    this.saveBoard(board);
    return task;
  }

  public askQuestion(params: {
    title: string;
    description?: string;
    relatedTaskId?: string;
    priority?: Priority;
    category?: string;
    createdBy?: Actor;
  }): Task {
    return this.addTask({
      ...params,
      type: 'question',
      createdBy: params.createdBy ?? 'agent',
    });
  }

  public answerQuestion(id: string, answer: string): Task | null {
    const board = this.readBoard();
    const task = board.tasks.find((t) => t.id === id);
    if (!task) return null;
    if (task.type !== 'question') {
      throw new Error(`Item ${id} is not a question card.`);
    }
    task.answer = answer.trim();
    task.updatedAt = new Date().toISOString();
    this.saveBoard(board);
    return task;
  }

  public updateTask(
    id: string,
    patch: Partial<{
      title: string;
      description: string;
      priority: Priority;
      stage: TaskStage;
      needsReview: boolean;
      category: string;
      done: boolean;
      type: CardType;
      answer: string;
      relatedTaskId: string | null;
      files: string[] | null;
      acceptance: string[] | null;
      blastRadius: TaskBlastRadius | null;
      verifyHint: string | null;
      reviewNotes: string | null;
      targetIndex: number;
      beforeTaskId: string | null;
    }>
  ): Task | null {
    const board = this.readBoard();
    const idx = board.tasks.findIndex((t) => t.id === id);
    if (idx === -1) return null;

    const task = board.tasks[idx];
    if (patch.title !== undefined) task.title = patch.title.trim();
    if (patch.description !== undefined) task.description = patch.description;
    if (patch.priority !== undefined) task.priority = patch.priority;
    if (patch.category !== undefined) {
      task.categoryId = this.resolveCategoryId(board, patch.category);
    }
    if (patch.done !== undefined) task.done = patch.done;
    if (patch.type !== undefined) {
      task.type = patch.type;
      if (task.type === 'question') {
        task.answer = task.answer ?? '';
        delete task.stage;
        delete task.needsReview;
      } else {
        delete task.answer;
        delete task.relatedTaskId;
        task.stage = normalizeStage(patch.stage) ?? task.stage ?? 'inbox';
      }
    }
    if (patch.stage !== undefined && task.type === 'task') {
      const nextStage = normalizeStage(patch.stage);
      if (nextStage) {
        task.stage = nextStage;
      }
    }
    if (patch.needsReview !== undefined && task.type === 'task') {
      if (patch.needsReview === true) task.needsReview = true;
      else delete task.needsReview;
    }
    if (patch.answer !== undefined && task.type === 'question') {
      task.answer = patch.answer.trim();
    }
    if (patch.relatedTaskId !== undefined && task.type === 'question') {
      const trimmedRelated =
        typeof patch.relatedTaskId === 'string' ? patch.relatedTaskId.trim() : '';
      if (!trimmedRelated || trimmedRelated === task.id) {
        delete task.relatedTaskId;
      } else {
        task.relatedTaskId = trimmedRelated;
      }
    }
    if (patch.files !== undefined) {
      const normalizedFiles = patch.files === null ? undefined : normalizeStringList(patch.files);
      if (normalizedFiles) task.files = normalizedFiles;
      else delete task.files;
    }
    if (patch.acceptance !== undefined) {
      const normalizedAcc =
        patch.acceptance === null ? undefined : normalizeStringList(patch.acceptance);
      if (normalizedAcc) task.acceptance = normalizedAcc;
      else delete task.acceptance;
    }
    if (patch.blastRadius !== undefined) {
      const normalizedBlast =
        patch.blastRadius === null ? undefined : normalizeBlastRadius(patch.blastRadius);
      if (normalizedBlast) task.blastRadius = normalizedBlast;
      else delete task.blastRadius;
    }
    if (patch.verifyHint !== undefined) {
      const normalizedHint =
        patch.verifyHint === null ? undefined : normalizeOptionalText(patch.verifyHint);
      if (normalizedHint) task.verifyHint = normalizedHint;
      else delete task.verifyHint;
    }
    if (patch.reviewNotes !== undefined) {
      const normalizedNotes =
        patch.reviewNotes === null ? undefined : normalizeOptionalText(patch.reviewNotes);
      if (normalizedNotes) task.reviewNotes = normalizedNotes;
      else delete task.reviewNotes;
    }
    task.updatedAt = new Date().toISOString();

    if (patch.beforeTaskId !== undefined) {
      board.tasks.splice(idx, 1);
      if (typeof patch.beforeTaskId === 'string' && patch.beforeTaskId) {
        const beforeIdx = board.tasks.findIndex((t) => t.id === patch.beforeTaskId);
        if (beforeIdx !== -1) {
          board.tasks.splice(beforeIdx, 0, task);
        } else {
          board.tasks.push(task);
        }
      } else {
        board.tasks.push(task);
      }
    } else if (typeof patch.targetIndex === 'number') {
      board.tasks.splice(idx, 1);
      const bounded = Math.max(0, Math.min(patch.targetIndex, board.tasks.length));
      board.tasks.splice(bounded, 0, task);
    }

    this.saveBoard(board);
    return task;
  }

  public getBlockingQuestionsMap(board?: ActiveBoard): Map<string, string[]> {
    const targetBoard = board ?? this.readBoard();
    const blockedBy = new Map<string, string[]>();
    for (const q of targetBoard.tasks) {
      if (!q.done && q.type === 'question' && !(q.answer || '').trim() && q.relatedTaskId) {
        const list = blockedBy.get(q.relatedTaskId) ?? [];
        list.push(q.id);
        blockedBy.set(q.relatedTaskId, list);
      }
    }
    return blockedBy;
  }

  public isTaskActionable(task: Task, blockedByMap: Map<string, string[]>): boolean {
    if (task.type !== 'task' || task.done) return false;
    const stage = normalizeStage(task.stage) ?? 'inbox';
    if (stage !== 'ready') return false;
    if (task.priority === 'hold') return false;
    return (blockedByMap.get(task.id)?.length ?? 0) === 0;
  }

  public triageTask(
    id: string,
    data: {
      description?: string;
      files?: string[];
      acceptance?: string[];
      blastRadius?: TaskBlastRadius;
      verifyHint?: string;
      needsReview?: boolean;
    }
  ): { task: Task; blockedBy: string[] } | null {
    const board = this.readBoard();
    const task = board.tasks.find((t) => t.id === id);
    if (!task) return null;
    if (task.type === 'question') {
      throw new Error(`Item ${id} is a question card and cannot be triaged.`);
    }

    if (data.description !== undefined) {
      task.description = data.description.trim();
    }
    if (data.files !== undefined) {
      const files = normalizeStringList(data.files);
      if (files) task.files = files;
      else delete task.files;
    }
    if (data.acceptance !== undefined) {
      const acceptance = normalizeStringList(data.acceptance);
      if (acceptance) task.acceptance = acceptance;
      else delete task.acceptance;
    }
    if (data.blastRadius !== undefined) {
      const mergedBlast = normalizeBlastRadius({
        ...(task.blastRadius || {}),
        ...data.blastRadius,
      });
      if (mergedBlast) task.blastRadius = mergedBlast;
      else delete task.blastRadius;
    }
    if (data.verifyHint !== undefined) {
      const hint = normalizeOptionalText(data.verifyHint);
      if (hint) task.verifyHint = hint;
      else delete task.verifyHint;
    }
    if (data.needsReview !== undefined) {
      if (data.needsReview === true) task.needsReview = true;
      else delete task.needsReview;
    }

    const blockedBy = this.getBlockingQuestionsMap(board).get(id) ?? [];
    if (blockedBy.length === 0) {
      task.stage = 'triaged';
    }
    task.updatedAt = new Date().toISOString();
    this.saveBoard(board);
    return { task, blockedBy };
  }

  public moveTaskStage(id: string, stage: TaskStage): Task | null {
    const board = this.readBoard();
    const task = board.tasks.find((t) => t.id === id);
    if (!task) return null;
    if (task.type === 'question') {
      throw new Error(`Item ${id} is a question card and does not have a workflow stage.`);
    }
    task.stage = stage;
    task.updatedAt = new Date().toISOString();
    this.saveBoard(board);
    return task;
  }

  public submitTaskForReview(
    id: string,
    data?: { reviewNotes?: string; verifyHint?: string }
  ): Task | null {
    const board = this.readBoard();
    const task = board.tasks.find((t) => t.id === id);
    if (!task) return null;
    if (task.type === 'question') {
      throw new Error(`Item ${id} is a question card and cannot be submitted for review.`);
    }
    task.stage = 'review';
    task.done = false;
    if (data?.reviewNotes !== undefined) {
      const notes = normalizeOptionalText(data.reviewNotes);
      if (notes) task.reviewNotes = notes;
      else delete task.reviewNotes;
    }
    if (data?.verifyHint !== undefined) {
      const hint = normalizeOptionalText(data.verifyHint);
      if (hint) task.verifyHint = hint;
      else delete task.verifyHint;
    }
    task.updatedAt = new Date().toISOString();
    this.saveBoard(board);
    return task;
  }

  private resolveUniqueAttachmentTarget(
    task: Task,
    sanitizedName: string
  ): { name: string; storedFilename: string; relPath: string } {
    const existing = task.attachments ?? [];
    const ext = path.posix.extname(sanitizedName);
    const stem = ext ? sanitizedName.slice(0, -ext.length) : sanitizedName;

    let candidateName = sanitizedName;
    let counter = 2;
    while (
      existing.some((a) => a.name === candidateName) ||
      fs.existsSync(path.join(this.attachmentsDir, `${task.id}-${candidateName}`))
    ) {
      candidateName = `${stem}-${counter}${ext}`;
      counter++;
    }

    const storedFilename = `${task.id}-${candidateName}`;
    return {
      name: candidateName,
      storedFilename,
      relPath: `${this.dirName}/attachments/${storedFilename}`,
    };
  }

  public attachBuffer(
    taskId: string,
    content: Buffer | string,
    filename: string,
    options?: { mime?: string; summary?: string; alreadySanitized?: boolean }
  ): TaskAttachment {
    const cleanName = options?.alreadySanitized
      ? (() => {
          if (
            !filename ||
            filename.includes('\0') ||
            filename.includes('/') ||
            filename.includes('\\') ||
            filename.includes('..') ||
            filename.startsWith('.') ||
            /^[a-zA-Z]:/.test(filename)
          ) {
            throw new Error('Invalid attachment filename: path traversal is not allowed');
          }
          return cleanAttachmentBasename(filename);
        })()
      : validateAttachmentName(filename);

    const buf = typeof content === 'string' ? Buffer.from(content, 'utf-8') : content;
    if (buf.length > MAX_ATTACHMENT_BYTES) {
      const err = new Error(
        `Attachment "${cleanName}" exceeds maximum size of ${MAX_ATTACHMENT_BYTES} bytes.`
      ) as Error & { code?: string };
      err.code = 'ATTACHMENT_TOO_LARGE';
      throw err;
    }

    const board = this.readBoard();
    const task = board.tasks.find((t) => t.id === taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found.`);
    }

    const target = this.resolveUniqueAttachmentTarget(task, cleanName);
    fs.mkdirSync(this.attachmentsDir, { recursive: true });
    const attachmentsRoot = path.resolve(this.attachmentsDir);
    const destPath = path.resolve(this.attachmentsDir, target.storedFilename);
    if (!destPath.startsWith(attachmentsRoot + path.sep)) {
      throw new Error('Invalid attachment path: escapes attachments directory');
    }

    fs.writeFileSync(destPath, buf);
    const mime = normalizeOptionalText(options?.mime) ?? inferMimeType(target.name);
    const summary = normalizeOptionalText(options?.summary);
    const attachment: TaskAttachment = {
      name: target.name,
      path: target.relPath,
      mime,
      ...(summary ? { summary } : {}),
    };

    task.attachments = [...(task.attachments ?? []), attachment];
    task.updatedAt = new Date().toISOString();
    this.saveBoard(board);
    return attachment;
  }

  public attachFile(
    taskId: string,
    sourceFilePath: string,
    options?: { name?: string; mime?: string; summary?: string }
  ): TaskAttachment {
    const resolvedSource = path.resolve(sourceFilePath);
    if (!fs.existsSync(resolvedSource)) {
      throw new Error(`Attachment source file not found: ${sourceFilePath}`);
    }
    const stat = fs.statSync(resolvedSource);
    if (!stat.isFile()) {
      throw new Error(`Attachment path is not a file: ${sourceFilePath}`);
    }
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      const err = new Error(
        `Attachment "${path.basename(resolvedSource)}" exceeds maximum size of ${MAX_ATTACHMENT_BYTES} bytes.`
      ) as Error & { code?: string };
      err.code = 'ATTACHMENT_TOO_LARGE';
      throw err;
    }

    const safeName = options?.name
      ? validateAttachmentName(options.name)
      : sanitizeAttachmentName(resolvedSource);
    const buf = fs.readFileSync(resolvedSource);
    return this.attachBuffer(taskId, buf, safeName, {
      mime: options?.mime,
      summary: options?.summary,
      alreadySanitized: true,
    });
  }

  public attachJsonSnapshot(
    taskId: string,
    snapshot: unknown,
    options?: { name?: string; summary?: string }
  ): TaskAttachment {
    const safeName = options?.name ? validateAttachmentName(options.name) : 'context.json';
    const jsonText = JSON.stringify(snapshot, null, 2) + '\n';
    return this.attachBuffer(taskId, jsonText, safeName, {
      mime: 'application/json',
      summary: options?.summary,
      alreadySanitized: true,
    });
  }

  public resolveAttachmentFile(
    taskId: string,
    name: string
  ): { attachment: TaskAttachment; fullPath: string } | null {
    if (
      !name ||
      name.includes('\0') ||
      name.includes('/') ||
      name.includes('\\') ||
      name.includes('..') ||
      name.startsWith('.') ||
      /^[a-zA-Z]:/.test(name)
    ) {
      throw new Error('Invalid attachment name');
    }

    const board = this.readBoard();
    const task = board.tasks.find((t) => t.id === taskId);
    if (!task || !Array.isArray(task.attachments)) return null;

    const attachment = task.attachments.find(
      (a) => a.name === name || path.posix.basename(a.path) === name
    );
    if (!attachment) return null;

    const attachmentsRoot = path.resolve(this.attachmentsDir);
    const fullPath = path.resolve(this.projectRoot, attachment.path);
    if (!fullPath.startsWith(attachmentsRoot + path.sep)) {
      throw new Error('Invalid attachment path');
    }
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      return null;
    }

    return { attachment, fullPath };
  }

  public deleteTask(id: string): boolean {
    const board = this.readBoard();
    const before = board.tasks.length;
    board.tasks = board.tasks.filter((t) => t.id !== id);
    if (board.tasks.length !== before) {
      this.saveBoard(board);
      return true;
    }

    const archive = this.readArchive();
    const archBefore = archive.archived.length;
    archive.archived = archive.archived.filter((t) => t.id !== id);
    if (archive.archived.length !== archBefore) {
      this.saveArchive(archive);
      return true;
    }
    return false;
  }

  public archiveDoneTasks(completedBy: Actor = 'human', onlyTaskId?: string): ArchivedTask[] {
    const board = this.readBoard();
    const archive = this.readArchive();
    const catMap = new Map(board.categories.map((c) => [c.id, c.name]));

    const toArchive: Task[] = [];
    const remaining: Task[] = [];

    for (const t of board.tasks) {
      const shouldArchive = onlyTaskId ? t.id === onlyTaskId : t.done;
      if (shouldArchive) {
        toArchive.push(t);
      } else {
        remaining.push(t);
      }
    }

    if (toArchive.length === 0) return [];

    const now = new Date().toISOString();
    const newlyArchived: ArchivedTask[] = toArchive.map((t) => ({
      id: t.id,
      categoryId: t.categoryId,
      categoryName: catMap.get(t.categoryId) || 'Unknown',
      ...(t.type === 'question' ? { type: 'question' as CardType, answer: t.answer ?? '' } : {}),
      ...(t.type === 'question' && t.relatedTaskId ? { relatedTaskId: t.relatedTaskId } : {}),
      title: t.title,
      description: t.description,
      priority: t.priority,
      ...(t.type !== 'question' && t.stage ? { stage: t.stage } : {}),
      ...(t.type !== 'question' && t.needsReview ? { needsReview: true } : {}),
      ...this.normalizeMetadataFields(t),
      createdBy: t.createdBy,
      completedBy,
      completedAt: now,
    }));

    board.tasks = remaining;
    archive.archived = [...newlyArchived, ...archive.archived];

    this.saveArchive(archive);
    this.saveBoard(board);
    return newlyArchived;
  }

  public reopenTask(id: string): Task | null {
    const board = this.readBoard();
    const active = board.tasks.find((t) => t.id === id);
    if (active) {
      active.done = false;
      active.updatedAt = new Date().toISOString();
      this.saveBoard(board);
      return active;
    }

    const archive = this.readArchive();
    const archIdx = archive.archived.findIndex((t) => t.id === id);
    if (archIdx === -1) return null;

    const [archived] = archive.archived.splice(archIdx, 1);
    const type: CardType = archived.type === 'question' ? 'question' : 'task';
    let targetCatId: string;
    if (board.categories.some((c) => c.id === archived.categoryId)) {
      targetCatId = archived.categoryId;
    } else if (type === 'question') {
      const normName = (archived.categoryName || '').trim().toLowerCase();
      const matched = normName
        ? board.categories.find((c) => c.name.trim().toLowerCase() === normName)
        : undefined;
      targetCatId = matched ? matched.id : this.ensureQuestionsCategory(board).id;
    } else {
      targetCatId = this.resolveCategoryId(board, archived.categoryName);
    }

    const related =
      typeof archived.relatedTaskId === 'string' ? archived.relatedTaskId.trim() : '';
    const stage = type === 'task' ? normalizeStage(archived.stage) ?? 'inbox' : undefined;
    const restored: Task = {
      id: archived.id,
      categoryId: targetCatId,
      type,
      title: archived.title,
      description: archived.description,
      ...(type === 'question' ? { answer: String(archived.answer || '') } : {}),
      ...(type === 'question' && related && related !== archived.id
        ? { relatedTaskId: related }
        : {}),
      priority: normalizePriority(archived.priority) ?? 'normal',
      ...(stage ? { stage } : {}),
      ...(type === 'task' && archived.needsReview ? { needsReview: true } : {}),
      ...this.normalizeMetadataFields(archived),
      done: false,
      createdBy: archived.createdBy,
      updatedAt: new Date().toISOString(),
    };

    board.tasks.push(restored);
    this.saveBoard(board);
    this.saveArchive(archive);
    return restored;
  }
}
