import { describe, expect, test } from 'bun:test'
import { SUMMARY_MARKER } from '../review/render'
import { FakeGitHub } from '../review/testing/fake-github'
import {
  announceFixed,
  type PublishableFinding,
  publishReview,
  threadIdsForComments,
  toReviewComment,
  upsertSummaryComment,
} from './publish'

const ref = { owner: 'acme', repo: 'api' }
const ctx = { mode: 'full' as const, headSha: 'a'.repeat(40), fromSha: 'b'.repeat(40), detailsUrl: null }

const finding = (over: Partial<PublishableFinding> = {}): PublishableFinding => ({
  id: 'fnd_1',
  path: 'src/a.ts',
  line: 10,
  startLine: null,
  side: 'RIGHT',
  anchored: true,
  severity: 'high',
  category: 'bug',
  title: 'Bug',
  body: 'Body',
  suggestion: null,
  ruleName: null,
  ...over,
})

describe('publishReview', () => {
  test('posts nothing when there are no findings', async () => {
    const gh = new FakeGitHub()
    expect(await publishReview(gh, ref, { pullNumber: 1, commitId: ctx.headSha, ctx, findings: [] })).toMatchObject({
      githubReviewId: null,
    })
    expect(gh.calls).toHaveLength(0)
  })

  test('one review: anchored inline (multi-line uses start_line/start_side), others in the body', async () => {
    const gh = new FakeGitHub()
    const res = await publishReview(gh, ref, {
      pullNumber: 7,
      commitId: ctx.headSha,
      ctx,
      findings: [
        finding(),
        finding({ id: 'fnd_2', startLine: 8, line: 12, side: 'LEFT' }),
        finding({ id: 'fnd_3', anchored: false, path: 'src/other.ts' }),
      ],
    })
    expect(gh.callsTo('createReview')).toHaveLength(1)
    const args = gh.callsTo('createReview')[0]?.args[1] as { comments: unknown[]; body: string; commitId: string }
    expect(args.commitId).toBe(ctx.headSha)
    expect(args.comments).toHaveLength(2)
    expect(args.comments[1]).toMatchObject({ line: 12, side: 'LEFT', startLine: 8, startSide: 'LEFT' })
    expect(args.body).toContain('<!-- squash:finding:fnd_3 -->')
    expect([...res.commentIds.keys()]).toEqual(['fnd_1', 'fnd_2'])
    expect(res.inlineFailed).toBe(false)
  })

  test('a 422 from GitHub falls back to a body-only review instead of losing it', async () => {
    const gh = new FakeGitHub()
    gh.rejectReview = (comments) => comments.length > 0
    const res = await publishReview(gh, ref, { pullNumber: 7, commitId: ctx.headSha, ctx, findings: [finding()] })
    expect(gh.callsTo('createReview')).toHaveLength(2)
    expect(res.inlineFailed).toBe(true)
    expect(res.githubReviewId).not.toBeNull()
    expect(gh.reviews[0]?.body).toContain('<!-- squash:finding:fnd_1 -->')
  })

  test('other errors propagate', async () => {
    const gh = new FakeGitHub()
    gh.failNext.set('createReview', 502)
    await expect(
      publishReview(gh, ref, { pullNumber: 7, commitId: ctx.headSha, ctx, findings: [finding()] }),
    ).rejects.toThrow()
  })

  describe('a review in parts published after the PR moved on', () => {
    const behind = (inPr: boolean | null) => ({
      ...ctx,
      behind: { prHeadSha: 'c'.repeat(40), inPr, incrementalNext: true },
    })

    test('is posted inline on the commit it reviewed, saying it is not the latest', async () => {
      const gh = new FakeGitHub()
      await publishReview(gh, ref, { pullNumber: 7, commitId: ctx.headSha, ctx: behind(true), findings: [finding()] })
      expect(gh.reviews).toHaveLength(1)
      expect(gh.reviews[0]).toMatchObject({ commitId: ctx.headSha })
      expect(gh.reviews[0]?.comments).toHaveLength(1)
      expect(gh.reviews[0]?.body).toContain('not the latest commit')
    })

    test('a commit force-pushed away: body only, on the PR head, never inline', async () => {
      const gh = new FakeGitHub()
      const res = await publishReview(gh, ref, {
        pullNumber: 7,
        commitId: ctx.headSha,
        ctx: behind(false),
        findings: [finding(), finding({ id: 'fnd_2', anchored: false })],
      })
      expect(gh.callsTo('createReview')).toHaveLength(1)
      expect(gh.reviews[0]).toMatchObject({ commitId: null, comments: [] })
      expect(gh.reviews[0]?.body).toContain('is no longer part of this pull request, so these can')
      expect(gh.reviews[0]?.body).toContain('<!-- squash:finding:fnd_1 -->')
      expect(res.inlineFailed).toBe(true)
    })

    test('GitHub refusing the commit: inline → body → body on the PR head', async () => {
      const gh = new FakeGitHub()
      gh.prCommits.set(7, new Set())
      const res = await publishReview(gh, ref, {
        pullNumber: 7,
        commitId: ctx.headSha,
        ctx: behind(null),
        findings: [finding()],
      })
      expect(gh.callsTo('createReview').map((c) => (c.args[1] as { commitId: string | null }).commitId)).toEqual([
        ctx.headSha,
        ctx.headSha,
        null,
      ])
      expect(res.githubReviewId).not.toBeNull()
      // unanchored only: straight to the head after the first refusal
      const gh2 = new FakeGitHub()
      gh2.prCommits.set(7, new Set())
      await publishReview(gh2, ref, {
        pullNumber: 7,
        commitId: ctx.headSha,
        ctx: behind(null),
        findings: [finding({ anchored: false })],
      })
      expect(gh2.callsTo('createReview')).toHaveLength(2)
      expect(gh2.reviews[0]?.commitId).toBeNull()
    })

    test('a review of the head still fails when GitHub refuses its commit (nothing to fall back to)', async () => {
      const gh = new FakeGitHub()
      gh.prCommits.set(7, new Set())
      await expect(
        publishReview(gh, ref, { pullNumber: 7, commitId: ctx.headSha, ctx, findings: [finding()] }),
      ).rejects.toThrow()
      expect(gh.callsTo('createReview')).toHaveLength(2)
    })
  })

  test('single-line comments carry no start_line', () => {
    expect(toReviewComment(finding({ startLine: 10, line: 10 }))).not.toHaveProperty('startLine')
  })
})

