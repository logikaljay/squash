// Time windows for analytics (docs/architecture.md → "Analytics definitions").
//
// A range of N days ends at the start of the next UTC day, so "today" is always the last (partial)
// day and the windows of two people looking at the same page on the same UTC day agree. The
// comparison window is the N days immediately before it.

export const RANGE_DAYS = [7, 30, 90] as const
export type RangeDays = (typeof RANGE_DAYS)[number]

export const DAY_MS = 24 * 3600 * 1000

export interface Window {
  /** Inclusive, epoch ms. */
  start: number
  /** Exclusive, epoch ms. */
  end: number
}

export interface Bucket {
  /** Inclusive start of the bucket (clipped to the window start). */
  start: number
  /** Exclusive end. */
  end: number
}

export interface RangeWindows {
  days: RangeDays
  current: Window
  previous: Window
  /** Bucket size: one day for 7/30-day ranges, one week for 90 days. */
  bucketMs: number
  buckets: Bucket[]
}

/** Start of the UTC day after `now`. */
export function endOfUtcDay(now: number): number {
  return Math.floor(now / DAY_MS) * DAY_MS + DAY_MS
}

export function rangeWindows(days: RangeDays, now: number = Date.now()): RangeWindows {
  const end = endOfUtcDay(now)
  const start = end - days * DAY_MS
  const bucketMs = days >= 90 ? 7 * DAY_MS : DAY_MS
  // Buckets count backwards from the end, so the last bucket is always the most recent full
  // bucket-sized slice (ending tomorrow 00:00 UTC); only the first may be clipped.
  const n = Math.ceil((end - start) / bucketMs)
  const buckets: Bucket[] = []
  for (let i = 0; i < n; i++) {
    const bEnd = end - (n - 1 - i) * bucketMs
    buckets.push({ start: Math.max(start, bEnd - bucketMs), end: bEnd })
  }
  return { days, current: { start, end }, previous: { start: start - days * DAY_MS, end: start }, bucketMs, buckets }
}

/** Index of the bucket holding `t` (must be inside the window). Mirrors the SQL in queries.ts. */
export function bucketIndex(w: RangeWindows, t: number): number {
  return w.buckets.length - 1 - Math.floor((w.current.end - 1 - t) / w.bucketMs)
}

/** Median of a list of numbers; null when empty. */
export function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2
}
