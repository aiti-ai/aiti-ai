/**
 * Date buckets for the sidebar's "sort by date" view (current project only).
 *
 * The buckets follow the viewer's local days: Today, Yesterday, Previous
 * 7 days, Earlier. `modified` is a session's ISO timestamp; an unparsable
 * value falls into Earlier so the row never disappears from the list.
 */

export type DateBucket = "today" | "yesterday" | "previous7" | "earlier";

export const DATE_BUCKET_ORDER: readonly DateBucket[] = ["today", "yesterday", "previous7", "earlier"];

function startOfLocalDay(now: Date, daysAgo: number): number {
  // Date's constructor normalizes across DST boundaries and month edges.
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).getTime();
}

export function dateBucket(modified: string | number | Date, now: Date = new Date()): DateBucket {
  const time = modified instanceof Date
    ? modified.getTime()
    : typeof modified === "number"
      ? modified
      : new Date(String(modified)).getTime();
  if (!Number.isFinite(time)) return "earlier";
  if (time >= startOfLocalDay(now, 0)) return "today";
  if (time >= startOfLocalDay(now, 1)) return "yesterday";
  if (time >= startOfLocalDay(now, 7)) return "previous7";
  return "earlier";
}

export interface DateGroup<T> {
  bucket: DateBucket;
  sessions: T[];
}

/** Group sessions into non-empty date buckets, keeping the caller's order inside each
 *  bucket and dropping empty buckets. */
export function groupSessionsByDate<T>(
  sessions: readonly T[],
  modifiedOf: (session: T) => string,
  now: Date = new Date(),
): DateGroup<T>[] {
  const buckets = new Map<DateBucket, T[]>();
  for (const session of sessions) {
    const bucket = dateBucket(modifiedOf(session), now);
    const rows = buckets.get(bucket);
    if (rows) rows.push(session);
    else buckets.set(bucket, [session]);
  }
  return DATE_BUCKET_ORDER
    .filter((bucket) => (buckets.get(bucket)?.length ?? 0) > 0)
    .map((bucket) => ({ bucket, sessions: buckets.get(bucket) as T[] }));
}
