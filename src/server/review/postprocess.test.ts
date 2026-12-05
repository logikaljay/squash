import { describe, expect, test } from 'bun:test'
import type { Finding } from '../db/schema'
import { AnchorIndex, parseUnifiedDiff } from './diff'
import {
  findingCap,
  fingerprint,
  POSTPROCESS,
  processReviewOutput,
  titleSimilarity,
  validateSuggestion,
} from './postprocess'
import type { PromptRule } from './prompt'
import type { ReviewFindingOutput, ReviewOutput } from './schema'

const DIFF = [
  'diff --git a/src/app.ts b/src/app.ts',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -10,6 +10,7 @@ function handler() {',
  '   const user = getUser()',
  '-  if (!user) return',
  '+  const name = user.name',
  '+  log(name)',
  '   const a = 1',
  '   const b = 2',
  '   return a + b',
  '   // end',
  '',
].join('\n')
// RIGHT lines: 10 ctx, 11 add, 12 add, 13..16 ctx; LEFT: 10 ctx, 11 del, 12..15 ctx
const index = new AnchorIndex(parseUnifiedDiff(DIFF))

const finding = (over: Partial<ReviewFindingOutput> = {}): ReviewFindingOutput => ({
  path: 'src/app.ts',
  line: 11,
  side: 'RIGHT',
  severity: 'high',
  category: 'null-dereference',
  title: '`user` can be null here',
  body: '`getUser()` returns null for anonymous requests.',
  confidence: 0.9,
  ...over,
})

const output = (findings: ReviewFindingOutput[], resolved: ReviewOutput['resolved'] = []): ReviewOutput => ({
  summary: 's',
  risk: { score: 3, rationale: 'r' },
  findings,
  resolved,
})

function existingFinding(over: Partial<Finding>): Finding {
  return {
    id: 'fnd_old',
    teamId: 't',
    repoId: 'r',
    pullRequestId: 'p',
    reviewId: 'rev',
    fingerprint: 'x',
    path: 'src/app.ts',
    startLine: null,
    line: 40,
    side: 'RIGHT',
    severity: 'medium',
    category: 'logic-error',
    title: 'Something else entirely',
    body: 'b',
    suggestion: null,
    ruleId: null,
    status: 'open',
    resolution: null,
    resolvedAt: null,
    resolvedInReviewId: null,
    githubCommentId: null,
    githubThreadId: null,
    reactionsUp: 0,
    reactionsDown: 0,
    createdAt: new Date(),
    ...over,
  }
}

const run = (o: ReviewOutput, existing: Finding[] = [], rules: PromptRule[] = []) =>
  processReviewOutput({
    output: o,
    index,
    rules,
    existing,
    openIds: new Set(existing.filter((f) => f.status === 'open').map((f) => f.id)),
  })

describe('confidence thresholds', () => {
  test('drops findings below the bar; low severity and unanchored need more', () => {
    const r = run(
      output([
        finding({ confidence: 0.59, title: 'a' }),
        finding({ confidence: 0.6, title: 'b', line: 12 }),
        finding({ severity: 'low', confidence: 0.7, title: 'c', line: 13 }),
        finding({ severity: 'low', confidence: 0.8, title: 'd', line: 14 }),
        finding({ path: 'src/other.ts', line: 3, confidence: 0.7, title: 'e' }),
        finding({ path: 'src/other.ts', line: 3, confidence: 0.8, title: 'f' }),
      ]),
    )
    expect(r.findings.map((f) => f.title).sort()).toEqual(['b', 'd', 'f'])
    expect(
      r.dropped
        .filter((d) => d.reason === 'low_confidence')
        .map((d) => d.title)
        .sort(),
    ).toEqual(['a', 'c', 'e'])
  })
})

describe('anchoring', () => {
  test('exact anchors are kept; near misses snap; unanchorable go to the body', () => {
    const r = run(
      output([
        finding({ title: 'exact', line: 11 }),
        finding({ title: 'near', line: 18, category: 'x' }),
        finding({ title: 'outside', path: 'src/elsewhere.ts', line: 5, category: 'y' }),
      ]),
    )
    const t = Object.fromEntries(r.findings.map((f) => [f.title, f]))
    expect(t.exact).toMatchObject({ anchored: true, line: 11, path: 'src/app.ts' })
    expect(t.near).toMatchObject({ anchored: true, line: 16 })
    expect(t.outside).toMatchObject({ anchored: false, path: 'src/elsewhere.ts', line: 5 })
  })

  test('only DB rules are stored as ruleId; file rules are cited by name', () => {
    const rules: PromptRule[] = [
      { id: 'rule_db', origin: 'team', name: 'Null checks', content: '...', citeId: 'rule_db' },
      { id: null, origin: '.squash/rules.md', name: 'Repo rules', content: '...', citeId: 'file:.squash/rules.md' },
    ]
    const r = run(
      output([
        finding({ title: 'a', ruleId: 'rule_db' }),
        finding({ title: 'b', line: 12, category: 'b', ruleId: 'file:.squash/rules.md' }),
        finding({ title: 'c', line: 13, category: 'c', ruleId: 'made-up' }),
      ]),
      [],
      rules,
    )
    const t = Object.fromEntries(r.findings.map((f) => [f.title, f]))
    expect(t.a).toMatchObject({ ruleId: 'rule_db', ruleName: 'Null checks' })
    expect(t.b).toMatchObject({ ruleId: null, ruleName: 'Repo rules' })
    expect(t.c).toMatchObject({ ruleId: null, ruleName: null })
  })
})

describe('dedupe', () => {
  test('against existing findings: same fingerprint (open or dismissed) or nearby same category', () => {
    const fp = fingerprint('src/app.ts', 'null-dereference', '`user` can be null here')
    expect(run(output([finding()]), [existingFinding({ fingerprint: fp })]).findings).toHaveLength(0)
    expect(
      run(output([finding()]), [existingFinding({ fingerprint: fp, status: 'dismissed', resolution: 'reaction' })])
        .findings,
    ).toHaveLength(0)
    expect(
      run(output([finding()]), [
        existingFinding({ fingerprint: fp, status: 'resolved', resolution: 'thread_resolved' }),
      ]).findings,
    ).toHaveLength(0)
    // a finding that was FIXED may legitimately come back
    expect(
      run(output([finding()]), [existingFinding({ fingerprint: fp, status: 'resolved', resolution: 'fixed' })])
        .findings,
    ).toHaveLength(1)
    // reworded but same place and category
    expect(
      run(output([finding({ title: 'Possible null user' })]), [
        existingFinding({ line: 12, category: 'null-dereference', title: 'whatever' }),
      ]).findings,
    ).toHaveLength(0)
    // similar title anywhere in the file
    expect(
      run(output([finding({ title: '`user` may be null here', category: 'other' })]), [
        existingFinding({ line: 200, title: '`user` can be null here', category: 'x' }),
      ]).findings,
    ).toHaveLength(0)
  })

  test('a finding being resolved right now does not block a new one next to it', () => {
    const r = run(output([finding({ title: 'New different bug' })], [{ findingId: 'fnd_old', reason: 'fixed' }]), [
      existingFinding({ line: 11, category: 'null-dereference' }),
    ])
    expect(r.findings).toHaveLength(1)
    expect(r.resolved).toEqual([{ findingId: 'fnd_old', reason: 'fixed' }])
  })

  test('within one answer: keeps the strongest of duplicates', () => {
    const r = run(output([finding({ confidence: 0.7 }), finding({ confidence: 0.95, severity: 'critical' })]))
    expect(r.findings).toHaveLength(1)
    expect(r.findings[0]?.severity).toBe('critical')
  })

  test('resolved ids must be open findings that were passed in; duplicates collapse', () => {
    const r = run(
      output(
        [],
        [
          { findingId: 'fnd_old', reason: 'a' },
          { findingId: 'fnd_old', reason: 'b' },
          { findingId: 'fnd_invented', reason: 'c' },
          { findingId: 'fnd_closed', reason: 'd' },
        ],
      ),
      [existingFinding({}), existingFinding({ id: 'fnd_closed', status: 'dismissed' })],
    )
    expect(r.resolved).toEqual([{ findingId: 'fnd_old', reason: 'a' }])
  })
})

describe('cap', () => {
  test('keeps the most severe, most confident findings', () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      finding({
        title: `bug number ${i} ${'abcdefghijkl'[i]}`,
        category: `c${i}`,
        severity: i < 2 ? 'critical' : 'medium',
        confidence: 0.6 + i / 100,
        line: 11 + (i % 6),
      }),
    )
    const r = run(output(many))
    expect(r.findings).toHaveLength(POSTPROCESS.maxFindings)
    expect(r.findings[0]?.severity).toBe('critical')
    expect(r.dropped.filter((d) => d.reason === 'over_cap')).toHaveLength(4)
  })

  test('a review in parts gets a larger cap, two per extra part, never more than 20', () => {
    expect(findingCap(1)).toBe(8)
    expect(findingCap(2)).toBe(10)
    expect(findingCap(5)).toBe(16)
    expect(findingCap(7)).toBe(20)
    expect(findingCap(15)).toBe(20)
    expect(findingCap(100)).toBe(POSTPROCESS.maxFindingsLarge)
  })

  test('findings from all parts are deduplicated and capped as one set', () => {
    // two parts reported the same defect, plus distinct ones from each
    const fromPart1 = [finding({ title: 'Token check is skipped for admins', category: 'security' })]
    const fromPart2 = [
      finding({ title: 'Token check is skipped for admins', category: 'security', confidence: 0.95 }),
      ...Array.from({ length: 11 }, (_, i) =>
        finding({ title: `distinct problem ${'abcdefghijk'[i]}`, category: `c${i}`, line: 11 + (i % 6) }),
      ),
    ]
    const r = processReviewOutput({
      output: output([...fromPart1, ...fromPart2]),
      index,
      rules: [],
      existing: [],
      openIds: new Set(),
      maxFindings: findingCap(2),
    })
    expect(r.findings).toHaveLength(10)
    expect(r.findings.filter((f) => f.title === 'Token check is skipped for admins')).toHaveLength(1)
    expect(r.findings.find((f) => f.title === 'Token check is skipped for admins')?.confidence).toBe(0.95)
    expect(r.dropped.filter((d) => d.reason === 'duplicate')).toHaveLength(1)
    expect(r.dropped.filter((d) => d.reason === 'over_cap')).toHaveLength(2)
  })
})

