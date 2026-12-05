import { afterEach, describe, expect, test } from 'bun:test'
import {
  formatCompact,
  formatDate,
  formatDuration,
  formatNumber,
  formatPercent,
  formatRelativeTime,
  formatUsd,
  pluralize,
  ratio,
} from './format'

const NOW = new Date('2026-12-04T12:00:00Z').getTime()

describe('formatRelativeTime', () => {
  test.each([
    [NOW - 10_000, 'just now'],
    [NOW - 5 * 60_000, '5 minutes ago'],
    [NOW - 3 * 3600_000, '3 hours ago'],
    [NOW - 24 * 3600_000, 'yesterday'],
    [NOW - 3 * 7 * 24 * 3600_000, '3 weeks ago'],
    [NOW + 2 * 3600_000, 'in 2 hours'],
    [NOW - 50_000, '1 minute ago'],
    [NOW - 3600_000, '1 hour ago'],
    [NOW + 24 * 3600_000, 'tomorrow'],
    [NOW - 2 * 24 * 3600_000, '2 days ago'],
    [NOW - 7 * 24 * 3600_000, 'last week'],
    [NOW + 7 * 24 * 3600_000, 'next week'],
    [NOW - 30 * 24 * 3600_000, 'last month'],
    [NOW - 3 * 30 * 24 * 3600_000, '3 months ago'],
    [NOW - 365 * 24 * 3600_000, 'last year'],
    [NOW - 2 * 365 * 24 * 3600_000, '2 years ago'],
  ])('%p → %p', (t, expected) => {
    expect(formatRelativeTime(t, NOW)).toBe(expected)
  })
  test('accepts Dates', () => {
    expect(formatRelativeTime(new Date(NOW - 60_000), new Date(NOW))).toBe('1 minute ago')
  })
})

test('numbers', () => {
  expect(formatNumber(12345)).toBe('12,345')
  expect(formatCompact(1234)).toBe('1.2K')
  expect(formatCompact(2_500_000)).toBe('2.5M')
})

test('percentages', () => {
  expect(formatPercent(0.674)).toBe('67%')
  expect(formatPercent(0.674, 1)).toBe('67.4%')
  expect(formatPercent(Number.NaN)).toBe('—')
  expect(formatPercent(ratio(0, 0))).toBe('0%')
  expect(ratio(2, 3)).toBeCloseTo(0.667, 3)
})

test('durations, money, plurals', () => {
  expect(formatDuration(950)).toBe('950ms')
  expect(formatDuration(42_000)).toBe('42s')
  expect(formatDuration(61_000)).toBe('1m 1s')
  expect(formatDuration(3_720_000)).toBe('1h 2m')
  expect(formatDuration(null)).toBe('—')
  expect(formatUsd(12.5)).toBe('$12.50')
  expect(formatUsd(0.001)).toBe('<$0.01')
  expect(pluralize(1, 'finding')).toBe('1 finding')
  expect(pluralize(3, 'finding')).toBe('3 findings')
})

// Server-rendered text must be byte-identical in Bun and every browser, whatever their ICU data,
// locale or time zone ("Sep" in Bun vs "Sept" in Chrome broke hydration).
describe('formatDate', () => {
  const realTz = process.env.TZ
  afterEach(() => {
    if (realTz === undefined) delete process.env.TZ
    else process.env.TZ = realTz
  })

  test('every month has a fixed English short name', () => {
    const expected = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
    for (let m = 0; m < 12; m++) {
      expect(formatDate(Date.UTC(2026, m, 15, 12))).toBe(`15 ${expected[m]} 2026`)
    }
    expect(formatDate(Date.UTC(2026, 8, 4, 9, 5), true)).toBe('4 Sep 2026, 09:05 UTC')
  })

  test('with time: 24-hour, zero-padded, labelled UTC', () => {
    expect(formatDate(new Date('2026-12-04T00:00:00Z'), true)).toBe('4 Dec 2026, 00:00 UTC')
    expect(formatDate(new Date('2026-12-31T23:59:59Z'), true)).toBe('31 Dec 2026, 23:59 UTC')
  })

  test('UTC output does not depend on the process time zone', () => {
    const t = Date.UTC(2026, 11, 31, 23, 30) // 31 Dec 23:30 UTC = 1 Jan in Kiribati, 31 Dec 13:30 in Adak
    const outputs = ['UTC', 'Pacific/Kiritimati', 'America/Adak', 'Asia/Kolkata'].map((tz) => {
      process.env.TZ = tz
      return [formatDate(t), formatDate(t, true)]
    })
    for (const o of outputs) expect(o).toEqual(['31 Dec 2026', '31 Dec 2026, 23:30 UTC'])
  })

  test("'local' follows the runtime's zone (only used after hydration)", () => {
    const t = Date.UTC(2026, 11, 31, 23, 30)
    process.env.TZ = 'Pacific/Kiritimati' // UTC+14
    expect(formatDate(t, true, 'local')).toBe('1 Jan 2027, 13:30')
    process.env.TZ = 'America/Adak' // UTC-10 in winter
    expect(formatDate(t, true, 'local')).toBe('31 Dec 2026, 13:30')
  })

  test('dates and relative times never go through Intl (whose output varies by ICU build)', () => {
    const { DateTimeFormat, RelativeTimeFormat } = Intl
    const boom = () => {
      throw new Error('Intl used for words')
    }
    try {
      Object.assign(Intl, { DateTimeFormat: boom, RelativeTimeFormat: boom })
      expect(formatDate(NOW, true)).toBe('4 Dec 2026, 12:00 UTC')
      expect(formatRelativeTime(NOW - 3 * 3600_000, NOW)).toBe('3 hours ago')
    } finally {
      Object.assign(Intl, { DateTimeFormat, RelativeTimeFormat })
    }
  })
})

test('numbers use explicit en-US output (no default locale)', () => {
  expect(formatNumber(1_234_567.891, 2)).toBe('1,234,567.89')
  expect(formatNumber(-1234)).toBe('-1,234')
  expect(formatCompact(999)).toBe('999')
  expect(formatCompact(12_345_678)).toBe('12.3M')
  expect(formatUsd(1234.5)).toBe('$1,234.50')
  expect(formatPercent(1)).toBe('100%')
})
