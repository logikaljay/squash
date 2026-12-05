// Rules (architecture §9) — owner: rules. The review pipeline calls these three functions.
import { type AppliedRule, loadRulesDetailed, omissionNotice } from './load'

export type { AppliedRule, LoadedRules, OmittedRule } from './load'
export { loadRulesDetailed, MAX_RULE_CHARS, MAX_TOTAL_RULE_CHARS } from './load'

/**
 * The rules for one review, in apply order (general → specific): active DB rules team → org → repo
 * whose `pathGlobs` match a changed path, then rule files (`.squash/rules.md`, `.cursor/BUGBOT.md`)
 * from the root down to each changed file's directory. Files are read from `baseDir` when given
 * (fork PRs), else from `workspaceDir`. Size caps: 30,000 chars per rule, 100,000 in total; when
 * rules had to be omitted, a final entry with `origin: 'squash'` lists them.
 */
export async function loadRulesForReview(args: {
  repoId: string
  changedPaths: string[]
  workspaceDir: string
  baseDir?: string
}): Promise<AppliedRule[]> {
  const loaded = await loadRulesDetailed(args)
  return loaded.omitted.length ? [...loaded.rules, omissionNotice(loaded.omitted)] : loaded.rules
}

/** Enqueue `pr.learn` for a closed PR. No-op unless the repo's `learnRules` is on and a model is set. */
export { enqueueLearning } from './learn'
/** `@squash remember <fact>`: creates an active repo rule immediately (see remember.ts for dedupe). */
export { rememberRule } from './remember'
