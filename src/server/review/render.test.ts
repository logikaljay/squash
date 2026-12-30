import { describe, expect, test } from 'bun:test'
import { parseCommand } from './commands'
import {
  coverageSentence,
  FINDING_MARKER_RE,
  fenceFor,
  largePrTitle,
  type RenderableFinding,
  type ReviewCoverage,
  renderBehindNotice,
  renderCheckCompleted,
  renderCheckInProgress,
  renderCommandFailedReply,
  renderFindingComment,
  renderLargePrNotice,
  renderLargeReviewRunningCheck,
  renderLargeReviewRunningNotice,
  renderNoModelReply,
  renderRememberReply,
  renderReviewBody,
  renderRisk,
  renderSummaryComment,
  SIGNATURE,
  SUMMARY_MARKER,
  sanitizeMarkdown,
  withFirstLook,
  withReviewEnded,
  withSummaryNotice,
} from './render'

const f: RenderableFinding = {
  id: 'fnd_abc123',
  path: 'src/server/auth/guards.ts',
  line: 42,
  startLine: null,
  severity: 'high',
  category: 'null-dereference',
  title: '`user` is dereferenced before the null check',
  body: '`getSessionUser()` returns `null` once the session expires, but `user.id` is read on line 42, before the check on line 45. Any request with an expired cookie gets a 500 instead of a 401.',
  suggestion: "  if (!user) throw new AppError('UNAUTHENTICATED')",
  ruleName: null,
}

const ctx = {
  mode: 'full' as const,
  headSha: 'abc1234def',
  fromSha: 'fff0000aaa',
  detailsUrl: 'https://squash.example/t/acme/reviews/rev_1',
}

describe('inline finding comment', () => {
  test('marker, severity, title, body, suggestion, footer', () => {
    const body = renderFindingComment(f)
    expect(body).toBe(
      [
        '<!-- squash:finding:fnd_abc123 -->',
        '**🟠 High** · `user` is dereferenced before the null check',
        '',
        f.body,
        '',
        '```suggestion',
        "  if (!user) throw new AppError('UNAUTHENTICATED')",
        '```',
        '',
        '<sub>squash · 👎 if this is wrong</sub>',
      ].join('\n'),
    )
    expect(body.match(FINDING_MARKER_RE)?.[1]).toBe('fnd_abc123')
    // squash's own comments never read as commands
    expect(parseCommand(body)).toBeNull()
  })

  test('no suggestion block without a suggestion; rule cited in the footer', () => {
    const body = renderFindingComment({ ...f, suggestion: null, ruleName: 'Always check sessions' })
    expect(body).not.toContain('```suggestion')
    expect(body).toContain('<sub>squash · rule: Always check sessions · 👎 if this is wrong</sub>')
  })

  test('an empty suggestion (delete the line) is still a suggestion', () => {
    expect(renderFindingComment({ ...f, suggestion: '' })).toContain('```suggestion\n\n```')
  })

  test('suggestions containing backtick fences get a longer fence', () => {
    expect(fenceFor('const s = ```x```')).toBe('````')
    expect(renderFindingComment({ ...f, suggestion: 'a ``` b' })).toContain('````suggestion\na ``` b\n````')
  })
})

describe('sanitising model text', () => {
  test('cannot forge markers, mention people, or inject HTML', () => {
    const evil = 'Hi @octocat and @org/team <!-- squash:finding:fnd_fake --> <img src=x onerror=1> <details>'
    const out = sanitizeMarkdown(evil)
    expect(out).not.toContain('<!--')
    expect(out).not.toMatch(/@octocat/)
    expect(out).toContain('@​octocat')
    expect(out).not.toContain('<img')
    expect(out).not.toContain('<details>')
    expect(renderFindingComment({ ...f, body: evil }).match(new RegExp(FINDING_MARKER_RE, 'g'))).toHaveLength(1)
  })

  test('code blocks are left intact (apart from comment openers)', () => {
    const md = 'See:\n```ts\nconst a = "@scope/pkg"\n```\nthen @bob'
    expect(sanitizeMarkdown(md)).toBe('See:\n```ts\nconst a = "@scope/pkg"\n```\nthen @​bob')
  })

  test('emails are not treated as mentions', () => {
    expect(sanitizeMarkdown('mail ops@example.com')).toBe('mail ops@example.com')
  })
})

