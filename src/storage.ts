import fs from 'node:fs';
import path from 'node:path';
import {
  ActiveBoard,
  Actor,
  ArchivedTask,
  ArchiveStore,
  Category,
  Priority,
  Task,
} from './types.js';

const BACKLOG_JSONC_HEADER = [
  '// cork — Active project backlog (managed by `cork` CLI & local web UI).',
  '// Archive: `.cork/archive.json` (completed tasks — do NOT read unless explicitly asked).',
  '// Prefer CLI for updates (keeps IDs, timestamps & atomic writes consistent):',
  '//   cork list --json',
  '//   cork add "<title>" -c "<category>" -p <low|normal|high> -d "<details>" --by agent',
  '//   cork update <id> [--title ...] [--cat ...] [--prio ...] [--desc ...]',
  '//   cork done <id> --by agent  (archives automatically)',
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
  public readonly dirPath: string;
  public readonly backlogPath: string;
  public readonly archivePath: string;
  private readonly isJsoncBacklog: boolean;

  constructor(cwd: string = process.cwd()) {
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
      ? raw.tasks.map((t) => ({
          id: String(t.id),
          categoryId: String(t.categoryId || categories[0]?.id || 'cat-backlog'),
          title: String(t.title || 'Untitled'),
          description: String(t.description || ''),
          priority: (['low', 'normal', 'high'].includes(t.priority as string)
            ? t.priority
            : 'normal') as Priority,
          done: Boolean(t.done),
          createdBy: (t.createdBy === 'agent' ? 'agent' : 'human') as Actor,
          updatedAt: t.updatedAt || new Date().toISOString(),
        }))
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
    description?: string;
    createdBy?: Actor;
    done?: boolean;
  }): Task {
    const board = this.readBoard();
    const id = `t-${board.nextTaskId++}`;
    const task: Task = {
      id,
      categoryId: this.resolveCategoryId(board, params.category),
      title: params.title.trim(),
      description: (params.description || '').trim(),
      priority: params.priority || 'normal',
      done: Boolean(params.done),
      createdBy: params.createdBy || 'human',
      updatedAt: new Date().toISOString(),
    };
    board.tasks.push(task);
    this.saveBoard(board);
    return task;
  }

  public updateTask(
    id: string,
    patch: Partial<{
      title: string;
      description: string;
      priority: Priority;
      category: string;
      done: boolean;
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
      title: t.title,
      description: t.description,
      priority: t.priority,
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
    const targetCatId = board.categories.some((c) => c.id === archived.categoryId)
      ? archived.categoryId
      : this.resolveCategoryId(board, archived.categoryName);

    const restored: Task = {
      id: archived.id,
      categoryId: targetCatId,
      title: archived.title,
      description: archived.description,
      priority: archived.priority,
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
