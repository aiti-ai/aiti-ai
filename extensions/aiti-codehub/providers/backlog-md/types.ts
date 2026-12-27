/**
 * Backlog.md-compatible data model.
 *
 * These types are the on-disk shape (Markdown + YAML frontmatter), not codehub's
 * meta-model. `api.ts` maps them onto ForgeWorkItem / ForgeComment / ForgeActivity.
 */

/** One checklist row (`- [ ] #1 text`). */
export type BacklogChecklistItem = {
  text: string;
  done: boolean;
};

/** One comment block in `## Comments`. */
export type BacklogComment = {
  createdAt?: string;
  body: string;
};

/** A parsed task / draft file. */
export type BacklogTask = {
  id: string;
  title: string;
  status: string;
  assignees: string[];
  createdDate?: string;
  updatedDate?: string;
  dueDate?: string;
  labels: string[];
  milestone?: string;
  dependencies: string[];
  priority?: string;
  type?: string;
  ordinal?: number;
  parentTaskId?: string;
  project?: string;
  description: string;
  acceptanceCriteria: BacklogChecklistItem[];
  definitionOfDone: BacklogChecklistItem[];
  plan?: string;
  notes?: string;
  finalSummary?: string;
  comments: BacklogComment[];
  /** Path on this host. */
  filePath: string;
  archived: boolean;
  draft: boolean;
};

/** Project configuration (`backlog/config.yml` or `backlog.config.yml`). */
export type BacklogConfig = {
  projectName: string;
  defaultStatus: string;
  statuses: string[];
  taskPrefix: string;
  zeroPaddedIds?: number;
  priorities: string[];
  types: string[];
  labels: string[];
  milestones: string[];
  definitionOfDone: string[];
  closedStatuses: string[];
  /** Only set when config lives at the project root. */
  backlogDirectory?: string;
};

/** A resolved Backlog.md project on disk. */
export type BacklogStore = {
  /** The project root (the directory the config was found from). */
  root: string;
  /** Absolute backlog directory. */
  dir: string;
  configPath: string;
  config: BacklogConfig;
  tasksDir: string;
  draftsDir: string;
  archiveTasksDir: string;
  milestonesDir: string;
};

/** Changes a write applies to one parsed file. */
export type BacklogTaskChanges = {
  title?: string;
  status?: string;
  priority?: string | null;
  type?: string | null;
  milestone?: string | null;
  dueDate?: string | null;
  assignees?: string[];
  labels?: string[];
  dependencies?: string[];
  parentTaskId?: string | null;
  description?: string;
  acceptanceCriteria?: BacklogChecklistItem[];
  definitionOfDone?: BacklogChecklistItem[];
  plan?: string | null;
  notes?: string | null;
  finalSummary?: string | null;
  addComment?: string;
  ordinal?: number;
};
