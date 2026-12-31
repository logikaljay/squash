import { SEVERITY_RANK, type Severity } from '@/lib/enums'
import { clampRisk, RISK_LEVEL_LABELS, riskLevel } from '@/lib/risk'
import type { OverCeiling } from './ceiling'
import type { ExclusionReason } from './diff'

// Everything squash writes on GitHub, as pure functions (architecture §9.6). Model-written text is
// untrusted: it is sanitised so it cannot forge squash's hidden markers or @-mention people.

export const SUMMARY_MARKER = '<!-- squash:summary -->'
export const findingMarker = (id: string) => `<!-- squash:finding:${id} -->`
export const FINDING_MARKER_RE = /<!-- squash:finding:([A-Za-z0-9_]+) -->/

export const SEVERITY_BADGE: Record<Severity, string> = {
  critical: '🔴 Critical',
  high: '🟠 High',
  medium: '🟡 Medium',
  low: '⚪ Low',
}

/**
 * Neutralise model/PR text before it goes into a comment: no HTML comments (which could forge or
 * hide markers), no @-mentions (which would notify people), no raw HTML that could break layout.
 * Fenced code blocks are left alone apart from the HTML-comment opener.
 */
export function sanitizeMarkdown(text: string): string {
  const parts = text
    .replace(/\r\n?/g, '\n')
    .split(/(^ {0,3}(?:`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n {0,3}(?:`{3,}|~{3,})[ \t]*(?=\n|$)|$))/m)
  return parts
    .map((part, i) => {
      const noComments = part.replace(/<!--/g, '&lt;!--')
      if (i % 2 === 1) return noComments // a fenced block
      return noComments
        .replace(/(^|[^\w`])@([A-Za-z0-9][A-Za-z0-9-]*)/g, '$1@​$2')
        .replace(/<\/?(script|style|iframe|details|summary|img)\b[^>]*>/gi, '')
    })
    .join('')
}

/** One-line text (titles, reasons): sanitised, single line, length-capped. */
export function sanitizeInline(text: string, max = 300): string {
  const one = sanitizeMarkdown(text).replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

/** A fence longer than any backtick run in `content`. */
export function fenceFor(content: string): string {
  const longest = Math.max(2, ...[...content.matchAll(/`+/g)].map((m) => m[0].length))
  return '`'.repeat(longest + 1)
}

export const shortSha = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : '')

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

export function severityBreakdown(severities: Severity[]): string {
  const counts = new Map<Severity, number>()
  for (const s of severities) counts.set(s, (counts.get(s) ?? 0) + 1)
  return [...counts.entries()]
    .sort((a, b) => SEVERITY_RANK[a[0]] - SEVERITY_RANK[b[0]])
    .map(([s, n]) => `${n} ${s}`)
    .join(', ')
}

// ── inline finding comment ──────────────────────────────────────────────────────────────────────

export interface RenderableFinding {
  id: string
  path: string
  line: number
  startLine: number | null
  severity: Severity
  category: string
  title: string
  body: string
  suggestion: string | null
  ruleName: string | null
}

const FOOTER_HINT = '👎 if this is wrong'

function findingFooter(f: RenderableFinding): string {
  const bits = ['squash']
  if (f.ruleName) bits.push(`rule: ${sanitizeInline(f.ruleName, 80)}`)
  bits.push(FOOTER_HINT)
  return `<sub>${bits.join(' · ')}</sub>`
}

export function renderFindingComment(f: RenderableFinding): string {
  const out = [
    findingMarker(f.id),
    `**${SEVERITY_BADGE[f.severity]}** · ${sanitizeInline(f.title, 200)}`,
    '',
    sanitizeMarkdown(f.body.trim()),
  ]
  if (f.suggestion !== null) {
    const fence = fenceFor(f.suggestion)
    out.push('', `${fence}suggestion`, f.suggestion, fence)
  }
  out.push('', findingFooter(f))
  return out.join('\n')
}

