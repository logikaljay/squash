import { and, asc, eq, or } from 'drizzle-orm'
import { AppError } from '@/lib/errors'
import { MAX_RULE_CHARS, MAX_TOTAL_RULE_CHARS } from '@/lib/rule-limits'
import { getDb } from '../db/client'
import { orgs, repos, rules } from '../db/schema'
import { discoverRuleFiles, type RuleFileSkip } from './files'
import { globsMatchAny } from './globs'
import { firstHeading } from './text'

// Assembling the rules for one review (architecture §9).
//
// ORDER (general → specific; the reviewer prompt should treat later rules as more specific):
//   1. DB rules: team → org → repo; within a scope, oldest first (createdAt, then id).
//   2. Rule files: root → deepest directory (alphabetical within a depth); within a directory
//      `.squash/rules.md` before `.cursor/BUGBOT.md`.
// LIMITS (the same as Bugbot): each rule is capped at 30,000 characters and all rules together at
// 100,000. The budget is spent in the order above, so admin-curated DB rules win over repo files
// and the root file wins over nested ones. A rule over its cap is truncated with a visible marker;
// the first rule that no longer fits the total budget is truncated to what is left, and every
// rule after it is omitted. Omissions are reported in the returned data (`omitted`) and, for
// `loadRulesForReview`, as a final notice entry so the reviewer (and the logs) can see them.

export { MAX_RULE_CHARS, MAX_TOTAL_RULE_CHARS }

/** Below this many remaining characters a rule is omitted rather than truncated to a stub. */
const MIN_USEFUL_REMAINDER = 200

export interface AppliedRule {
  /** DB rule id, or null for rule files from the repo (and for the omission notice). */
  id: string | null
  /** Human-readable origin: `Team rule`, `Org rule (acme)`, `Repo rule`, or a file path like `services/api/.cursor/BUGBOT.md`. */
  origin: string
  name: string
  content: string
  /** Set when the content was cut to fit the size limits. */
  truncated?: boolean
}

export interface OmittedRule {
  id: string | null
  origin: string
  name: string
  chars: number
}

export interface LoadedRules {
  rules: AppliedRule[]
  /** Rules dropped entirely because the total budget ran out, in order. */
  omitted: OmittedRule[]
  /** Rule files that exist but were not read (symlink escapes, directories, I/O errors). */
  skippedFiles: RuleFileSkip[]
  /** Characters of rule content returned (excluding the omission notice). */
  totalChars: number
  /** Where the rule files were read from: `head` (the PR checkout) or `base` (fork PRs). */
  filesFrom: 'head' | 'base'
}

interface Candidate {
  id: string | null
  origin: string
  name: string
  content: string
  /** Characters the source really had (before any cut), for reporting. */
  sourceChars: number
  partial?: boolean
}

const SCOPE_RANK = { team: 0, org: 1, repo: 2 } as const

/** Active DB rules for the repo's scope chain whose globs match `changedPaths`, in apply order. */
export function dbRulesForRepo(repoId: string, changedPaths: readonly string[] | null): Candidate[] {
  const db = getDb()
  const row = db
    .select({ repoId: repos.id, orgId: orgs.id, teamId: orgs.teamId, orgLogin: orgs.accountLogin })
    .from(repos)
    .innerJoin(orgs, eq(orgs.id, repos.orgId))
    .where(eq(repos.id, repoId))
    .get()
  if (!row) throw new AppError('NOT_FOUND', 'Repository not found.')
  if (!row.teamId) return []
  const list = db
    .select()
    .from(rules)
    .where(
      and(
        eq(rules.teamId, row.teamId),
        eq(rules.status, 'active'),
        or(
          and(eq(rules.scope, 'team'), eq(rules.scopeId, row.teamId)),
          and(eq(rules.scope, 'org'), eq(rules.scopeId, row.orgId)),
          and(eq(rules.scope, 'repo'), eq(rules.scopeId, row.repoId)),
        ),
      ),
    )
    .orderBy(asc(rules.createdAt), asc(rules.id))
    .all()
  return list
    .filter((r) => changedPaths === null || globsMatchAny(r.pathGlobs, changedPaths))
    .sort((a, b) => SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope])
    .map((r) => ({
      id: r.id,
      origin: r.scope === 'team' ? 'Team rule' : r.scope === 'org' ? `Org rule (${row.orgLogin})` : 'Repo rule',
      name: r.name,
      content: r.content.trim(),
      sourceChars: r.content.trim().length,
    }))
}