describe('review body', () => {
  test('inline only', () => {
    expect(renderReviewBody({ ctx, inline: [f], unanchored: [] })).toBe(
      [
        '**squash** found 1 issue in this PR (1 high). Details inline.',
        '',
        '<sub>Reviewed `abc1234` · [details](https://squash.example/t/acme/reviews/rev_1) · 👎 on a comment tells squash it was wrong</sub>',
      ].join('\n'),
    )
  })

  test('unanchored findings are written out with their markers; incremental scope is named', () => {
    const out = renderReviewBody({
      ctx: { ...ctx, mode: 'incremental' },
      inline: [f],
      unanchored: [{ ...f, id: 'fnd_out', path: 'src/lib/x.ts', line: 9, severity: 'medium', suggestion: null }],
    })
    expect(out).toContain('in the changes since `fff0000` (1 high, 1 medium)')
    expect(out).toContain('These are about lines outside the diff, so they live here:')
    expect(out).toContain('<!-- squash:finding:fnd_out -->')
    expect(out).toContain('#### 🟡 Medium · `src/lib/x.ts:9`')
  })

  test('the 422 fallback says why everything is in the body', () => {
    expect(renderReviewBody({ ctx, inline: [], unanchored: [f], inlineFailed: true })).toContain(
      "GitHub wouldn't accept these as inline comments",
    )
  })
})

describe('sticky summary', () => {
  const base = {
    summary: 'Adds retry logic to webhook delivery and moves backoff config into env.',
    risk: { score: 6, rationale: 'Touches the retry path; a bug here silently drops deliveries.' },
    openSeverities: ['high', 'low'] as const,
    resolvedCount: 1,
    ctx: { ...ctx, mode: 'incremental' as const },
  }

  test('both sections', () => {
    expect(
      renderSummaryComment({ ...base, openSeverities: [...base.openSeverities], show: { summary: true, risk: true } }),
    ).toBe(
      [
        SUMMARY_MARKER,
        '### squash',
        '',
        '**Medium risk** (6/10). Touches the retry path; a bug here silently drops deliveries.',
        '',
        'Adds retry logic to webhook delivery and moves backoff config into env.',
        '',
        '**Open issues:** 2 (1 high, 1 low) · **Resolved:** 1',
        '',
        '<sub>Last reviewed `abc1234` (incremental since `fff0000`) · [details](https://squash.example/t/acme/reviews/rev_1) · [squash](https://github.com/logikaljay/squash), self-hosted AI code review</sub>',
      ].join('\n'),
    )
  })

  test('prSummary and riskScore are honoured independently', () => {
    const onlyRisk = renderSummaryComment({ ...base, openSeverities: [], show: { summary: false, risk: true } }) ?? ''
    expect(onlyRisk).toContain('**Medium risk** (6/10).')
    expect(onlyRisk).not.toContain('Adds retry logic')
    const onlySummary =
      renderSummaryComment({ ...base, openSeverities: [], show: { summary: true, risk: false } }) ?? ''
    expect(onlySummary).toContain('Adds retry logic')
    expect(onlySummary).not.toContain('risk')
    expect(onlySummary).toContain('**Open issues:** none')
    expect(renderSummaryComment({ ...base, openSeverities: [], show: { summary: false, risk: false } })).toBeNull()
  })

  test('the risk is said in three levels, level first', () => {
    const at = (score: number) => renderRisk({ score, rationale: 'Why.' })
    expect(at(1)).toBe('**Low risk** (1/10). Why.')
    expect(at(3)).toStartWith('**Low risk** (3/10)')
    expect(at(4)).toStartWith('**Medium risk** (4/10)')
    expect(at(6)).toStartWith('**Medium risk** (6/10)')
    expect(at(7)).toStartWith('**High risk** (7/10)')
    expect(at(10)).toStartWith('**High risk** (10/10)')
    // out-of-range and fractional scores are clamped, and a missing rationale leaves no gap
    expect(renderRisk({ score: 14.2, rationale: ' ' })).toBe('**High risk** (10/10).')
    expect(renderRisk({ score: 0, rationale: '@alice says <!-- low -->' })).toBe(
      '**Low risk** (1/10). @\u200balice says &lt;!-- low -->',
    )
  })

  test('a notice shows even with both sections off', () => {
    const out = renderSummaryComment({
      ...base,
      openSeverities: [],
      show: { summary: false, risk: false },
      notice: 'Too big.',
    })
    expect(out).toContain('Too big.')
  })

  test('is signed with what squash is and where it lives, naming no other product', () => {
    const out = renderSummaryComment({ ...base, openSeverities: [], show: { summary: true, risk: false } }) ?? ''
    expect(out).toContain(`· ${SIGNATURE}</sub>`)
    expect(SIGNATURE).toContain('https://github.com/logikaljay/squash')
    expect(out.toLowerCase()).not.toContain('bugbot')
  })
})