function locationOf(f: Pick<RenderableFinding, 'path' | 'line' | 'startLine'>): string {
  return f.startLine ? `${f.path}:${f.startLine}-${f.line}` : `${f.path}:${f.line}`
}

/** Findings that could not be attached to a diff line, rendered into the review body. */
export function renderUnanchoredFinding(f: RenderableFinding): string {
  const out = [
    findingMarker(f.id),
    `#### ${SEVERITY_BADGE[f.severity]} · \`${locationOf(f).replace(/`/g, "'")}\``,
    `**${sanitizeInline(f.title, 200)}**`,
    '',
    sanitizeMarkdown(f.body.trim()),
  ]
  if (f.suggestion) {
    const fence = fenceFor(f.suggestion)
    out.push('', `${fence}`, f.suggestion, fence)
  }
  if (f.ruleName) out.push('', `<sub>rule: ${sanitizeInline(f.ruleName, 80)}</sub>`)
  return out.join('\n')
}

// ── the GitHub review body ──────────────────────────────────────────────────────────────────────

export interface ReviewContext {
  mode: 'full' | 'incremental'
  headSha: string
  fromSha: string
  detailsUrl: string | null
  /** Set for a review done in parts (architecture §9.3a); null/absent for a single pass. */
  coverage?: ReviewCoverage | null
  /**
   * A review in parts that finished after newer commits were pushed: it is published against the
   * commit it reviewed (`headSha`), and says so. Null/absent when it reviewed the PR's head.
   */
  behind?: BehindHead | null
}

export interface BehindHead {
  /** The PR's head when the review was published. */
  prHeadSha: string
  /** Whether the reviewed commit is still part of the PR (false: force-pushed away; null: unknown). */
  inPr: boolean | null
  /** Whether `@squash review` would now review only what changed since the reviewed commit. */
  incrementalNext: boolean
}

/** How a large review was done: what every comment about it must say. */
export interface ReviewCoverage {
  parts: number
  /** Reviewable files and changed lines across all parts. */
  files: number
  changedLines: number
  /** Parts that could not be reviewed, with why. Non-empty = the review is partial. */
  unreviewed: Array<{ index: number; label: string; paths: string[]; changedLines: number; reason: string }>
  /** Files left out before splitting, by reason. */
  excluded: Partial<Record<ExclusionReason, number>>
  /** Findings that passed every check but did not fit under the cap. */
  overCap: number
}

const fmtNum = (n: number) => n.toLocaleString('en-US')

const EXCLUDED_NOUN: Record<ExclusionReason, [string, string]> = {
  lockfile: ['lockfile', 'lockfiles'],
  generated: ['generated file', 'generated files'],
  vendored: ['vendored file', 'vendored files'],
  binary: ['binary file', 'binary files'],
  too_large: ['file too large to review', 'files too large to review'],
  deleted: ['deleted file', 'deleted files'],
}
const EXCLUDED_ORDER: ExclusionReason[] = ['deleted', 'lockfile', 'generated', 'vendored', 'binary', 'too_large']

/** "24 deleted files, 1 lockfile and 1 generated file", or '' when nothing was left out. */
export function excludedPhrase(excluded: ReviewCoverage['excluded']): string {
  const bits = EXCLUDED_ORDER.filter((r) => excluded[r]).map((r) => {
    const n = excluded[r] as number
    const [one, many] = EXCLUDED_NOUN[r]
    return `${fmtNum(n)} ${n === 1 ? one : many}`
  })
  if (bits.length <= 1) return bits.join('')
  return `${bits.slice(0, -1).join(', ')} and ${bits.at(-1)}`
}

export function isPartial(ctx: Pick<ReviewContext, 'coverage'> | null | undefined): boolean {
  return !!ctx?.coverage?.unreviewed.length
}

