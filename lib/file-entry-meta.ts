import { promises as fs } from "fs";
import path from "path";

/** A listed directory entry before its filesystem metadata is filled in. */
export interface ListedEntry {
  name: string;
  isDir: boolean;
  size: number;
  modified: string;
}

export interface EntryMetaStat {
  size: number;
  mtimeMs: number;
}

export interface AttachEntryMetaOptions {
  /** Maximum number of stat calls in flight. Defaults to 32. */
  concurrency?: number;
  /** Overall time budget; entries not measured in time keep the placeholder values. Defaults to 300ms. */
  budgetMs?: number;
  /** Injectable stat for tests. Defaults to fs.promises.stat. */
  stat?: (filePath: string) => Promise<EntryMetaStat>;
}

const DEFAULT_CONCURRENCY = 32;
const DEFAULT_BUDGET_MS = 300;

/**
 * Fill `size` (real bytes for files, 0 for directories) and `modified` (ISO mtime)
 * on a directory listing. Directories are never measured recursively: a directory's
 * size is always 0 because walking its subtree would make listing unbounded.
 *
 * The work is opt-in and bounded: at most `concurrency` stat calls run at once and
 * entries not reached before `budgetMs` keep the placeholders. Per-entry failures
 * (a file deleted between readdir and stat, an unreadable link) are silently left
 * as placeholders so the listing itself never fails because of metadata.
 */
export async function attachEntryMeta<T extends ListedEntry>(
  directory: string,
  entries: T[],
  options: AttachEntryMetaOptions = {},
): Promise<T[]> {
  if (entries.length === 0) return entries;

  const stat = options.stat ?? ((filePath: string) => fs.stat(filePath));
  const concurrency = Math.max(1, Math.min(options.concurrency ?? DEFAULT_CONCURRENCY, entries.length));
  const budgetMs = Math.max(0, options.budgetMs ?? DEFAULT_BUDGET_MS);

  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      active = false;
      resolve();
    }, budgetMs);
  });

  const work = (async () => {
    let next = 0;
    const workers = Array.from({ length: concurrency }, async () => {
      while (active) {
        const index = next++;
        if (index >= entries.length) return;
        const entry = entries[index];
        try {
          const info = await stat(path.join(directory, entry.name));
          if (active) {
            entry.size = entry.isDir ? 0 : info.size;
            entry.modified = new Date(info.mtimeMs).toISOString();
          }
        } catch {
          // Keep placeholders: the row simply renders without metadata.
        }
      }
    });
    await Promise.all(workers);
  })();

  try {
    await Promise.race([work, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return entries;
}