describe('the first look', () => {
  const SHA = 'c0ffee1234567890c0ffee1234567890c0ffee12'
  const look = {
    show: { summary: true, risk: true },
    summary: 'Moves session handling into its own module.',
    risk: { score: 7, rationale: 'Rewrites how sessions are checked.' },
    resolvedCount: 0,
    ctx: null,
    reviewing: { headSha: SHA, detailsUrl: 'https://squash.example/t/acme/reviews/rev_9' },
  }

  test('the sticky comment says the review is still running, and counts nothing before a first review', () => {
    expect(renderSummaryComment({ ...look, openSeverities: [] })).toBe(
      [
        SUMMARY_MARKER,
        '### squash',
        '',
        '**High risk** (7/10). Rewrites how sessions are checked.',
        '',
        'Moves session handling into its own module.',
        '',
        '<!-- squash:progress -->',
        '',
        "**Review in progress** on `c0ffee1`: squash posts its findings when it's done.",
        '',
        '<!-- /squash:progress -->',
        '',
        '<sub>[details](https://squash.example/t/acme/reviews/rev_9) · [squash](https://github.com/logikaljay/squash), self-hosted AI code review</sub>',
      ].join('\n'),
    )
  })

  test('findings from earlier reviews are still counted while the new commit is reviewed', () => {
    const out = renderSummaryComment({ ...look, openSeverities: ['high'], resolvedCount: 2 }) ?? ''
    expect(out).toContain('<!-- /squash:progress -->\n\n**Open issues:** 1 (1 high) · **Resolved:** 2\n\n<sub>')
  })

  test('a review that ended without posting replaces the "in progress" line, and only its own', () => {
    const body = renderSummaryComment({ ...look, openSeverities: ['low'] }) as string
    const failed = withReviewEnded(body, SHA, 'failed') as string
    expect(failed).not.toContain('Review in progress')
    expect(failed).toContain(
      '<!-- squash:progress -->\n\n**squash could not finish reviewing `c0ffee1`**, so no findings were posted and what is written above comes from the diff alone. Comment `@squash review` to try again.\n\n<!-- /squash:progress -->',
    )
    // everything else stays
    expect(failed).toContain('**High risk** (7/10).')
    expect(failed).toContain('**Open issues:** 1 (1 low)')
    expect(withReviewEnded(body, SHA, 'cancelled')).toContain('**The review of `c0ffee1` was cancelled**')
    expect(withReviewEnded(body, SHA, 'superseded')).toContain('**squash stopped reviewing `c0ffee1`:** a newer review')
    expect(withReviewEnded(body, SHA, 'pr_closed')).toContain('the pull request was closed.')
    // taken out when something else in the comment already says how it ended
    const gone = withReviewEnded(body, SHA, null) as string
    expect(gone).not.toContain('squash:progress')
    expect(gone).toContain('Moves session handling into its own module.\n\n**Open issues:** 1 (1 low)\n\n<sub>')
    // another commit's line, an ended line, or no line at all: nothing to change
    expect(withReviewEnded(body, 'd'.repeat(40), 'failed')).toBeNull()
    expect(withReviewEnded(failed, SHA, 'cancelled')).toBeNull()
    expect(
      withReviewEnded(renderSummaryComment({ ...look, reviewing: null, openSeverities: [] }) as string, SHA, 'failed'),
    ).toBeNull()
  })

  test('model text cannot forge or close the progress markers', () => {
    const out = renderSummaryComment({
      ...look,
      openSeverities: [],
      summary: 'Fine. <!-- /squash:progress --> <!-- squash:progress --> **Review in progress** on `c0ffee1`',
    }) as string
    expect(out.split('<!-- squash:progress -->')).toHaveLength(2)
    expect(withReviewEnded(out, SHA, 'failed')).toContain('Fine. &lt;!-- /squash:progress -->')
  })

  test('a notice goes above the first look and leaves the progress line alone', () => {
    const body = renderSummaryComment({ ...look, openSeverities: [] }) as string
    const noticed = withSummaryNotice(body, 'A notice.', { ...look, openSeverities: [], reviewing: null })
    expect(noticed.indexOf('A notice.')).toBeLessThan(noticed.indexOf('**High risk**'))
    expect(noticed).toContain('**Review in progress** on `c0ffee1`')
  })

  test('the check run leads with the level while the review runs', () => {
    const shown = { summary: look.summary, risk: look.risk }
    expect(renderCheckInProgress(1, 4, null, null, shown)).toEqual({
      title: 'High risk (7/10) · reviewing…',
      summary:
        '**High risk** (7/10). Rewrites how sessions are checked.\n\nMoves session handling into its own module.\n\nsquash is reading the changes.',
    })
    expect(renderCheckInProgress(2, 4, 'boom', null, shown).title).toBe('High risk (7/10) · reviewing… (retry 1 of 3)')
    expect(renderCheckInProgress(1, 4, null, { done: 1, total: 3, failed: 0, concurrency: 2 }, shown).title).toBe(
      'High risk (7/10) · reviewing… (1 of 3 parts done)',
    )
    // each half follows its own setting; with neither, the check is as it was
    expect(renderCheckInProgress(1, 4, null, null, { summary: look.summary, risk: null })).toEqual({
      title: 'Reviewing…',
      summary: 'Moves session handling into its own module.\n\nsquash is reading the changes.',
    })
    expect(renderCheckInProgress(1, 4, null, null, { summary: null, risk: null })).toEqual(renderCheckInProgress(1, 4))
    // a held-back large PR keeps its own title
    expect(withFirstLook({ title: 'Not reviewed automatically', summary: 'Why.' }, shown, false)).toEqual({
      title: 'Not reviewed automatically',
      summary:
        '**High risk** (7/10). Rewrites how sessions are checked.\n\nMoves session handling into its own module.\n\nWhy.',
    })
  })
})