/** One sentence on how the PR was reviewed: "Reviewed in 14 parts (212 files, …). Left out: …". */
export function coverageSentence(c: ReviewCoverage): string {
  const out = [
    `Reviewed in ${c.parts} parts (${plural(c.files, 'file')}, ${fmtNum(c.changedLines)} changed lines)${c.unreviewed.length ? `, ${c.unreviewed.length} of which could not be reviewed` : ''}.`,
  ]
  const left = excludedPhrase(c.excluded)
  if (left) out.push(`Not sent to the model: ${left}.`)
  if (c.overCap)
    out.push(
      `${plural(c.overCap, 'lower-priority finding')} did not fit in this review and ${c.overCap === 1 ? 'was' : 'were'} left out.`,
    )
  return out.join(' ')
}

/** The explicit statement of what a partial review did not cover. Shown regardless of settings. */
export function renderPartialNotice(c: ReviewCoverage): string {
  const files = c.unreviewed.reduce((n, u) => n + u.paths.length, 0)
  const lines = c.unreviewed.reduce((n, u) => n + u.changedLines, 0)
  const out = [
    `**Partly reviewed.** squash reviewed this PR in ${c.parts} parts, but ${c.unreviewed.length === 1 ? 'one part' : `${c.unreviewed.length} parts`} (${plural(files, 'file')}, ${fmtNum(lines)} changed lines) could not be reviewed, so these files have **not** been reviewed:`,
    '',
  ]
  for (const u of c.unreviewed) {
    const shown = u.paths.slice(0, 10).map((p) => `\`${p.replace(/`/g, "'")}\``)
    const more = u.paths.length > 10 ? ` and ${u.paths.length - 10} more` : ''
    out.push(
      `- Part ${u.index}, ${sanitizeInline(u.label, 120)}: ${sanitizeInline(u.reason, 200)}. ${shown.join(', ')}${more}`,
    )
  }
  out.push('', 'The next review of this PR (a new push, or `@squash review`) covers them again.')
  return out.join('\n')
}

function scopePhrase(ctx: ReviewContext): string {
  return ctx.mode === 'incremental' ? `the changes since \`${shortSha(ctx.fromSha)}\`` : 'this PR'
}

export function renderReviewBody(args: {
  ctx: ReviewContext
  inline: RenderableFinding[]
  unanchored: RenderableFinding[]
  /** When GitHub refused the inline comments and everything had to go in the body. */
  inlineFailed?: boolean
}): string {
  const all = [...args.inline, ...args.unanchored]
  const lines: string[] = []
  const breakdown = severityBreakdown(all.map((f) => f.severity))
  lines.push(
    `**squash** found ${plural(all.length, 'issue')} in ${scopePhrase(args.ctx)} (${breakdown}).` +
      (args.inline.length && !args.inlineFailed ? ' Details inline.' : ''),
  )
  if (args.ctx.behind) lines.push('', renderBehindNotice(args.ctx.headSha, args.ctx.behind))
  if (args.unanchored.length) {
    lines.push(
      '',
      args.inlineFailed
        ? args.ctx.behind?.inPr === false
          ? `\`${shortSha(args.ctx.headSha)}\` is no longer part of this pull request, so these can't go on its lines:`
          : "GitHub wouldn't accept these as inline comments, so here they are:"
        : args.inline.length
          ? 'These are about lines outside the diff, so they live here:'
          : "These are about lines outside the diff, so they can't go inline:",
      '',
      args.unanchored.map(renderUnanchoredFinding).join('\n\n---\n\n'),
    )
  }
  lines.push('', footerLine(args.ctx))
  return lines.join('\n')
}

function footerLine(ctx: ReviewContext): string {
  const parts = ctx.coverage
    ? ` in ${ctx.coverage.parts} parts${ctx.coverage.unreviewed.length ? ` (${ctx.coverage.unreviewed.length} not reviewed, see the summary comment)` : ''}`
    : ''
  const bits = [`Reviewed \`${shortSha(ctx.headSha)}\`${parts}${ctx.behind ? ', not the latest commit' : ''}`]
  if (ctx.detailsUrl) bits.push(`[details](${ctx.detailsUrl})`)
  bits.push('👎 on a comment tells squash it was wrong')
  return `<sub>${bits.join(' · ')}</sub>`
}