describe('sticky summary', () => {
  const body = `${SUMMARY_MARKER}\nhello`

  test('created once, then edited in place', async () => {
    const gh = new FakeGitHub()
    const id = await upsertSummaryComment(gh, ref, { issueNumber: 3, commentId: null, body })
    const again = await upsertSummaryComment(gh, ref, { issueNumber: 3, commentId: id, body: `${body}!` })
    expect(again).toBe(id)
    expect(gh.issueComments.size).toBe(1)
    expect(gh.issueComments.get(id)?.body).toBe(`${body}!`)
  })

  test('a lost id finds the existing comment by marker; a deleted comment is recreated', async () => {
    const gh = new FakeGitHub()
    const id = await upsertSummaryComment(gh, ref, { issueNumber: 3, commentId: null, body })
    expect(await upsertSummaryComment(gh, ref, { issueNumber: 3, commentId: null, body })).toBe(id)
    gh.issueComments.delete(id)
    const fresh = await upsertSummaryComment(gh, ref, { issueNumber: 3, commentId: id, body })
    expect(fresh).not.toBe(id)
    expect(gh.issueComments.size).toBe(1)
  })

  test('refuses a body without the marker', async () => {
    await expect(
      upsertSummaryComment(new FakeGitHub(), ref, { issueNumber: 1, commentId: null, body: 'x' }),
    ).rejects.toThrow()
  })
})

describe('threads and fixed findings', () => {
  test('maps comment ids to thread ids, replies and resolves', async () => {
    const gh = new FakeGitHub()
    const { commentIds } = await publishReview(gh, ref, {
      pullNumber: 7,
      commitId: ctx.headSha,
      ctx,
      findings: [finding()],
    })
    const commentId = commentIds.get('fnd_1') as number
    const threads = await threadIdsForComments(gh, ref, 7, [commentId])
    const threadId = threads.get(commentId) as string
    expect(threadId).toBeTruthy()
    const n = await announceFixed(gh, ref, {
      pullNumber: 7,
      headSha: 'c'.repeat(40),
      fixed: [{ commentId, threadId, reason: 'The null check was added.' }],
    })
    expect(n).toBe(1)
    expect(gh.threads.get(threadId)?.isResolved).toBe(true)
    const reply = gh.callsTo('replyToReviewComment')[0]?.args[1] as { body: string }
    expect(reply.body).toBe('Fixed in `ccccccc`, resolving. The null check was added.')
  })

  test('announce failures are swallowed per finding', async () => {
    const gh = new FakeGitHub()
    expect(
      await announceFixed(gh, ref, {
        pullNumber: 7,
        headSha: 'c'.repeat(40),
        fixed: [{ commentId: 999, threadId: 'nope', reason: '' }],
      }),
    ).toBe(0)
  })
})