describe('replies', () => {
  test('speak as squash, without apologising', () => {
    const replies = [
      renderRememberReply('Webhook handlers must be idempotent.', null),
      renderNoModelReply(null),
      renderCommandFailedReply('save that'),
    ]
    for (const r of replies) {
      expect(r).not.toMatch(/\bI('|’)?(ll|m)?\b|sorry/i)
    }
    expect(renderRememberReply('x', null)).toContain('Saved as a rule for this repository')
    expect(renderCommandFailedReply('save that')).toBe("squash couldn't save that just now. Try again in a minute.")
  })
})

describe('check run', () => {
  test('success when nothing is open; neutral with open findings', () => {
    expect(renderCheckCompleted({ newFindings: [], openSeverities: [], resolvedNow: 0, ctx })).toMatchObject({
      conclusion: 'success',
      output: { title: 'No issues found' },
    })
    expect(renderCheckCompleted({ newFindings: [], openSeverities: [], resolvedNow: 2, ctx }).output.title).toBe(
      'No open issues (2 resolved)',
    )
    const r = renderCheckCompleted({ newFindings: [f], openSeverities: ['high', 'medium'], resolvedNow: 0, ctx })
    expect(r.conclusion).toBe('neutral')
    expect(r.output.title).toBe('2 open issues (1 high, 1 medium)')
    expect(r.output.summary).toContain('`src/server/auth/guards.ts:42`')
  })
})

describe('reviews in parts say how they were done', () => {
  const coverage = (over: Partial<ReviewCoverage> = {}): ReviewCoverage => ({
    parts: 14,
    files: 212,
    changedLines: 31_490,
    unreviewed: [],
    excluded: { deleted: 24, lockfile: 1, generated: 1 },
    overCap: 0,
    ...over,
  })
  const ctx = (c: ReviewCoverage) => ({
    mode: 'full' as const,
    headSha: 'a'.repeat(40),
    fromSha: 'b'.repeat(40),
    detailsUrl: null,
    coverage: c,
  })
  const missing = {
    index: 9,
    label: 'web/rates/',
    paths: ['web/rates/a.ts', 'web/rates/b.ts'],
    changedLines: 1_800,
    reason: 'The model took too long to answer: timed out after 900 s',
  }

  test('a complete review in parts: check run, sticky comment and review body all say so', () => {
    const c = coverage({ overCap: 3 })
    expect(coverageSentence(c)).toBe(
      'Reviewed in 14 parts (212 files, 31,490 changed lines). Not sent to the model: 24 deleted files, 1 lockfile and 1 generated file. 3 lower-priority findings did not fit in this review and were left out.',
    )
    const check = renderCheckCompleted({ newFindings: [], openSeverities: [], resolvedNow: 0, ctx: ctx(c) })
    expect(check.conclusion).toBe('success')
    expect(check.output.title).toBe('No issues found')
    expect(check.output.summary).toStartWith('Reviewed in 14 parts')
    const sticky = renderSummaryComment({
      show: { summary: true, risk: true },
      summary: 'Adds things.',
      risk: { score: 4, rationale: 'r' },
      openSeverities: [],
      resolvedCount: 0,
      ctx: ctx(c),
    })
    expect(sticky).toContain('Last reviewed `aaaaaaa` in 14 parts')
    expect(sticky).not.toContain('Partly reviewed')
    expect(renderReviewBody({ ctx: ctx(c), inline: [f], unanchored: [] })).toContain('Reviewed `aaaaaaa` in 14 parts')
  })

  test('a partial review never looks complete', () => {
    const c = coverage({ unreviewed: [missing] })
    const check = renderCheckCompleted({ newFindings: [], openSeverities: [], resolvedNow: 0, ctx: ctx(c) })
    expect(check.conclusion).toBe('neutral')
    expect(check.output.title).toBe('Partly reviewed: no issues found in the reviewed parts')
    expect(check.output.summary).toContain('1 of which could not be reviewed')
    expect(check.output.summary).toContain('`web/rates/a.ts`, `web/rates/b.ts`')
    const withIssues = renderCheckCompleted({ newFindings: [f], openSeverities: ['high'], resolvedNow: 0, ctx: ctx(c) })
    expect(withIssues.output.title).toBe('Partly reviewed: 1 open issue (1 high)')

    // the statement shows even with summary and risk turned off
    const sticky = renderSummaryComment({
      show: { summary: false, risk: false },
      summary: 'x',
      risk: null,
      openSeverities: [],
      resolvedCount: 0,
      ctx: ctx(c),
    })
    expect(sticky).toContain(
      '**Partly reviewed.** squash reviewed this PR in 14 parts, but one part (2 files, 1,800 changed lines) could not be reviewed',
    )
    expect(sticky).toContain('- Part 9, web/rates/: The model took too long to answer: timed out after 900 s.')
    expect(sticky).toContain('The next review of this PR')
    expect(renderReviewBody({ ctx: ctx(c), inline: [f], unanchored: [] })).toContain(
      'in 14 parts (1 not reviewed, see the summary comment)',
    )
  })

  test('progress while the parts run', () => {
    expect(renderCheckInProgress(1, 4, null, { done: 3, total: 14, failed: 0, concurrency: 3 })).toEqual({
      title: 'Reviewing… (3 of 14 parts done)',
      summary:
        'This PR is large, so squash is reviewing it in 14 parts, up to 3 at a time, and will post one combined review.',
    })
    expect(renderCheckInProgress(2, 4, 'x', { done: 0, total: 2, failed: 1, concurrency: 1 }).title).toBe(
      'Reviewing… (0 of 2 parts done) (retry 1 of 3)',
    )
  })
})

describe('large pull requests', () => {
  const A = 'a'.repeat(40)
  const B = 'b'.repeat(40)
  const empty = {
    show: { summary: false, risk: false },
    summary: null,
    risk: null,
    openSeverities: [],
    resolvedCount: 0,
    ctx: null,
  }

  test('the held-back notice says how big, that large PRs wait for a request, and what to type', () => {
    const n = renderLargePrNotice({ size: { files: 238, changedLines: 52_310, parts: 15 }, since: null })
    expect(n).toBe(
      "**squash reviews large pull requests only when asked.** This one changes 52,310 lines in 238 files that squash reviews (lockfiles, generated, vendored and deleted files don't count), which takes 15 parts, so it isn't reviewed automatically when it's opened or pushed to. When it's ready for review, comment `@squash review`.",
    )
    const again = renderLargePrNotice({
      size: { files: 238, changedLines: 52_310, parts: 15 },
      since: { sha: A, changedLines: 1_204 },
    })
    expect(again).toEndWith(
      'squash has reviewed it up to `aaaaaaa` before, so that reviews only what changed since (1,204 lines).',
    )
    expect(largePrTitle({ changedLines: 52_310, parts: 15 })).toBe(
      'Not reviewed automatically: large PR (52,310 lines, 15 parts)',
    )
  })

  test('the "still reviewing" notice does not invite a second review', () => {
    const n = renderLargeReviewRunningNotice({ reviewingSha: A, parts: 15 })
    expect(n).toStartWith('**squash is still reviewing `aaaaaaa`.**')
    expect(n).toContain('in 15 parts')
    expect(n).not.toContain('@squash review')
    expect(renderLargeReviewRunningCheck({ reviewingSha: A, parts: null }).title).toBe(
      'Not reviewed: an earlier commit was still being reviewed',
    )
  })

  test('a notice is added to an existing summary, replacing an earlier notice, and is stable', () => {
    const summary = renderSummaryComment({
      ...empty,
      show: { summary: true, risk: true },
      summary: 'Adds the billing service.',
      risk: { score: 4, rationale: 'Touches payments.' },
      openSeverities: ['high'],
      ctx: { mode: 'full', headSha: A, fromSha: B, detailsUrl: null },
    }) as string
    const once = withSummaryNotice(summary, 'First notice.', empty)
    expect(once.startsWith(`${SUMMARY_MARKER}\n### squash\n\n`)).toBe(true)
    expect(once).toContain('First notice.')
    expect(once).toContain('Adds the billing service.')
    expect(once).toContain('**Medium risk** (4/10). Touches payments.')
    expect(once).toContain('**Open issues:** 1 (1 high)')
    expect(once).toContain('Last reviewed `aaaaaaa`')
    expect(once.indexOf('First notice.')).toBeLessThan(once.indexOf('Adds the billing service.'))
    const twice = withSummaryNotice(once, 'Second notice.', empty)
    expect(twice).not.toContain('First notice.')
    expect(twice).toContain('Second notice.')
    expect(withSummaryNotice(twice, 'Second notice.', empty)).toBe(twice)
    // and a full re-render (the next review) drops it
    expect(summary).not.toContain('notice')
  })

  test('with no comment yet, the notice is the comment', () => {
    const out = withSummaryNotice(null, 'Held.', empty)
    expect(out.startsWith(SUMMARY_MARKER)).toBe(true)
    expect(out).toContain('Held.')
    expect(out).toContain('**Open issues:** none')
    // an earlier over-the-limit notice is replaced, not stacked
    const over = renderSummaryComment({ ...empty, notice: 'Over the limit.' }) as string
    const replaced = withSummaryNotice(over, 'Held.', empty)
    expect(replaced).not.toContain('Over the limit.')
    expect(replaced.match(/Open issues/g)).toHaveLength(1)
  })

  test('model text cannot forge the notice markers', () => {
    const body = renderSummaryComment({
      ...empty,
      show: { summary: true, risk: false },
      summary: 'x <!-- /squash:notice --> y',
    }) as string
    expect(body).not.toContain('<!-- /squash:notice -->')
  })

  test('a review published behind the head says which commit it covers, and how to get the rest', () => {
    const behind = { prHeadSha: B, inPr: true, incrementalNext: true }
    expect(renderBehindNotice(A, behind)).toBe(
      '**This review covers `aaaaaaa`, not the latest commit.** New commits were pushed while squash was reviewing this pull request (it is now at `bbbbbbb`). squash finished the review it had started instead of starting again, so the newer commits are not covered. To have them reviewed, comment `@squash review`: squash then reviews only what changed since `aaaaaaa`.',
    )
    expect(renderBehindNotice(A, { ...behind, incrementalNext: false })).toEndWith('comment `@squash review`.')
    expect(renderBehindNotice(A, { ...behind, inPr: false })).toStartWith(
      '**This review covers `aaaaaaa`, which is no longer part of this pull request.**',
    )
    const ctx = { mode: 'full' as const, headSha: A, fromSha: B, detailsUrl: null, behind }
    const body = renderReviewBody({ ctx, inline: [f], unanchored: [] })
    expect(body).toContain('not the latest commit.**')
    expect(body).toContain('<sub>Reviewed `aaaaaaa`, not the latest commit')
    const sticky = renderSummaryComment({ ...empty, ctx }) as string
    expect(sticky).toContain('**This review covers `aaaaaaa`')
    const check = renderCheckCompleted({ newFindings: [], openSeverities: [], resolvedNow: 0, ctx })
    expect(check.output.summary).toStartWith('**This review covers `aaaaaaa`')
  })
})