// ── sticky summary comment ──────────────────────────────────────────────────────────────────────

export interface SummaryArgs {
  show: { summary: boolean; risk: boolean }
  summary: string | null
  risk: { score: number; rationale: string } | null
  /** Shown regardless of settings, e.g. "diff too large". */
  notice?: string | null
  openSeverities: Severity[]
  resolvedCount: number
  ctx: ReviewContext | null
  /**
   * Set for the first look (architecture §9.3b): the summary and risk are posted while the review of
   * `headSha` is still running, and the comment says so until that review replaces it.
   */
  reviewing?: { headSha: string; detailsUrl: string | null } | null
}

/**
 * How squash signs the one comment it keeps on every pull request: a link to the project and what
 * it is, in five words. Most people who meet squash meet it here, on someone else's pull request,
 * so it names squash and nobody else ("a worse bugbot" is the project's tagline, for the README
 * and the app, not for other people's pull requests).
 */
export const SIGNATURE = '[squash](https://github.com/logikaljay/squash), self-hosted AI code review'

/** "**Medium risk** (5/10). Why." The level leads: it is what people look for. */
export function renderRisk(risk: { score: number; rationale: string }): string {
  const score = clampRisk(risk.score)
  const why = sanitizeInline(risk.rationale, 600)
  return `**${RISK_LEVEL_LABELS[riskLevel(score)]}** (${score}/10).${why ? ` ${why}` : ''}`
}

// The line that says a review is still running (first look) sits between these markers, so squash
// can replace just that line when the review ends without posting.
export const PROGRESS_START = '<!-- squash:progress -->'
export const PROGRESS_END = '<!-- /squash:progress -->'
const PROGRESS_RE = /<!-- squash:progress -->[\s\S]*?<!-- \/squash:progress -->/
const PROGRESS_GONE_RE = /<!-- squash:progress -->[\s\S]*?<!-- \/squash:progress -->\n*/

function progressBlock(text: string): string {
  return `${PROGRESS_START}\n\n${text}\n\n${PROGRESS_END}`
}

/** How the "review in progress" line starts (also how squash tells whose line it is). */
export const reviewingLead = (sha: string) => `**Review in progress** on \`${shortSha(sha)}\``

/** How a review that posted a first look ended without posting anything else. */
export type ReviewEnding = 'failed' | 'cancelled' | 'superseded' | 'pr_closed'

export function renderReviewEnded(headSha: string, how: ReviewEnding): string {
  const sha = `\`${shortSha(headSha)}\``
  switch (how) {
    case 'failed':
      return `**squash could not finish reviewing ${sha}**, so no findings were posted and what is written above comes from the diff alone. Comment \`@squash review\` to try again.`
    case 'cancelled':
      return `**The review of ${sha} was cancelled** before it finished, so no findings were posted. Comment \`@squash review\` to run it again.`
    case 'superseded':
      return `**squash stopped reviewing ${sha}:** a newer review of this pull request replaced it.`
    case 'pr_closed':
      return `**squash stopped reviewing ${sha}:** the pull request was closed.`
  }
}

/**
 * The sticky comment with its "review in progress" line for `headSha` replaced by how that review
 * ended, or taken out (`how` null: something else in the comment already says it). Null when the
 * comment carries no such line (nothing to change): another review has rewritten it, or no first
 * look was posted.
 */
export function withReviewEnded(body: string, headSha: string, how: ReviewEnding | null): string | null {
  const block = PROGRESS_RE.exec(body)?.[0]
  if (!block?.includes(reviewingLead(headSha))) return null
  if (how === null) return body.replace(PROGRESS_GONE_RE, '')
  return body.replace(PROGRESS_RE, () => progressBlock(renderReviewEnded(headSha, how)))
}

