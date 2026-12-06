export type Priority = 'hold' | 'low' | 'normal' | 'high';
export type Actor = 'human' | 'agent';
export type CardType = 'task' | 'question';
export type TaskStage = 'inbox' | 'triaged' | 'ready' | 'in_progress' | 'review';

export interface TaskBlastRadius {
  state?: string;
  ui?: string;
  lifecycle?: string;
}

export interface TaskAttachment {
  name: string;
  path: string;
  mime?: string;
  summary?: string;
}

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
  stage?: TaskStage;
  needsReview?: boolean;
  files?: string[];
  acceptance?: string[];
  blastRadius?: TaskBlastRadius;
  verifyHint?: string;
  reviewNotes?: string;
  attachments?: TaskAttachment[];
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
  stage?: TaskStage;
  needsReview?: boolean;
  files?: string[];
  acceptance?: string[];
  blastRadius?: TaskBlastRadius;
  verifyHint?: string;
  reviewNotes?: string;
  attachments?: TaskAttachment[];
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
  projectId?: string;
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
  projectId?: string;
}

export interface RunningServerInfo {
  pid: number;
  port: number;
  url: string;
  startedAt: string;
  version?: string;
  buildId?: string;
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

export type SyncProvider = 'relay' | 'github-gist';
export type SyncOpType =
  | 'ADD_TASK'
  | 'UPDATE_TASK'
  | 'COMPLETE_TASK'
  | 'DELETE_TASK'
  | 'ADD_CATEGORY';

export interface AddTaskOpPayload {
  tempId: string;
  title: string;
  type?: CardType;
  categoryId?: string;
  categoryName?: string;
  priority?: Priority;
  stage?: TaskStage;
  needsReview?: boolean;
  description?: string;
  answer?: string;
  relatedTaskId?: string;
  files?: string[];
  acceptance?: string[];
  blastRadius?: TaskBlastRadius;
  verifyHint?: string;
  reviewNotes?: string;
}

export interface UpdateTaskOpPayload {
  taskId: string;
  title?: string;
  description?: string;
  priority?: Priority;
  stage?: TaskStage;
  needsReview?: boolean;
  categoryId?: string;
  categoryName?: string;
  done?: boolean;
  type?: CardType;
  answer?: string;
  relatedTaskId?: string | null;
  files?: string[] | null;
  acceptance?: string[] | null;
  blastRadius?: TaskBlastRadius | null;
  verifyHint?: string | null;
  reviewNotes?: string | null;
}

export interface CompleteTaskOpPayload {
  taskId: string;
  keep?: boolean;
}

export interface DeleteTaskOpPayload {
  taskId: string;
}

export interface AddCategoryOpPayload {
  tempId?: string;
  name: string;
}

export type SyncOpPayload =
  | AddTaskOpPayload
  | UpdateTaskOpPayload
  | CompleteTaskOpPayload
  | DeleteTaskOpPayload
  | AddCategoryOpPayload;

export interface SyncOperation {
  opId: string;
  projectId: string;
  type: SyncOpType;
  createdAt: string;
  payload: SyncOpPayload;
}

export interface RelayProjectSnapshot {
  projectId: string;
  projectName: string;
  syncedAt: string;
  board: ActiveBoard;
}

export interface RelayStateResponse {
  projects: RelayProjectSnapshot[];
  pendingOps: SyncOperation[];
  serverTime: string;
}

export interface SyncConfig {
  version: 1;
  provider?: SyncProvider;
  relayUrl: string;
  token: string;
  autoSync: boolean;
  gistId?: string;
  githubUser?: string;
  pwaUrl?: string;
  apiBaseUrl?: string;
  encryptionKey?: string;
}

export interface ProjectSyncState {
  projectId: string;
  lastSyncedAt: string;
  appliedOpIds: string[];
  tempIdMap: Record<string, string>;
}

export interface SyncStateStore {
  version: 1;
  projects: Record<string, ProjectSyncState>;
}

export interface ProjectSyncResult {
  projectId: string;
  projectPath: string;
  projectName: string;
  appliedCount: number;
  skippedCount: number;
  ackedCount: number;
  pushed: boolean;
  warnings: string[];
}

export interface SyncAllResult {
  synced: ProjectSyncResult[];
  skippedMissing: string[];
  errors: Array<{ projectPath: string; error: string }>;
}

export type AnnotationKind = 'point' | 'box';
export type CaptureTargetMode = 'screen' | 'window';

export interface ImageAnnotation {
  id: string;
  kind: AnnotationKind;
  x: number;
  y: number;
  w?: number;
  h?: number;
  nx: number;
  ny: number;
  nw?: number;
  nh?: number;
  text: string;
  taskId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AnnotatedImage {
  id: string;
  filename: string;
  path: string;
  width: number;
  height: number;
  mime: string;
  source?: string;
  taskId?: string;
  capturedAt: string;
  annotations: ImageAnnotation[];
}

export interface AnnotationPruneResult {
  removedAnnotations: number;
  removedImages: string[];
  removedSessions: string[];
  touchedSessions: string[];
}

export interface AnnotationSession {
  version: 1;
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  images: AnnotatedImage[];
}

export interface AnnotationSessionSummary {
  id: string;
  name: string;
  path: string;
  createdAt: string;
  updatedAt: string;
  imageCount: number;
  annotationCount: number;
}

export interface CaptureConfig {
  hotkey: string;
  target: CaptureTargetMode;
}

export interface CaptureStatus {
  platform: NodeJS.Platform;
  globalHotkeySupported: boolean;
  nativeCaptureSupported: boolean;
  armed: boolean;
  projectPath: string | null;
  sessionId: string | null;
  config: CaptureConfig;
  lastCaptureAt?: string;
  lastError?: string;
}