function truncationMarker(omittedChars: number, reason: string): string {
  return `\n\n[squash: rule truncated — ${omittedChars.toLocaleString('en-US')} more characters omitted (${reason})]`
}

/** Cut `content` to `max` characters (marker included). */
function cut(content: string, max: number, sourceChars: number, reason: string): string {
  // Reserve room for the marker; the marker reports characters lost relative to the source.
  const reserve = 120
  const keep = Math.max(0, max - reserve)
  return content.slice(0, keep).trimEnd() + truncationMarker(sourceChars - keep, reason)
}

/** Apply the per-rule and total caps in order. Pure; exported for tests. */
export function applyBudget(
  candidates: readonly Candidate[],
  limits = { perRule: MAX_RULE_CHARS, total: MAX_TOTAL_RULE_CHARS },
): { rules: AppliedRule[]; omitted: OmittedRule[]; totalChars: number } {
  const out: AppliedRule[] = []
  const omitted: OmittedRule[] = []
  let used = 0
  let exhausted = false
  for (const c of candidates) {
    if (exhausted) {
      omitted.push({ id: c.id, origin: c.origin, name: c.name, chars: c.sourceChars })
      continue
    }
    let content = c.content
    let truncated = !!c.partial
    if (content.length > limits.perRule) {
      content = cut(
        content,
        limits.perRule,
        c.sourceChars,
        `per-rule limit of ${limits.perRule.toLocaleString('en-US')}`,
      )
      truncated = true
    } else if (c.partial) {
      content += truncationMarker(c.sourceChars - content.length, 'file too large to read in full')
    }
    const remaining = limits.total - used
    if (content.length > remaining) {
      exhausted = true
      if (remaining < MIN_USEFUL_REMAINDER) {
        omitted.push({ id: c.id, origin: c.origin, name: c.name, chars: c.sourceChars })
        continue
      }
      content = cut(content, remaining, c.sourceChars, `total limit of ${limits.total.toLocaleString('en-US')}`)
      truncated = true
    }
    used += content.length
    const rule: AppliedRule = { id: c.id, origin: c.origin, name: c.name, content }
    if (truncated) rule.truncated = true
    out.push(rule)
  }
  return { rules: out, omitted, totalChars: used }
}

/** Everything `loadRulesForReview` knows, for logging and the UI. */
export async function loadRulesDetailed(args: {
  repoId: string
  changedPaths: string[]
  workspaceDir: string
  baseDir?: string
}): Promise<LoadedRules> {
  const candidates = dbRulesForRepo(args.repoId, args.changedPaths)
  const filesFrom = args.baseDir ? 'base' : 'head'
  const { files, skipped } = discoverRuleFiles(args.baseDir ?? args.workspaceDir, args.changedPaths)
  for (const f of files) {
    candidates.push({
      id: null,
      origin: f.path,
      name: firstHeading(f.content) ?? (f.dir ? `Rules for ${f.dir}/` : 'Repository rules'),
      content: f.content,
      sourceChars: f.content.length,
      partial: f.partial,
    })
  }
  const budget = applyBudget(candidates)
  return { ...budget, skippedFiles: skipped, filesFrom }
}

/** The notice appended when rules were omitted, so it is visible to the reviewer and in logs. */
export function omissionNotice(omitted: readonly OmittedRule[]): AppliedRule {
  const list = omitted.map((o) => `- ${o.origin}: ${o.name} (${o.chars.toLocaleString('en-US')} characters)`).join('\n')
  return {
    id: null,
    origin: 'squash',
    name: 'Rules omitted (size limit)',
    content: `The rules exceeded the ${MAX_TOTAL_RULE_CHARS.toLocaleString('en-US')}-character limit, so ${omitted.length} rule(s) were not loaded for this review:\n${list}`,
  }
}