/** The sticky comment body, or null when there is nothing to show (both sections off, no notice). */
export function renderSummaryComment(a: SummaryArgs): string | null {
  const sections: string[] = []
  if (a.notice) sections.push(noticeBlock(a.notice))
  if (a.ctx?.behind) sections.push(renderBehindNotice(a.ctx.headSha, a.ctx.behind))
  if (a.ctx?.coverage?.unreviewed.length) sections.push(renderPartialNotice(a.ctx.coverage))
  // Risk first: the level is what tells a reader how carefully to look.
  if (a.show.risk && a.risk) sections.push(renderRisk(a.risk))
  if (a.show.summary && a.summary?.trim()) sections.push(sanitizeMarkdown(a.summary.trim()))
  if (!sections.length) return null
  const status = a.openSeverities.length
    ? `**Open issues:** ${a.openSeverities.length} (${severityBreakdown(a.openSeverities)})`
    : '**Open issues:** none'
  const resolved = a.resolvedCount ? ` · **Resolved:** ${a.resolvedCount}` : ''
  const state: string[] = []
  if (a.reviewing) {
    state.push(progressBlock(`${reviewingLead(a.reviewing.headSha)}: squash posts its findings when it's done.`))
    // Counts from earlier reviews only: "none" before this commit has been reviewed would mislead.
    if (a.openSeverities.length || a.resolvedCount) state.push(status + resolved)
  } else state.push(status + resolved)
  const footer: string[] = []
  if (a.reviewing?.detailsUrl) footer.push(`[details](${a.reviewing.detailsUrl})`)
  if (a.ctx) {
    const parts = a.ctx.coverage ? ` in ${a.ctx.coverage.parts} parts` : ''
    footer.push(
      a.ctx.mode === 'incremental'
        ? `Last reviewed \`${shortSha(a.ctx.headSha)}\`${parts} (incremental since \`${shortSha(a.ctx.fromSha)}\`)`
        : `Last reviewed \`${shortSha(a.ctx.headSha)}\`${parts}`,
    )
    if (a.ctx.detailsUrl) footer.push(`[details](${a.ctx.detailsUrl})`)
  }
  footer.push(SIGNATURE)
  return [
    SUMMARY_MARKER,
    '### squash',
    '',
    sections.join('\n\n'),
    '',
    state.join('\n\n'),
    '',
    `<sub>${footer.join(' · ')}</sub>`,
  ].join('\n')
}

// A notice about the state of the PR rather than about a review (over the limit, held back): it
// sits between these markers so the next notice can replace it without touching the summary.
export const NOTICE_START = '<!-- squash:notice -->'
export const NOTICE_END = '<!-- /squash:notice -->'
const NOTICE_RE = /<!-- squash:notice -->[\s\S]*?<!-- \/squash:notice -->\n*/g

function noticeBlock(notice: string): string {
  return `${NOTICE_START}\n\n${notice}\n\n${NOTICE_END}`
}

/**
 * The sticky comment as it is, with `notice` put at the top in place of any earlier notice: an
 * earlier review's summary, risk, counts and footer stay. (Model text in it was sanitised, so it can't
 * contain the markers.) `body` is the current comment, or null when there is none yet.
 */
export function withSummaryNotice(body: string | null, notice: string, fallback: Omit<SummaryArgs, 'notice'>): string {
  if (!body?.startsWith(SUMMARY_MARKER)) return renderSummaryComment({ ...fallback, notice }) as string
  const clean = body.replace(NOTICE_RE, '')
  const header = `${SUMMARY_MARKER}\n### squash\n\n`
  const at = clean.startsWith(header) ? header.length : SUMMARY_MARKER.length
  const head = clean.slice(0, at)
  const rest = clean.slice(at).replace(/^\n+/, '')
  return `${head}${at === header.length ? '' : '\n'}${noticeBlock(notice)}\n\n${rest}`
}

/** Whole-PR size, in the words every large-PR notice uses. */
function sizePhrase(size: { files: number; changedLines: number }): string {
  return `${fmtNum(size.changedLines)} lines in ${plural(size.files, 'file')}`
}

/**
 * An automatic trigger on a large PR was held back (review/large.ts). Written for the author: how
 * big the PR is, that squash reviews large PRs only when asked, and what to type.
 */