describe('suggestions', () => {
  const anchor = { path: 'src/app.ts', side: 'RIGHT' as const, line: 11, startLine: null }
  test('kept only when they exactly replace the anchored lines', () => {
    expect(validateSuggestion('  const name = user?.name', anchor, true, index)).toBe('  const name = user?.name')
    expect(validateSuggestion('```ts\n  const name = user?.name\n```', anchor, true, index)).toBe(
      '  const name = user?.name',
    )
    // snapped anchor, LEFT side, unchanged text, or no anchor: no suggestion
    expect(validateSuggestion('  const name = user?.name', anchor, false, index)).toBeNull()
    expect(validateSuggestion('x', { ...anchor, side: 'LEFT' }, true, index)).toBeNull()
    expect(validateSuggestion('  const name = user.name', anchor, true, index)).toBeNull()
    // includes the unchanged line above → would duplicate it when applied
    expect(validateSuggestion('  const user = getUser()\n  const name = user?.name', anchor, true, index)).toBeNull()
    // includes the line below
    expect(validateSuggestion('  const name = user?.name\n  log(name)', anchor, true, index)).toBeNull()
    // multi-line range replacement
    expect(
      validateSuggestion(
        '  if (!user) return\n  const name = user.name\n  log(name)',
        { ...anchor, startLine: 11, line: 12 },
        true,
        index,
      ),
    ).not.toBeNull()
    // diff markers are rejected
    expect(validateSuggestion('+  const name = 1\n@@ -1 +1 @@', anchor, true, index)).toBeNull()
  })

  test('processReviewOutput drops suggestions on snapped anchors', () => {
    const r = run(output([finding({ line: 18, suggestion: 'x' })]))
    expect(r.findings[0]).toMatchObject({ anchored: true, suggestion: null })
  })
})

test('title similarity', () => {
  expect(titleSimilarity('`user` can be null here', '`user` may be null here')).toBeGreaterThanOrEqual(0.6)
  expect(titleSimilarity('SQL injection in search', 'Leaked file handle')).toBe(0)
})
