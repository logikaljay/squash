import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { Severity } from '@/lib/enums'
import { type DiffFile, filePath } from './diff'
import type { ReviewOutput } from './schema'

// What the `mock` provider "finds" (dev, demos, tests): deterministic, derived from the diff, and
// shaped like a real answer — a couple of classic leftovers flagged on added lines, earlier findings
// reported resolved once their pattern is gone from the file. Never anything real.

interface MockPattern {
  key: string
  re: RegExp
  severity: Severity
  category: string
  title: string
  body: string
  /** Replacement for the flagged line, or undefined for none. */
  fix?: (line: string) => string | undefined
}

const PATTERNS: MockPattern[] = [
  {
    key: 'debugger',
    re: /\bdebugger\b/,
    severity: 'medium',
    category: 'debug-leftover',
    title: 'Leftover `debugger` statement',
    body: 'This pauses execution for anyone running with devtools open, including in production builds that are not minified with `drop_debugger`. It looks like a debugging leftover.',
    fix: (line) => (line.trim().replace(/;$/, '') === 'debugger' ? '' : undefined),
  },
  {
    key: 'eval',
    re: /\beval\s*\(/,
    severity: 'high',
    category: 'security',
    title: '`eval` on a dynamic value',
    body: '`eval` executes whatever string reaches it. If any part of that string can come from user input, this is remote code execution. Parse the value instead (e.g. `JSON.parse`) or use a lookup table.',
  },
  {
    key: 'secret',
    re: /(password|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*['"][^'"\s]{8,}['"]/i,
    severity: 'high',
    category: 'hardcoded-secret',
    title: 'Hard-coded credential',
    body: 'A credential is committed in source. Anyone with read access to the repository (and its history, forever) can use it. Load it from the environment or a secret store, and rotate this one.',
  },
  {
    key: 'console',
    re: /\bconsole\.log\s*\(/,
    severity: 'low',
    category: 'debug-leftover',
    title: 'Stray `console.log`',
    body: 'This logs on every call and looks like a debugging leftover; it can also leak request data into logs.',
    fix: (line) => (/^\s*console\.log\(.*\);?\s*$/.test(line) ? '' : undefined),
  },
]

const MAX_MOCK_FINDINGS = 5

function patternForTitle(title: string): MockPattern | undefined {
  return PATTERNS.find((p) => p.title === title)
}

function riskFor(files: DiffFile[]): { score: number; rationale: string } {
  const changed = files.reduce((n, f) => n + f.additions + f.deletions, 0)
  const sensitive = files.map(filePath).filter((p) => /auth|secur|crypt|migrat|payment|billing|session|token/i.test(p))
  let score = 1 + Math.min(6, Math.floor(Math.log2(changed + 1) / 1.5))
  if (sensitive.length) score += 2
  score = Math.max(1, Math.min(10, score))
  const why = sensitive.length
    ? `Touches sensitive code (${sensitive.slice(0, 2).join(', ')}) across ${changed} changed lines.`
    : `${changed} changed lines in ${files.length} file${files.length === 1 ? '' : 's'}, nothing security-sensitive.`
  return { score, rationale: `Mock estimate. ${why}` }
}

export function mockReviewOutput(args: {
  files: DiffFile[]
  openFindings: Array<{ id: string; path: string; title: string }>
  workspaceDir: string | null
}): ReviewOutput {
  const findings: ReviewOutput['findings'] = []
  for (const f of args.files) {
    if (!f.newPath) continue
    for (const h of f.hunks) {
      for (const l of h.lines) {
        if (l.kind !== 'add' || l.newLine === null || findings.length >= MAX_MOCK_FINDINGS) continue
        const text = l.text.replace(/\r$/, '')
        const p = PATTERNS.find((x) => x.re.test(text))
        if (!p) continue
        const suggestion = p.fix?.(text)
        findings.push({
          path: f.newPath,
          line: l.newLine,
          side: 'RIGHT',
          severity: p.severity,
          category: p.category,
          title: p.title,
          body: p.body,
          ...(suggestion !== undefined ? { suggestion } : {}),
          confidence: p.severity === 'low' ? 0.8 : 0.9,
        })
      }
    }
  }

  const resolved: ReviewOutput['resolved'] = []
  if (args.workspaceDir) {
    for (const o of args.openFindings) {
      const pattern = patternForTitle(o.title)
      const file = path.join(args.workspaceDir, o.path)
      if (!file.startsWith(args.workspaceDir + path.sep)) continue
      if (!existsSync(file)) {
        resolved.push({ findingId: o.id, reason: 'The file was removed.' })
        continue
      }
      if (pattern && !pattern.re.test(readFileSync(file, 'utf8')))
        resolved.push({ findingId: o.id, reason: `The ${pattern.key} code is gone.` })
    }
  }

  const paths = args.files.map(filePath)
  const adds = args.files.reduce((n, f) => n + f.additions, 0)
  const dels = args.files.reduce((n, f) => n + f.deletions, 0)
  const summary = paths.length
    ? `Changes ${paths.length} file${paths.length === 1 ? '' : 's'} (+${adds} −${dels}), mainly ${paths
        .slice(0, 3)
        .map((p) => `\`${p}\``)
        .join(', ')}. (Reviewed by the mock provider: findings are pattern matches, not real analysis.)`
    : 'No reviewable changes. (Mock provider.)'

  return { summary, risk: riskFor(args.files), findings, resolved }
}

/** What the `mock` provider answers for the first look (review/first-look.ts): the same estimate, sooner. */
export function mockFirstLook(args: { files: DiffFile[] }): {
  summary: string
  risk: { score: number; rationale: string }
} {
  const paths = args.files.map(filePath)
  const adds = args.files.reduce((n, f) => n + f.additions, 0)
  const dels = args.files.reduce((n, f) => n + f.deletions, 0)
  return {
    summary: `Changes ${paths.length} file${paths.length === 1 ? '' : 's'} (+${adds} −${dels}), mainly ${paths
      .slice(0, 3)
      .map((p) => `\`${p}\``)
      .join(', ')}. (First look by the mock provider: an estimate from file names and sizes.)`,
    risk: riskFor(args.files),
  }
}

/** What the `mock` provider answers when a large review's parts are combined. */
export function mockCombinedSummary(args: {
  parts: Array<{ label: string; files: DiffFile[]; result: { risk: { score: number; rationale: string } } | null }>
}): { summary: string; risk: { score: number; rationale: string } } {
  const files = args.parts.flatMap((p) => p.files)
  const paths = [...new Set(files.map(filePath))]
  const adds = files.reduce((n, f) => n + f.additions, 0)
  const dels = files.reduce((n, f) => n + f.deletions, 0)
  const reviewed = args.parts.filter((p) => p.result)
  const riskiest = reviewed.reduce<(typeof reviewed)[number] | null>(
    (best, p) => (!best || (p.result?.risk.score ?? 0) > (best.result?.risk.score ?? 0) ? p : best),
    null,
  )
  return {
    summary: `Changes ${paths.length} file${paths.length === 1 ? '' : 's'} (+${adds} −${dels}) across ${args.parts
      .slice(0, 3)
      .map((p) => `\`${p.label}\``)
      .join(
        ', ',
      )}${args.parts.length > 3 ? ' and more' : ''}. (Reviewed by the mock provider: findings are pattern matches, not real analysis.)`,
    risk: riskiest?.result
      ? {
          score: riskiest.result.risk.score,
          rationale: `Riskiest part: ${riskiest.label}. ${riskiest.result.risk.rationale}`,
        }
      : { score: 1, rationale: 'Mock estimate. Nothing was reviewed.' },
  }
}
