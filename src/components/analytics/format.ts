import { formatNumber, MONTHS_SHORT, WEEKDAYS_SHORT } from '@/lib/format'

// Client-side formatting for analytics: deltas against the previous period, and URL ↔ filter values.

export const RANGES = ['7d', '30d', '90d'] as const
export type RangeParam = (typeof RANGES)[number]
export const DEFAULT_RANGE: RangeParam = '30d'
export const rangeDays = (r: RangeParam | undefined): 7 | 30 | 90 =>
  r === '7d' ? 7 : r === '90d' ? 90 : r === '30d' ? 30 : 30

export interface Delta {
  text: string
  /** Direction of the change; 0 = no change. */
  sign: -1 | 0 | 1
}

/** "+12%", "−3%", "No change"; against zero: "+4" (a percentage of nothing means nothing). */
export function countDelta(current: number, previous: number): Delta | null {
  if (current === 0 && previous === 0) return null
  if (previous === 0) return { text: `+${formatNumber(current)}`, sign: 1 }
  const change = (current - previous) / previous
  const pct = Math.round(change * 100)
  if (pct === 0) return { text: 'No change', sign: 0 }
  return { text: `${pct > 0 ? '+' : '−'}${formatNumber(Math.abs(pct))}%`, sign: pct > 0 ? 1 : -1 }
}

/** Percentage points between two rates: "+5 pts", "−3 pts". Null when either side has no data. */
export function rateDelta(current: number | null, previous: number | null): Delta | null {
  if (current == null || previous == null) return null
  const pts = Math.round((current - previous) * 100)
  if (pts === 0) return { text: 'No change', sign: 0 }
  return { text: `${pts > 0 ? '+' : '−'}${Math.abs(pts)} pts`, sign: pts > 0 ? 1 : -1 }
}

/** Tone for a delta where "up" is good (resolved, rate) or neutral (activity counts). */
export function deltaTone(d: Delta | null, upIsGood: boolean | null): 'neutral' | 'good' | 'bad' {
  if (!d || d.sign === 0 || upIsGood == null) return 'neutral'
  return d.sign > 0 === upIsGood ? 'good' : 'bad'
}

/** The single scope select encodes "all", an org or a repo in one value. */
export type ScopeValue = 'all' | `org:${string}` | `repo:${string}`

export function scopeValue(filters: { org?: string | null; repo?: string | null }): ScopeValue {
  if (filters.repo) return `repo:${filters.repo}`
  if (filters.org) return `org:${filters.org}`
  return 'all'
}

export function scopeParams(value: ScopeValue): { org: string | undefined; repo: string | undefined } {
  if (value.startsWith('repo:')) return { org: undefined, repo: value.slice(5) }
  if (value.startsWith('org:')) return { org: value.slice(4), repo: undefined }
  return { org: undefined, repo: undefined }
}

// Fixed month/weekday names from lib/format (Intl differs between Bun's ICU and browsers, which
// breaks hydration). Analytics days are UTC buckets, so labels are UTC too.

/** "1 Dec" (UTC), with the year when `withYear`. */
export function utcDay(ms: number, withYear = false): string {
  const d = new Date(ms)
  return `${d.getUTCDate()} ${MONTHS_SHORT[d.getUTCMonth()]}${withYear ? ` ${d.getUTCFullYear()}` : ''}`
}

/** "1 Dec" for day buckets, "24 Nov" for weeks; `long`: "Mon 1 Dec" / "24 Nov – 30 Nov". */
export function bucketLabel(start: number, end: number, long = false): string {
  const days = Math.round((end - start) / 86_400_000)
  if (!long) return utcDay(start)
  if (days <= 1) return `${WEEKDAYS_SHORT[new Date(start).getUTCDay()]} ${utcDay(start)}`
  return `${utcDay(start)} – ${utcDay(end - 1)}`
}
