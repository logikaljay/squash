import { createHash } from 'node:crypto'
import { type FindingSide, SEVERITY_RANK, type Severity } from '@/lib/enums'
import { newId } from '../db/ids'
import type { Finding } from '../db/schema'
import type { AnchorIndex } from './diff'
import type { PromptRule } from './prompt'
import type { ReviewFindingOutput, ReviewOutput } from './schema'

// Post-processing of the agent's answer (architecture §9.5): confidence filter, dedupe against what
// squash already said on this PR, anchor snapping/validation against the PR diff, suggestion
// validation, and a cap. Everything here is deterministic and model-independent.

export const POSTPROCESS = {
  minConfidence: 0.6,
  /** Low-severity and unanchorable findings need more conviction to be worth a comment. */
  minConfidenceLow: 0.75,
  minConfidenceUnanchored: 0.75,
  /** Per review done in one pass. */
  maxFindings: 8,
  /** Per review done in parts, however many (see `findingCap`). */
  maxFindingsLarge: 20,
  /** Open findings within this many lines (same path/side/category) are considered the same. */
  nearbyLines: 3,
  maxSuggestionLines: 60,
}

/**
 * How many findings one review may post. squash's character is a few comments that each matter:
 * 8 for a review done in one pass. A PR reviewed in N parts covers N times the code, so it gets
 * two more per extra part, up to 20 — still one screen of comments (GitHub shows a review's
 * comments in one long page; past a couple of dozen nobody reads them), with the most severe kept.
 */
export function findingCap(parts: number): number {
  if (parts <= 1) return POSTPROCESS.maxFindings
  return Math.min(POSTPROCESS.maxFindingsLarge, POSTPROCESS.maxFindings + 2 * (parts - 1))
}

export interface ProcessedFinding {
  id: string
  fingerprint: string
  path: string
  side: FindingSide
  line: number
  startLine: number | null
  /** True when (path, side, line, startLine) is inside the PR diff and goes inline. */
  anchored: boolean
  severity: Severity
  category: string
  title: string
  body: string
  /** Only set when it is an exact replacement of the anchored lines. */
  suggestion: string | null
  /** DB rule id (FK-safe) when the cited rule is a DB rule. */
  ruleId: string | null
  /** The cited rule's display name (DB or file rule). */
  ruleName: string | null
  confidence: number
}

export type DropReason = 'low_confidence' | 'duplicate' | 'over_cap'

export interface ProcessResult {
  findings: ProcessedFinding[]
  resolved: Array<{ findingId: string; reason: string }>
  dropped: Array<{ title: string; reason: DropReason }>
}