export function renderLargePrNotice(a: {
  size: { files: number; changedLines: number; parts: number }
  /** Set when `@squash review` would be incremental: the last reviewed commit and what changed since. */
  since: { sha: string; changedLines: number } | null
}): string {
  const out = [
    `**squash reviews large pull requests only when asked.** This one changes ${sizePhrase(a.size)} that squash reviews (lockfiles, generated, vendored and deleted files don't count), which takes ${a.size.parts} parts, so it isn't reviewed automatically when it's opened or pushed to. When it's ready for review, comment \`@squash review\`.`,
  ]
  if (a.since)
    out.push(
      `squash has reviewed it up to \`${shortSha(a.since.sha)}\` before, so that reviews only what changed since (${fmtNum(a.since.changedLines)} ${a.since.changedLines === 1 ? 'line' : 'lines'}).`,
    )
  return out.join(' ')
}

export function largePrTitle(size: { changedLines: number; parts: number }): string {
  return `Not reviewed automatically: large PR (${fmtNum(size.changedLines)} lines, ${size.parts} parts)`
}

/** How the "still reviewing" notice starts (also how squash finds it again to withdraw it). */
export const runningNoticeLead = (sha: string) => `**squash is still reviewing \`${shortSha(sha)}\`.**`

/** An automatic trigger arrived while a large review of an earlier commit was still running. */
export function renderLargeReviewRunningNotice(a: { reviewingSha: string; parts: number | null }): string {
  const parts = a.parts ? ` in ${a.parts} parts` : ' in parts'
  return `${runningNoticeLead(a.reviewingSha)} This pull request is large, so squash reviews it${parts} and finishes a review it has started instead of starting again on every push. When it's done, it posts its findings on \`${shortSha(a.reviewingSha)}\` and says here which newer commits it didn't cover.`
}

/** A large review that a held-back push said was running ended without posting anything. */
export function renderLargeReviewStoppedNotice(reviewedSha: string, how: 'cancelled' | 'failed'): string {
  const sha = `\`${shortSha(reviewedSha)}\``
  return how === 'cancelled'
    ? `**squash stopped reviewing ${sha}:** the review was cancelled before it finished, so nothing from it was posted and the newer commits are not reviewed either. Comment \`@squash review\` to review the pull request.`
    : `**squash could not finish reviewing ${sha}**, so nothing from it was posted and the newer commits are not reviewed either. Comment \`@squash review\` to try again.`
}

/** The check run of a commit pushed while a large review of an earlier one was running. */
export function renderLargeReviewRunningCheck(a: { reviewingSha: string; parts: number | null }): CheckOutput {
  const parts = a.parts ? ` (${a.parts} parts)` : ''
  return {
    title: 'Not reviewed: an earlier commit was still being reviewed',
    summary: `When this commit was pushed, squash was reviewing \`${shortSha(a.reviewingSha)}\`${parts}. This pull request is large, so squash finishes that review instead of starting again on every push, and doesn't review this commit automatically. When that review is done, the summary comment on the pull request says which commits it covered and how to get the rest reviewed.`,
  }
}

/** A large review published after the PR moved on: what it covers and what it doesn't. */
export function renderBehindNotice(reviewedSha: string, b: BehindHead): string {
  const reviewed = `\`${shortSha(reviewedSha)}\``
  const now = `\`${shortSha(b.prHeadSha)}\``
  if (b.inPr === false)
    return `**This review covers ${reviewed}, which is no longer part of this pull request.** The branch was force-pushed while squash was reviewing it (it is now at ${now}), so the review's findings are about code that may have changed, and the current commits are not covered. To review the pull request as it is now, comment \`@squash review\`.`
  return `**This review covers ${reviewed}, not the latest commit.** New commits were pushed while squash was reviewing this pull request (it is now at ${now}). squash finished the review it had started instead of starting again, so the newer commits are not covered. To have them reviewed, comment \`@squash review\`${b.incrementalNext ? `: squash then reviews only what changed since ${reviewed}.` : '.'}`
}

