// Client-safe formatting helpers. All accept Date | number (epoch ms) where a time is expected.

type TimeInput = Date | number

const toMs = (t: TimeInput) => (typeof t === 'number' ? t : t.getTime())

// Everything here renders identically on the server (Bun) and in every browser, so server-rendered
// text hydrates cleanly. That rules out Intl for words: ICU versions disagree ("Sep" vs "Sept" in
// en-GB, "1 hr. ago" …), and an implicit locale or time zone differs between the host and the
// viewer. Names come from fixed English tables, dates are UTC unless the caller asks for the
// viewer's local zone — which only a component that has hydrated may do (see RelativeTime).
// Numbers use Intl with an explicit 'en-US' locale (grouping, compact, currency, percent are
// stable across ICU builds for en-US, and the tests pin the exact strings).

export const MONTHS_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const
export const WEEKDAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

type RelativeUnit = 'year' | 'month' | 'week' | 'day' | 'hour' | 'minute'

const UNITS: Array<[RelativeUnit, number]> = [
  ['year', 365 * 24 * 3600 * 1000],
  ['month', 30 * 24 * 3600 * 1000],
  ['week', 7 * 24 * 3600 * 1000],
  ['day', 24 * 3600 * 1000],
  ['hour', 3600 * 1000],
  ['minute', 60 * 1000],
]

/** `value` units from now, in words: "yesterday", "last week", "3 hours ago", "in 2 days". */
function relativePhrase(value: number, unit: RelativeUnit): string {
  if (unit === 'day' && Math.abs(value) === 1) return value < 0 ? 'yesterday' : 'tomorrow'
  if ((unit === 'week' || unit === 'month' || unit === 'year') && Math.abs(value) === 1) {
    return `${value < 0 ? 'last' : 'next'} ${unit}`
  }
  const n = Math.abs(value)
  const amount = `${formatNumber(n)} ${unit}${n === 1 ? '' : 's'}`
  return value < 0 ? `${amount} ago` : `in ${amount}`
}

/** "just now", "5 minutes ago", "in 2 hours", "yesterday", "3 weeks ago". */
export function formatRelativeTime(time: TimeInput, now: TimeInput = Date.now()): string {
  const diff = toMs(time) - toMs(now)
  const abs = Math.abs(diff)
  if (abs < 45 * 1000) return 'just now'
  for (const [unit, ms] of UNITS) {
    if (abs >= ms || unit === 'minute') return relativePhrase(Math.round(diff / ms), unit)
  }
  return 'just now'
}

/** Which clock a date is shown on: UTC (same everywhere: the default) or the viewer's own zone. */
export type TimeZoneMode = 'utc' | 'local'

const pad2 = (n: number) => String(n).padStart(2, '0')

/**
 * "4 Dec 2026"; with `withTime`: "4 Dec 2026, 14:05 UTC" (24-hour). `zone: 'local'` uses the
 * runtime's time zone and drops the "UTC" — only call it after hydration (in an effect or event),
 * never while server-rendering, or the server's zone leaks into the page.
 */
export function formatDate(time: TimeInput, withTime = false, zone: TimeZoneMode = 'utc'): string {
  const d = new Date(toMs(time))
  const utc = zone === 'utc'
  const day = utc ? d.getUTCDate() : d.getDate()
  const month = utc ? d.getUTCMonth() : d.getMonth()
  const year = utc ? d.getUTCFullYear() : d.getFullYear()
  const date = `${day} ${MONTHS_SHORT[month]} ${year}`
  if (!withTime) return date
  const hours = utc ? d.getUTCHours() : d.getHours()
  const minutes = utc ? d.getUTCMinutes() : d.getMinutes()
  return `${date}, ${pad2(hours)}:${pad2(minutes)}${utc ? ' UTC' : ''}`
}

/** 12345 → "12,345". */
export function formatNumber(n: number, maximumFractionDigits = 0): string {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits }).format(n)
}

/** 1234 → "1.2K", 2500000 → "2.5M". */
export function formatCompact(n: number): string {
  return new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(n)
}

/** Ratio (0–1) → "67%". Returns "—" for NaN/undefined (e.g. 0/0). */
export function formatPercent(ratio: number | null | undefined, fractionDigits = 0): string {
  if (ratio == null || !Number.isFinite(ratio)) return '—'
  return new Intl.NumberFormat('en-US', {
    style: 'percent',
    maximumFractionDigits: fractionDigits,
    minimumFractionDigits: 0,
  }).format(ratio)
}

/** Safe ratio: 0 when the denominator is 0. */
export function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator
}

/** 950 → "950ms", 61000 → "1m 1s", 3_700_000 → "1h 1m". */
export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`
}

/** 0.0421 → "$0.04", 12.5 → "$12.50", tiny non-zero → "<$0.01". */
export function formatUsd(usd: number | null | undefined): string {
  if (usd == null || !Number.isFinite(usd)) return '—'
  if (usd > 0 && usd < 0.01) return '<$0.01'
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(usd)
}

/** 1 → "1 finding", 3 → "3 findings". */
export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${formatNumber(count)} ${count === 1 ? singular : plural}`
}

/** Short commit SHA: "3f9c2ab". */
export function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : '—'
}

/** Document title: pageTitle('Reviews', 'acme') → "Reviews · acme · squash". */
export function pageTitle(...parts: Array<string | null | undefined>): string {
  return [...parts.filter(Boolean), 'squash'].join(' · ')
}
