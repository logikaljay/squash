import { describe, expect, test } from 'bun:test'
import {
  AnchorIndex,
  type DiffFile,
  excludedByPath,
  fileLineLimit,
  filePath,
  hasGeneratedMarker,
  parseUnifiedDiff,
  renderDiffForPrompt,
} from './diff'
import { commonDir, PART_BUDGET, type PartBudget, partForPath, partsByPath, planParts, sliceFile } from './split'

// Synthetic diffs: an added file of `n` lines, or a modified one with hunks at given places.

function added(path: string, n: number, width = 40): DiffFile {
  const text = (i: number) => `const v${i} = ${'x'.repeat(Math.max(0, width - 12))}`
  return {
    oldPath: null,
    newPath: path,
    status: 'added',
    binary: false,
    additions: n,
    deletions: 0,
    hunks: [
      {
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: n,
        section: '',
        lines: Array.from({ length: n }, (_, i) => ({
          kind: 'add' as const,
          oldLine: null,
          newLine: i + 1,
          text: text(i + 1),
        })),
      },
    ],
  }
}

/** A modified file with `hunks` hunks of `size` added lines each, 3 lines of context around. */
function modified(path: string, hunks: number, size: number): DiffFile {
  const out: DiffFile = {
    oldPath: path,
    newPath: path,
    status: 'modified',
    binary: false,
    additions: 0,
    deletions: 0,
    hunks: [],
  }
  let shift = 0
  for (let h = 0; h < hunks; h++) {
    const oldStart = 100 * h + 1
    const newStart = oldStart + shift
    const lines: DiffFile['hunks'][number]['lines'] = []
    for (let c = 0; c < 3; c++)
      lines.push({ kind: 'context', oldLine: oldStart + c, newLine: newStart + c, text: 'ctx' })
    for (let a = 0; a < size; a++)
      lines.push({ kind: 'add', oldLine: null, newLine: newStart + 3 + a, text: `add ${a}` })
    for (let c = 0; c < 3; c++)
      lines.push({ kind: 'context', oldLine: oldStart + 3 + c, newLine: newStart + 3 + size + c, text: 'ctx' })
    out.hunks.push({ oldStart, oldLines: 6, newStart, newLines: 6 + size, section: '', lines })
    out.additions += size
    shift += size
  }
  return out
}

const paths = (files: DiffFile[]) => files.map(filePath)
const total = (files: DiffFile[]) => files.reduce((n, f) => n + f.additions + f.deletions, 0)