export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/`[^`]*`/g, (m) => m.replace(/[^a-z0-9_]/g, ''))
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

export function normalizeCategory(category: string): string {
  return (
    category
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'bug'
  )
}

/** Stable hash of (path, category, normalised title) — see `findings.fingerprint`. */
export function fingerprint(path: string, category: string, title: string): string {
  return createHash('sha256')
    .update(`${path}\n${normalizeCategory(category)}\n${normalizeTitle(title)}`)
    .digest('hex')
    .slice(0, 24)
}

function words(s: string): Set<string> {
  return new Set(
    normalizeTitle(s)
      .split(' ')
      .filter((w) => w.length > 2),
  )
}

/** Jaccard similarity of title words. */
export function titleSimilarity(a: string, b: string): number {
  const A = words(a)
  const B = words(b)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const w of A) if (B.has(w)) inter++
  return inter / (A.size + B.size - inter)
}

function stripFences(s: string): string {
  const m = s.match(/^\s*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n?\1\s*$/)
  return m ? (m[2] as string) : s
}

const stripCr = (s: string) => (s.endsWith('\r') ? s.slice(0, -1) : s)

/**
 * A suggestion is kept only if applying it replaces exactly the anchored lines: RIGHT side, an exact
 * (unsnapped) anchor, actually different from the current text, and not visibly duplicating the
 * line just outside the range (the classic "model included context" mistake).
 */
export function validateSuggestion(
  raw: string | undefined,
  anchor: { path: string; side: FindingSide; line: number; startLine: number | null },
  exact: boolean,
  index: AnchorIndex,
): string | null {
  if (raw === undefined || raw === null || !exact || anchor.side !== 'RIGHT') return null
  const suggestion = stripFences(raw).replace(/\r\n?/g, '\n').replace(/\n$/, '')
  const lines = suggestion.split('\n')
  if (lines.length > POSTPROCESS.maxSuggestionLines) return null
  if (lines.some((l) => /^(@@|\+\+\+ |--- )/.test(l))) return null
  const current = index.rangeText(anchor)?.map(stripCr)
  if (!current) return null
  if (current.join('\n') === suggestion) return null
  const start = anchor.startLine ?? anchor.line
  const before = index.lineText(anchor.path, 'RIGHT', start - 1)
  const after = index.lineText(anchor.path, 'RIGHT', anchor.line + 1)
  const first = lines[0] ?? ''
  const last = lines[lines.length - 1] ?? ''
  if (before !== null && first.trim() && stripCr(before) === first && current[0] !== first) return null
  if (after !== null && last.trim() && stripCr(after) === last && current[current.length - 1] !== last) return null
  return suggestion
}

function cleanPath(p: string): string {
  return (
    p
      .trim()
      .replace(/\\/g, '/')
      .replace(/^(\.\/)+/, '')
      .replace(/^\/+/, '')
      .slice(0, 1000) || 'unknown'
  )
}

export function processReviewOutput(args: {
  output: ReviewOutput
  index: AnchorIndex
  rules: PromptRule[]
  /** Every finding squash has stored for this PR (any status). */
  existing: Finding[]
  /** Ids of findings that were passed to the model as open. */
  openIds: Set<string>
  /** Defaults to `POSTPROCESS.maxFindings` (one pass); `findingCap(parts)` for a review in parts. */
  maxFindings?: number
}): ProcessResult {
  const { output, index, existing } = args
  const dropped: ProcessResult['dropped'] = []
  const rulesByCite = new Map(args.rules.map((r) => [r.citeId, r]))
  // Fingerprints the PR already has. A finding fixed in a later commit may legitimately come back;
  // anything else (open, dismissed by 👎, resolved by a human) must not be re-reported.
  const knownFingerprints = new Set(
    existing.filter((f) => !(f.status === 'resolved' && f.resolution === 'fixed')).map((f) => f.fingerprint),
  )
  const seenResolved = new Set<string>()
  const resolved = output.resolved.filter((r) => {
    if (!args.openIds.has(r.findingId) || seenResolved.has(r.findingId)) return false
    seenResolved.add(r.findingId)
    return true
  })
  // Findings being resolved now don't block a new, different defect reported near them.
  const open = existing.filter((f) => f.status === 'open' && !seenResolved.has(f.id))

  const candidates: ProcessedFinding[] = []
  for (const f of output.findings as ReviewFindingOutput[]) {
    const snapped = index.snap({ path: f.path, side: f.side, line: f.line, startLine: f.startLine ?? null })
    const anchored = !!snapped
    const anchor = snapped?.anchor ?? {
      path: index.resolvePath(f.path) ?? cleanPath(f.path),
      side: f.side,
      line: f.line,
      startLine: f.startLine && f.startLine < f.line ? f.startLine : null,
    }
    const min = !anchored
      ? POSTPROCESS.minConfidenceUnanchored
      : f.severity === 'low'
        ? POSTPROCESS.minConfidenceLow
        : POSTPROCESS.minConfidence
    if (!(f.confidence >= min)) {
      dropped.push({ title: f.title, reason: 'low_confidence' })
      continue
    }
    const category = normalizeCategory(f.category)
    const title = f.title.trim().replace(/\s+/g, ' ')
    const fp = fingerprint(anchor.path, category, title)
    const nearDup = open.some(
      (o) =>
        o.path === anchor.path &&
        ((o.side === anchor.side &&
          Math.abs(o.line - anchor.line) <= POSTPROCESS.nearbyLines &&
          normalizeCategory(o.category) === category) ||
          titleSimilarity(o.title, title) >= 0.6),
    )
    if (knownFingerprints.has(fp) || nearDup) {
      dropped.push({ title, reason: 'duplicate' })
      continue
    }
    const rule = f.ruleId ? rulesByCite.get(f.ruleId) : undefined
    candidates.push({
      id: newId('fnd'),
      fingerprint: fp,
      path: anchor.path,
      side: anchor.side,
      line: anchor.line,
      startLine: anchor.startLine ?? null,
      anchored,
      severity: f.severity,
      category,
      title,
      body: f.body.trim(),
      suggestion: anchored
        ? validateSuggestion(
            f.suggestion,
            { ...anchor, startLine: anchor.startLine ?? null },
            snapped?.exact ?? false,
            index,
          )
        : null,
      ruleId: rule?.id ?? null,
      ruleName: rule?.name ?? null,
      confidence: f.confidence,
    })
  }

  // Dedupe within this answer: same fingerprint, or same anchor + category. Keep the stronger one.
  candidates.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || b.confidence - a.confidence)
  const kept: ProcessedFinding[] = []
  for (const c of candidates) {
    const dup = kept.some(
      (k) =>
        k.fingerprint === c.fingerprint ||
        (k.path === c.path && k.side === c.side && k.line === c.line && k.category === c.category),
    )
    if (dup) dropped.push({ title: c.title, reason: 'duplicate' })
    else kept.push(c)
  }
  for (const c of kept.splice(args.maxFindings ?? POSTPROCESS.maxFindings))
    dropped.push({ title: c.title, reason: 'over_cap' })

  return { findings: kept, resolved, dropped }
}