export function renderTooLargeNotice(detail: string): string {
  return `**squash can't review this PR: ${detail}**, more than squash will read into memory for one review. Lockfiles and generated or vendored files are already left out.`
}

/** The configured cost ceiling was hit: say that it is a setting, and how big the PR is. */
export function renderOverCeilingNotice(o: OverCeiling): string {
  const what = o.ceiling.manual
    ? `reviews up to ${fmtNum(o.ceiling.maxLines)} changed lines when a maintainer asks`
    : `reviews up to ${fmtNum(o.ceiling.maxLines)} changed lines automatically`
  const out = [
    `**squash did not review this PR: it is over this instance's review limit.** It changes ${fmtNum(o.lines)} lines in ${plural(o.files, 'file')} that squash would review (lockfiles, generated, vendored and deleted files are already left out), and this squash instance ${what}. The limit is a setting chosen by whoever runs squash, to cap what reviews cost in inference (\`${o.ceiling.envVar}\`).`,
  ]
  if (o.manualLines !== null)
    out.push(
      `A maintainer can still ask for a review with \`@squash review\` (up to ${fmtNum(o.manualLines)} changed lines).`,
    )
  return out.join(' ')
}

export function overCeilingTitle(o: OverCeiling): string {
  return `Over the review limit (${fmtNum(o.lines)} of ${fmtNum(o.ceiling.maxLines)} lines)`
}

// ── check run ───────────────────────────────────────────────────────────────────────────────────

export type CheckConclusion = 'success' | 'neutral' | 'cancelled' | 'skipped' | 'failure'

export interface CheckOutput {
  title: string
  summary: string
}

export function renderCheckCompleted(args: {
  newFindings: RenderableFinding[]
  openSeverities: Severity[]
  resolvedNow: number
  ctx: ReviewContext
}): { conclusion: CheckConclusion; output: CheckOutput } {
  const open = args.openSeverities.length
  const partial = isPartial(args.ctx)
  const base = open
    ? `${plural(open, 'open issue')} (${severityBreakdown(args.openSeverities)})`
    : args.resolvedNow
      ? `No open issues (${args.resolvedNow} resolved)`
      : partial
        ? 'No issues found in the reviewed parts'
        : 'No issues found'
  const title = partial ? `Partly reviewed: ${base[0]?.toLowerCase()}${base.slice(1)}` : base
  const lines: string[] = []
  if (args.ctx.behind) lines.push(renderBehindNotice(args.ctx.headSha, args.ctx.behind), '')
  if (args.ctx.coverage) {
    lines.push(coverageSentence(args.ctx.coverage), '')
    if (partial) lines.push(renderPartialNotice(args.ctx.coverage), '')
  }
  if (args.newFindings.length) {
    lines.push(`New in ${scopePhrase(args.ctx)}:`, '')
    for (const f of args.newFindings)
      lines.push(`- ${SEVERITY_BADGE[f.severity]} \`${locationOf(f)}\` ${sanitizeInline(f.title, 200)}`)
  } else lines.push(`Nothing new in ${scopePhrase(args.ctx)}.`)
  if (args.resolvedNow) lines.push('', `${plural(args.resolvedNow, 'earlier issue')} fixed by these changes.`)
  if (args.ctx.detailsUrl) lines.push('', `[Open in squash](${args.ctx.detailsUrl})`)
  // A review that is not complete never reports success.
  return { conclusion: open || partial ? 'neutral' : 'success', output: { title, summary: lines.join('\n') } }
}

/** The first look as the check run and the sticky comment show it: each half only if its setting is on. */
export interface ShownFirstLook {
  summary: string | null
  risk: { score: number; rationale: string } | null
}

/**
 * A check run's output with the first look in it: the risk and summary lead the summary text, and
 * (`inTitle`) the risk level leads the title, which is what GitHub shows beside the check's name.
 */
