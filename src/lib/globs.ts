// Rule path globs (architecture §9): the pure, client-safe half. Validation and the plain-English
// hints are shared by the server (`server/rules/globs.ts`, which adds Bun.Glob matching) and the
// rule editor's live feedback, so both accept exactly the same globs with the same messages.
//
// Semantics (matched case-sensitively against the repo-relative path with `/` separators):
//   - `src/**/*.ts`, `{api,web}/**`, `*.sql` …
//   - a glob without a `/` also matches the file's basename anywhere (`*.sql` ≈ `**/*.sql`, like .gitignore)
//   - a trailing `/` means "everything below": `migrations/` ≈ `migrations/**`
//   - a leading `./` is dropped
// Not allowed: absolute paths, `..` segments, backslashes, negation (`!…`), control characters,
// unbalanced `[]`/`{}`.

export const MAX_GLOBS_PER_RULE = 20
export const MAX_GLOB_LENGTH = 200

/** Canonical form of a glob as stored (trimmed, leading `./` dropped). */
export function normalizeGlob(glob: string): string {
  let g = glob.trim()
  while (g.startsWith('./')) g = g.slice(2)
  return g
}

function balanced(s: string, open: string, close: string): boolean {
  let depth = 0
  for (const ch of s) {
    if (ch === open) depth++
    else if (ch === close && --depth < 0) return false
  }
  return depth === 0
}

/** What is wrong with one (normalised) glob, as a sentence, or null when it is valid. */
export function globProblem(glob: string): string | null {
  if (!glob) return 'Globs cannot be empty.'
  if (glob.length > MAX_GLOB_LENGTH) return `Keep globs under ${MAX_GLOB_LENGTH} characters.`
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
  if (/[\u0000-\u001f\u007f]/.test(glob)) return 'Remove the control characters.'
  if (glob.includes('\\')) return 'Use forward slashes.'
  if (glob.startsWith('/')) return 'Globs are relative to the repository root: drop the leading “/”.'
  if (glob.startsWith('!')) return 'Negated globs are not supported.'
  if (glob.split('/').some((seg) => seg === '..')) return 'Globs cannot contain “..”.'
  if (!balanced(glob, '[', ']') || !balanced(glob, '{', '}')) return 'Close every bracket.'
  return null
}

const tooMany = `Use at most ${MAX_GLOBS_PER_RULE} globs.`

/** Normalise, dedupe and validate a list of globs: the cleaned list, or the first problem ("../x: …"). */
export function validateGlobs(globs: readonly string[]): { ok: true; globs: string[] } | { ok: false; error: string } {
  const cleaned = [...new Set(globs.map(normalizeGlob))]
  if (cleaned.length > MAX_GLOBS_PER_RULE) return { ok: false, error: tooMany }
  for (const g of cleaned) {
    const problem = globProblem(g)
    if (problem) return { ok: false, error: `${g}: ${problem}` }
  }
  return { ok: true, globs: cleaned }
}

/** Split the editor's text (one glob per line, commas allowed) into normalised, non-empty entries. */
export function splitGlobs(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map(normalizeGlob)
    .filter((g) => g.length > 0)
}

/** Plain-English summary of what a glob matches, e.g. "any .sql file, in any folder". */
export function describeGlob(glob: string): string {
  const g = normalizeGlob(glob)
  if (!g) return ''
  if (g.endsWith('/')) return `everything under ${g}`
  if (g.endsWith('/**')) return `everything under ${g.slice(0, -2)}`
  if (!g.includes('/')) {
    if (g.startsWith('*.') && !/[*?[{]/.test(g.slice(2))) return `any ${g.slice(1)} file, in any folder`
    if (!/[*?[{]/.test(g)) return `any file named ${g}, in any folder`
    return `file names matching ${g}, in any folder`
  }
  const firstWild = g.search(/[*?[{]/)
  if (firstWild === -1) return 'exactly this file'
  const dir = g.slice(0, firstWild).replace(/[^/]*$/, '')
  const rest = g.slice(dir.length)
  const extMatch = /^\*\*\/\*(\.[A-Za-z0-9.]+)$/.exec(rest)
  if (dir && extMatch) return `${extMatch[1]} files under ${dir}`
  if (dir) return `paths under ${dir} matching ${rest}`
  if (extMatch) return `any ${extMatch[1]} file, in any folder`
  return `paths matching ${g} from the repository root`
}

export interface GlobCheck {
  glob: string
  problem: string | null
  hint: string
}

/** The rule editor's live check: each glob with its problem and hint, plus the first error. */
export function checkGlobs(text: string): { checks: GlobCheck[]; error: string | null; globs: string[] } {
  const globs = [...new Set(splitGlobs(text))]
  const checks = globs.map((glob) => ({ glob, problem: globProblem(glob), hint: describeGlob(glob) }))
  const firstProblem = checks.find((c) => c.problem)
  const error =
    globs.length > MAX_GLOBS_PER_RULE ? tooMany : firstProblem ? `${firstProblem.glob}: ${firstProblem.problem}` : null
  return { checks, error, globs }
}
