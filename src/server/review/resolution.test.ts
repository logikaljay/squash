import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { getDb } from '../db/client'
import { makeOrg, makePullRequest, makeRepo, makeTeam, makeUser } from '../db/fixtures'
import { newId } from '../db/ids'
import { type Finding, findings, reviews } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { applyReactionCounts, applyThreadState, markFindingsFixed, syncReactions } from './resolution'
import { FakeGitHub } from './testing/fake-github'

const t = setupTestDb()

function setup() {
  const team = makeTeam(makeUser())
  const repo = makeRepo(makeOrg(team), { watched: true })
  const pr = makePullRequest(repo, team.id)
  const review = t.db
    .insert(reviews)
    .values({
      id: newId('rev'),
      teamId: team.id,
      repoId: repo.id,
      pullRequestId: pr.id,
      trigger: 'opened',
      headSha: 'a'.repeat(40),
    })
    .returning()
    .get()
  const make = (over: Partial<Finding> = {}) =>
    t.db
      .insert(findings)
      .values({
        id: newId('fnd'),
        teamId: team.id,
        repoId: repo.id,
        pullRequestId: pr.id,
        reviewId: review.id,
        fingerprint: newId('fnd'),
        path: 'a.ts',
        line: 1,
        severity: 'high',
        category: 'bug',
        title: 't',
        body: 'b',
        ...over,
      })
      .returning()
      .get()
  return { team, repo, pr, review, make }
}

const row = (id: string) => getDb().select().from(findings).where(eq(findings.id, id)).get() as Finding

describe('fixed by a later commit', () => {
  test('open → resolved(fixed), idempotent, never touches dismissed/resolved', () => {
    const { review, make } = setup()
    const open = make()
    const dismissed = make({ status: 'dismissed', resolution: 'reaction' })
    const humanResolved = make({ status: 'resolved', resolution: 'thread_resolved' })
    const changed = markFindingsFixed(review.id, [open.id, dismissed.id, humanResolved.id])
    expect(changed.map((f) => f.id)).toEqual([open.id])
    expect(row(open.id)).toMatchObject({ status: 'resolved', resolution: 'fixed', resolvedInReviewId: review.id })
    expect(markFindingsFixed(review.id, [open.id])).toEqual([])
    expect(row(dismissed.id).status).toBe('dismissed')
    expect(row(humanResolved.id).resolution).toBe('thread_resolved')
  })
})

describe('threads resolved on GitHub', () => {
  test('matched by thread id or by any comment id; replay-safe', () => {
    const { make } = setup()
    const a = make({ githubThreadId: 'PRRT_a', githubCommentId: 11 })
    const b = make({ githubCommentId: 22 })
    expect(applyThreadState({ threadId: 'PRRT_a', commentIds: [], resolved: true })).toHaveLength(1)
    expect(applyThreadState({ threadId: 'PRRT_a', commentIds: [], resolved: true })).toHaveLength(0)
    expect(row(a.id)).toMatchObject({ status: 'resolved', resolution: 'thread_resolved' })
    expect(applyThreadState({ threadId: 'PRRT_unknown', commentIds: [22, 23], resolved: true })).toHaveLength(1)
    expect(row(b.id).status).toBe('resolved')
  })

  test('unresolving reopens, whatever resolved it; dismissed findings are left alone', () => {
    const { make } = setup()
    const fixed = make({ githubThreadId: 'T1', status: 'resolved', resolution: 'fixed', resolvedAt: new Date() })
    const dismissed = make({ githubThreadId: 'T2', status: 'dismissed', resolution: 'reaction' })
    applyThreadState({ threadId: 'T1', commentIds: [], resolved: false })
    expect(row(fixed.id)).toMatchObject({
      status: 'open',
      resolution: null,
      resolvedAt: null,
      resolvedInReviewId: null,
    })
    applyThreadState({ threadId: 'T2', commentIds: [], resolved: true })
    applyThreadState({ threadId: 'T2', commentIds: [], resolved: false })
    expect(row(dismissed.id).status).toBe('dismissed')
  })

  test('no ids, no change', () => {
    expect(applyThreadState({ threadId: null, commentIds: [], resolved: true })).toEqual([])
  })
})

describe('reactions', () => {
  test('👎 outnumbering 👍 dismisses; withdrawing it reopens; counts always stored', () => {
    const { make } = setup()
    const f = make()
    expect(applyReactionCounts(f.id, 1, 1)).toBeNull()
    expect(row(f.id)).toMatchObject({ status: 'open', reactionsUp: 1, reactionsDown: 1 })
    expect(applyReactionCounts(f.id, 0, 1)).toBe('dismissed')
    expect(applyReactionCounts(f.id, 0, 1)).toBeNull()
    expect(row(f.id)).toMatchObject({ status: 'dismissed', resolution: 'reaction' })
    expect(applyReactionCounts(f.id, 0, 0)).toBe('reopened')
    expect(row(f.id)).toMatchObject({ status: 'open', resolution: null })
  })

  test('👎 never undoes a fix', () => {
    const { make } = setup()
    const f = make({ status: 'resolved', resolution: 'fixed' })
    expect(applyReactionCounts(f.id, 0, 3)).toBeNull()
    expect(row(f.id)).toMatchObject({ status: 'resolved', reactionsDown: 3 })
  })

  test('syncReactions reads every live squash comment and survives errors', async () => {
    const { pr, make } = setup()
    const gh = new FakeGitHub()
    const { comments } = await gh.createReview(
      { owner: 'o', repo: 'r' },
      {
        pullNumber: 1,
        commitId: 'x',
        body: '',
        comments: [
          { path: 'a', line: 1, side: 'RIGHT', body: '' },
          { path: 'a', line: 2, side: 'RIGHT', body: '' },
        ],
      },
    )
    const [c1, c2] = comments.map((c) => c.id) as [number, number]
    const down = make({ githubCommentId: c1 })
    const up = make({ githubCommentId: c2 })
    const deleted = make({ githubCommentId: 999_999 })
    make({ githubCommentId: null })
    gh.reactions.set(c1, { up: 0, down: 2 })
    gh.reactions.set(c2, { up: 3, down: 0 })
    const res = await syncReactions(gh, { owner: 'o', repo: 'r' }, pr.id)
    expect(res).toEqual({ checked: 3, dismissed: 1, reopened: 0 })
    expect(row(down.id).status).toBe('dismissed')
    expect(row(up.id)).toMatchObject({ status: 'open', reactionsUp: 3 })
    expect(row(deleted.id).status).toBe('open')
    gh.failNext.set('getReviewCommentReactions', 500)
    gh.reactions.set(c1, { up: 0, down: 0 })
    // first call fails, the second (c1, still eligible as dismissed-by-reaction) reopens
    const again = await syncReactions(gh, { owner: 'o', repo: 'r' }, pr.id)
    expect(again.checked).toBe(3)
  })
})