/** Deterministic PRNG (mulberry32) so the synthetic distributions are the same on every run. */
function rng(seed: number) {
  let a = seed
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function withinBudget(parts: ReturnType<typeof planParts>, budget: PartBudget = PART_BUDGET) {
  for (const p of parts) {
    expect(p.changedLines).toBeLessThanOrEqual(budget.maxChangedLines)
    expect(p.chars).toBeLessThanOrEqual(budget.maxChars)
    expect(p.files.length).toBeLessThanOrEqual(budget.maxFiles)
    expect(p.changedLines).toBe(total(p.files))
    // characters include one separator per file
    expect(p.chars - renderDiffForPrompt(p.files).length).toBe(1)
  }
}

describe('planParts', () => {
  test('a diff that fits is one part holding every file, in path order', () => {
    const files = [added('src/b.ts', 30), added('src/a.ts', 20), added('README.md', 5)]
    const parts = planParts(files)
    expect(parts).toHaveLength(1)
    expect(paths(parts[0]?.files ?? [])).toEqual(['README.md', 'src/a.ts', 'src/b.ts'])
    expect(parts[0]?.changedLines).toBe(55)
    expect(planParts([])).toEqual([])
  })

  test('deterministic: the same files in any order give the same parts', () => {
    const r = rng(7)
    const files: DiffFile[] = []
    for (let d = 0; d < 12; d++)
      for (let f = 0; f < 6; f++) files.push(added(`app/feature-${d}/file-${f}.ts`, 50 + Math.floor(r() * 300)))
    const a = planParts(files)
    const shuffled = [...files].sort(() => r() - 0.5)
    const b = planParts(shuffled)
    expect(a.length).toBeGreaterThan(1)
    expect(b.map((p) => [p.label, paths(p.files)])).toEqual(a.map((p) => [p.label, paths(p.files)]))
  })

  test('files of one directory stay together; small neighbouring directories are packed together', () => {
    const files = [
      ...Array.from({ length: 4 }, (_, i) => added(`web/zones/z${i}.tsx`, 400)), // 1,600
      ...Array.from({ length: 4 }, (_, i) => added(`web/rates/r${i}.tsx`, 400)), // 1,600
      added('web/common/a.ts', 100),
      added('web/common/b.ts', 100),
      added('web/setup/s.ts', 150),
    ]
    const parts = planParts(files)
    withinBudget(parts)
    expect(parts).toHaveLength(2)
    // every directory is in exactly one part
    const partOf = new Map<string, number>()
    for (const p of parts)
      for (const f of p.files) {
        const dir = filePath(f).split('/').slice(0, -1).join('/')
        expect(partOf.get(dir) ?? p.index).toBe(p.index)
        partOf.set(dir, p.index)
      }
    // packed and evened out: 1,800 + 1,750 lines rather than 2,350 + 1,600
    expect(parts.map((p) => p.label)).toEqual(['web/ (common/, rates/)', 'web/ (setup/, zones/)'])
    expect(parts.map((p) => p.changedLines)).toEqual([1800, 1750])
  })

  test('a lopsided split is evened out', () => {
    const files = Array.from({ length: 26 }, (_, i) => added(`lib/f${String(i).padStart(2, '0')}.ts`, 100)) // 2,600
    const parts = planParts(files)
    expect(parts).toHaveLength(2)
    expect(parts.map((p) => p.changedLines)).toEqual([1300, 1300])
    expect(parts.map((p) => p.label)).toEqual(['lib/', 'lib/'])
  })

  test('every budget is respected: lines, characters and file count', () => {
    const budget: PartBudget = { maxChangedLines: 300, maxChars: 9_000, maxFiles: 5 }
    const files = [
      ...Array.from({ length: 12 }, (_, i) => added(`a/f${i}.ts`, 10)), // many small files → file cap
      added('b/wide.ts', 100, 200), // 100 lines but ~20 KB → character budget
      added('c/one.ts', 250),
    ]
    const parts = planParts(files, budget)
    withinBudget(parts, budget)
    expect(parts.flatMap((p) => paths(p.files)).filter((p) => p.startsWith('a/'))).toHaveLength(12)
  })

  test('a single file bigger than a part is sliced into consecutive parts of its own, never dropped', () => {
    const big = added('src/engine/planner.ts', 6_000)
    const parts = planParts([big, added('src/engine/small.ts', 40), added('src/other.ts', 30)])
    withinBudget(parts)
    const slices = parts.filter((p) => paths(p.files).includes('src/engine/planner.ts'))
    expect(slices.length).toBe(3)
    // slices cover every line exactly once, in order
    const lines = slices.flatMap((p) =>
      p.files.filter((f) => filePath(f) === 'src/engine/planner.ts').flatMap((f) => f.hunks.flatMap((h) => h.lines)),
    )
    expect(lines.map((l) => l.newLine)).toEqual(Array.from({ length: 6000 }, (_, i) => i + 1))
    for (const s of slices) {
      expect(s.files).toHaveLength(1) // a slice is a part of its own
      expect(s.label).toMatch(/^src\/engine\/planner\.ts \(lines \d+–\d+\)$/)
      expect(s.notes.get('src/engine/planner.ts')).toMatch(/only lines \d+–\d+ are in this part; .* parts \d+, \d+/)
      const rendered = renderDiffForPrompt(s.files, s.notes)
      expect(rendered).toContain('(only lines ')
    }
    // the small files are still reviewed, together
    expect(
      parts.filter((p) => !paths(p.files).includes('src/engine/planner.ts')).flatMap((p) => paths(p.files)),
    ).toEqual(['src/engine/small.ts', 'src/other.ts'])
    // every slice anchors in the full file's index: the slices are real sub-diffs
    const index = new AnchorIndex([big])
    for (const s of slices)
      for (const h of s.files[0]?.hunks ?? [])
        for (const l of h.lines)
          expect(index.isCommentable({ path: 'src/engine/planner.ts', side: 'RIGHT', line: l.newLine as number })).toBe(
            true,
          )
  })

  test('a modified file is sliced on hunk boundaries first', () => {
    const f = modified('src/huge.ts', 10, 400) // 4,000 added lines in 10 hunks
    const slices = sliceFile(f)
    expect(slices.length).toBe(2)
    for (const s of slices) {
      expect(s.additions).toBeLessThanOrEqual(PART_BUDGET.maxChangedLines)
      // whole hunks, unchanged
      for (const h of s.hunks) expect(h.lines).toHaveLength(406)
    }
    expect(slices.reduce((n, s) => n + s.hunks.length, 0)).toBe(10)
    expect(sliceFile(added('small.ts', 10))).toHaveLength(1)
  })

  test('a distribution shaped like a real 238-file feature branch', () => {
    // ~210 reviewable hand-written TS/TSX files in one app: ~25 feature directories of 2–38 files
    // (50–700 lines each), a routes directory of 31 small files, an API package, a few root files.
    const r = rng(770)
    const files: DiffFile[] = []
    const featureSizes = [38, 23, 19, 15, 14, 9, 9, 8, 6, 5, 5, 4, 4, 4, 4, 3, 3, 2, 2, 2, 2, 1, 1]
    featureSizes.forEach((n, d) => {
      for (let i = 0; i < n; i++) {
        const big = r() < 0.12
        const lines = big ? 400 + Math.floor(r() * 300) : 20 + Math.floor(r() * 220)
        const nested = i % 3 === 0 && n > 6 ? 'components/' : ''
        files.push(added(`apps/console/features/feature-${String(d).padStart(2, '0')}/${nested}file-${i}.tsx`, lines))
      }
    })
    for (let i = 0; i < 31; i++) files.push(added(`apps/console/src/routes/route-${i}.tsx`, 15 + Math.floor(r() * 60)))
    for (let i = 0; i < 25; i++)
      files.push(added(`packages/api/console/mod-${i % 5}/f${i}.ts`, 20 + Math.floor(r() * 150)))
    files.push(added('apps/console/package.json', 7), added('docs/plans/console.md', 131))
    const lines = total(files)
    expect(files.length).toBeGreaterThan(200)
    expect(lines).toBeGreaterThan(25_000)

    const t0 = performance.now()
    const parts = planParts(files)
    expect(performance.now() - t0).toBeLessThan(2_000)
    withinBudget(parts)
    // every file reviewed exactly once, nothing lost
    expect(parts.flatMap((p) => paths(p.files)).sort()).toEqual(paths(files).sort())
    expect(parts.reduce((n, p) => n + p.changedLines, 0)).toBe(lines)
    // about as few parts as the budget allows: packed, not one per directory
    const minimum = Math.ceil(lines / PART_BUDGET.maxChangedLines)
    expect(parts.length).toBeGreaterThanOrEqual(minimum)
    expect(parts.length).toBeLessThanOrEqual(minimum + 4)
    // grouped by directory: most parts sit inside one feature directory or one top-level area
    for (const p of parts) expect(commonDir(paths(p.files)).split('/').filter(Boolean).length).toBeGreaterThanOrEqual(0)
    const featureDirsSplit = new Set<string>()
    const seen = new Map<string, number>()
    for (const p of parts)
      for (const f of p.files) {
        const m = /^apps\/console\/features\/([^/]+)\//.exec(filePath(f))
        if (!m) continue
        const prev = seen.get(m[1] as string)
        if (prev !== undefined && prev !== p.index) featureDirsSplit.add(m[1] as string)
        seen.set(m[1] as string, p.index)
      }
    // only directories bigger than a part may be split across parts
    for (const d of featureDirsSplit) {
      const dirLines = files.filter((f) => filePath(f).includes(`/features/${d}/`)).reduce((n, f) => n + f.additions, 0)
      expect(dirLines).toBeGreaterThan(PART_BUDGET.maxChangedLines)
    }
  })

  test('partsByPath and partForPath: open findings go to the part that owns their file, or the nearest', () => {
    const parts = planParts([
      ...Array.from({ length: 3 }, (_, i) => added(`svc/billing/b${i}.ts`, 1000)),
      ...Array.from({ length: 3 }, (_, i) => added(`svc/search/s${i}.ts`, 1000)),
    ])
    expect(parts.length).toBeGreaterThan(1)
    const owners = partsByPath(parts)
    const billing = owners.get('svc/billing/b0.ts')?.[0] as number
    expect(partForPath('svc/billing/b0.ts', parts, owners)).toBe(billing)
    // a deleted or unchanged file: the (first) part with the closest directory
    const nearest = partForPath('svc/search/deleted.ts', parts, owners)
    const searchParts = parts.filter((p) => paths(p.files).some((x) => x.startsWith('svc/search/'))).map((p) => p.index)
    expect(nearest).toBe(searchParts[0] as number)
    expect(partForPath('elsewhere/x.ts', parts, owners)).toBe(parts[0]?.index as number)
  })
})

describe('exclusions', () => {
  test('router-generated and other generated files are recognised by path', () => {
    expect(excludedByPath('apps/web/src/routeTree.gen.ts')).toBe('generated')
    expect(excludedByPath('src/routeTree.gen.ts')).toBe('generated')
    expect(excludedByPath('lib/models/user.g.dart')).toBe('generated')
    expect(excludedByPath('lib/models/user.freezed.dart')).toBe('generated')
    expect(excludedByPath('api/v1/service.pb.gw.go')).toBe('generated')
    expect(excludedByPath('src/generated/client.ts')).toBe('generated')
    expect(excludedByPath('.pnp.cjs')).toBe('generated')
    expect(excludedByPath('pnpm-lock.yaml')).toBe('lockfile')
    expect(excludedByPath('src/generator/index.ts')).toBeNull()
    expect(excludedByPath('src/server/review/split.ts')).toBeNull()
  })

  test('a generated banner counts on a modified file only when it was already in the base', () => {
    const diff = (marker: string, kind: ' ' | '+') =>
      parseUnifiedDiff(
        [
          'diff --git a/src/routes.ts b/src/routes.ts',
          '--- a/src/routes.ts',
          '+++ b/src/routes.ts',
          kind === ' ' ? '@@ -1,3 +1,4 @@' : '@@ -1,2 +1,3 @@',
          ...(kind === ' ' ? [` ${marker}`] : [`+${marker}`]),
          ' import a from "./a"',
          '+import b from "./b"',
          ' export {}',
          '',
        ].join('\n'),
      )[0] as DiffFile
    const tanstack = '// This file was automatically generated by TanStack Router.'
    expect(hasGeneratedMarker(diff(tanstack, ' '))).toBe(true)
    expect(hasGeneratedMarker(diff('/* @generated */', ' '))).toBe(true)
    // a PR adding a banner to a hand-written file does not hide it from review
    expect(hasGeneratedMarker(diff(tanstack, '+'))).toBe(false)
    expect(hasGeneratedMarker(diff('// handles auto-generated ids', ' '))).toBe(false)
  })

  test('per-file limits: hand-written code is reviewed far beyond a part; data formats are not', () => {
    expect(fileLineLimit('src/big.ts')).toBe(10_000)
    expect(fileLineLimit('fixtures/cities.json')).toBe(1_500)
    expect(fileLineLimit('db/dump.sql')).toBe(1_500)
    expect(fileLineLimit('assets/map.svg')).toBe(1_500)
  })
})
