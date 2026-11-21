export type Priority = 'low' | 'normal' | 'high';
export type Actor = 'human' | 'agent';
export type CardType = 'task' | 'question';

export interface Category {
  id: string;
  name: string;
  order: number;
}

export interface Task {
  id: string;
  categoryId: string;
  type: CardType;
  title: string;
  description: string;
  answer?: string;
  relatedTaskId?: string;
  priority: Priority;
  done: boolean;
  createdBy: Actor;
  updatedAt: string;
}

export interface ActiveBoard {
  version: number;
  nextTaskId: number;
  categories: Category[];
  tasks: Task[];
}

export interface ArchivedTask {
  id: string;
  categoryId: string;
  categoryName: string;
  type?: CardType;
  title: string;
  description: string;
  answer?: string;
  relatedTaskId?: string;
  priority: Priority;
  createdBy: Actor;
  completedBy: Actor;
  completedAt: string;
}

export interface ArchiveStore {
  version: number;
  archived: ArchivedTask[];
}

export interface RegisteredProject {
  path: string;
  name: string;
  lastOpenedAt: string;
}

export interface ProjectRegistry {
  version: number;
  projects: RegisteredProject[];
}

export interface ProjectSummary {
  path: string;
  name: string;
  lastOpenedAt: string;
  exists: boolean;
  hasBoard: boolean;
  openCount: number;
  unansweredQuestionCount?: number;
}

export interface RunningServerInfo {
  pid: number;
  port: number;
  url: string;
  startedAt: string;
}

export interface AgentInstructionTarget {
  file: string;
  label: string;
  exists: boolean;
  hasInstructions: boolean;
}

export interface AgentInjectResult {
  file: string;
  status: 'added' | 'updated' | 'already_present' | 'error';
  error?: string;
}
