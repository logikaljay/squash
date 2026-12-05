import path from 'node:path'
import { globProblem, normalizeGlob } from '@/lib/globs'

// Rule path globs (architecture §9): matching with Bun.Glob. Semantics, validation
// (`validateGlobs`, `globProblem`) and the editor's hints are pure and shared with the client:
// `src/lib/globs.ts`.

type Matcher = (p: string) => boolean

function compile(glob: string): Matcher {
  let g = normalizeGlob(glob)
  if (g.endsWith('/')) g = `${g}**`
  const compiled = new Bun.Glob(g)
  if (g.includes('/')) return (p) => compiled.match(p)
  return (p) => compiled.match(p) || compiled.match(path.posix.basename(p))
}

/** Compile globs once and test many paths. An empty list matches everything. Invalid globs never match. */
export function globMatcher(globs: readonly string[]): Matcher {
  if (globs.length === 0) return () => true
  const matchers = globs.filter((g) => globProblem(normalizeGlob(g)) === null).map(compile)
  return (p) => matchers.some((m) => m(p))
}

/** True when the rule applies: no globs, or some changed path matches some glob. */
export function globsMatchAny(globs: readonly string[], changedPaths: readonly string[]): boolean {
  if (globs.length === 0) return true
  const match = globMatcher(globs)
  return changedPaths.some((p) => match(p))
}