export function withFirstLook(
  check: CheckOutput,
  look: ShownFirstLook | null | undefined,
  inTitle = true,
): CheckOutput {
  if (!look || (!look.risk && !look.summary?.trim())) return check
  const lead: string[] = []
  if (look.risk) lead.push(renderRisk(look.risk))
  if (look.summary?.trim()) lead.push(sanitizeMarkdown(look.summary.trim()))
  const score = look.risk ? clampRisk(look.risk.score) : 0
  return {
    title:
      look.risk && inTitle
        ? `${RISK_LEVEL_LABELS[riskLevel(score)]} (${score}/10) · ${check.title[0]?.toLowerCase()}${check.title.slice(1)}`
        : check.title,
    summary: [...lead, check.summary].join('\n\n'),
  }
}

/**
 * A review in parts waiting for its turn: large reviews never take the last review slot (the job
 * queue's long lane), so with that share full this one waits for an earlier one to finish.
 */
export function renderCheckWaitingForLargeReview(parts: number, firstLook?: ShownFirstLook | null): CheckOutput {
  return withFirstLook(
    {
      title: 'Waiting for another large review',
      summary: `This PR is large, so squash will review it in ${parts} parts. It starts as soon as a large review ahead of it finishes, and will post one combined review. Smaller pull requests are still reviewed in the meantime.`,
    },
    firstLook,
  )
}

export function renderCheckInProgress(
  attempt: number,
  maxAttempts: number,
  lastError?: string | null,
  progress?: { done: number; total: number; failed: number; concurrency: number } | null,
  /** Once the first look is known, the check says the risk while the review runs. */
  firstLook?: ShownFirstLook | null,
): CheckOutput {
  return withFirstLook(checkInProgress(attempt, maxAttempts, lastError, progress), firstLook)
}

function checkInProgress(
  attempt: number,
  maxAttempts: number,
  lastError?: string | null,
  progress?: { done: number; total: number; failed: number; concurrency: number } | null,
): CheckOutput {
  if (progress) {
    const retry = attempt > 1 ? ` (retry ${attempt - 1} of ${maxAttempts - 1})` : ''
    const failed = progress.failed ? ` ${plural(progress.failed, 'part')} could not be reviewed so far.` : ''
    return {
      title: `Reviewing… (${progress.done} of ${progress.total} parts done)${retry}`,
      summary: `This PR is large, so squash is reviewing it in ${progress.total} parts, ${progress.concurrency === 1 ? 'one at a time' : `up to ${progress.concurrency} at a time`}, and will post one combined review.${failed}`,
    }
  }
  if (attempt <= 1 || !lastError) return { title: 'Reviewing…', summary: 'squash is reading the changes.' }
  return {
    title: `Reviewing… (retry ${attempt - 1} of ${maxAttempts - 1})`,
    summary: `The model provider returned an error, so squash is trying again: ${sanitizeInline(lastError, 300)}`,
  }
}

// ── replies & acknowledgements ──────────────────────────────────────────────────────────────────

export function renderFixedReply(headSha: string, reason: string): string {
  const why = reason.trim() ? ` ${sanitizeInline(reason, 300)}` : ''
  return `Fixed in \`${shortSha(headSha)}\`, resolving.${why}`
}

export function renderRememberReply(text: string, rulesUrl: string | null): string {
  const quoted = sanitizeMarkdown(text)
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n')
  return [
    'Saved as a rule for this repository. squash follows it from the next review:',
    '',
    quoted,
    '',
    rulesUrl
      ? `<sub>Edit or remove it in [squash rules](${rulesUrl}).</sub>`
      : '<sub>Edit or remove it in squash rules.</sub>',
  ].join('\n')
}

export function renderNoModelReply(settingsUrl: string | null): string {
  return (
    "squash can't review this yet: no model is configured for this repository." +
    (settingsUrl
      ? ` An admin can pick one in [squash settings](${settingsUrl}).`
      : ' An admin can pick one in squash settings.')
  )
}

export function renderCommandFailedReply(what: string): string {
  return `squash couldn't ${what} just now. Try again in a minute.`
}
