import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { AppError } from '@/lib/errors'
import { getDb } from '../db/client'
import { makeOrg, makeRepo } from '../db/fixtures'
import { orgs, repos } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { resetWorkerForTests } from '../jobs/worker'
import { writeSettingsOverrides } from '../settings/resolve'
import {
  handleIssueCommentEvent,
  handlePullRequestEvent,
  handleReviewCommentEvent,
  handleReviewThreadEvent,
} from './events'
import { type Harness, installHarness } from './testing/harness'
import {
  allJobs,
  allReviews,
  issueCommentEvent,
  makeScenario,
  nextUpdatedAt,
  prEvent,
  prRow,
  reviewCommentEvent,
  type Scenario,
  threadEvent,
} from './testing/scenario'

setupTestDb()

let h: Harness
let s: Scenario
const SHA1 = '1'.repeat(40)
const SHA2 = '2'.repeat(40)

beforeEach(() => {
  h = installHarness()
  s = makeScenario()
})
afterEach(() => {
  resetWorkerForTests()
  h.restore()
})

const firstBody = (method: 'createIssueComment' | 'replyToReviewComment') =>
  (h.gh.callsTo(method)[0]?.args[1] as { body?: string } | undefined)?.body ?? ''

function setMode(patch: Parameters<typeof writeSettingsOverrides>[0]['patch']) {
  writeSettingsOverrides({ teamId: s.team.id, scope: 'repo', scopeId: s.repo.id, patch })
}

describe('not ours: ignored quietly', () => {
  test('unknown repo, unwatched repo, unclaimed org, archived or removed repo', async () => {
    const unknown = { ...s, repo: { ...s.repo, githubId: 424242 } }
    await handlePullRequestEvent(prEvent(unknown, 'opened', { headSha: SHA1 }))

    const unwatched = makeRepo(s.org, { name: 'quiet', watched: false })
    await handlePullRequestEvent(prEvent({ ...s, repo: unwatched }, 'opened', { headSha: SHA1 }))

    const orphanOrg = makeOrg(null)
    const orphanRepo = makeRepo(orphanOrg, { watched: true })
    await handlePullRequestEvent(prEvent({ ...s, org: orphanOrg, repo: orphanRepo }, 'opened', { headSha: SHA1 }))

    const archived = makeRepo(s.org, { name: 'old', watched: true, archived: true })
    await handlePullRequestEvent(prEvent({ ...s, repo: archived }, 'opened', { headSha: SHA1 }))

    await handleIssueCommentEvent(issueCommentEvent({ ...s, repo: unwatched }, { body: '@squash review' }))
    expect(prRow()).toBeUndefined()
    expect(allReviews()).toHaveLength(0)
    expect(h.gh.calls).toHaveLength(0)
  })

  test('suspended installation', async () => {
    getDb().update(orgs).set({ suspendedAt: new Date() }).where(eq(orgs.id, s.org.id)).run()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: SHA1 }))
    expect(allReviews()).toHaveLength(0)
  })
})

describe('pull_requests rows stay true', () => {
  test('opened → edited → converted_to_draft → ready_for_review → synchronize → closed/merged', async () => {
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: SHA1, title: 'First', body: 'desc' }))
    expect(prRow()).toMatchObject({
      title: 'First',
      body: 'desc',
      headSha: SHA1,
      state: 'open',
      draft: false,
      isFork: false,
    })
    await handlePullRequestEvent(prEvent(s, 'edited', { headSha: SHA1, title: 'Renamed' }))
    expect(prRow()?.title).toBe('Renamed')
    await handlePullRequestEvent(prEvent(s, 'converted_to_draft', { headSha: SHA1, draft: true, title: 'Renamed' }))
    expect(prRow()?.draft).toBe(true)
    await handlePullRequestEvent(prEvent(s, 'ready_for_review', { headSha: SHA1, title: 'Renamed' }))
    expect(prRow()?.draft).toBe(false)
    await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: SHA2, title: 'Renamed' }))
    expect(prRow()?.headSha).toBe(SHA2)
    await handlePullRequestEvent(prEvent(s, 'closed', { headSha: SHA2, state: 'closed', title: 'Renamed' }))
    expect(prRow()).toMatchObject({ state: 'closed', mergedAt: null })
    expect(prRow()?.closedAt).not.toBeNull()
    await handlePullRequestEvent(prEvent(s, 'reopened', { headSha: SHA2, title: 'Renamed' }))
    expect(prRow()).toMatchObject({ state: 'open', closedAt: null })
    await handlePullRequestEvent(prEvent(s, 'closed', { headSha: SHA2, state: 'closed', merged: true }))
    expect(prRow()?.state).toBe('merged')
  })

  test('an out-of-order (older) delivery cannot roll the head back', async () => {
    const older = nextUpdatedAt()
    await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: SHA2 }))
    await handlePullRequestEvent(prEvent(s, 'edited', { headSha: SHA1, title: 'stale', updatedAt: older }))
    expect(prRow()).toMatchObject({ headSha: SHA2 })
  })

  test('fork PRs (including deleted forks) are flagged', async () => {
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: SHA1, fork: true }))
    expect(prRow()?.isFork).toBe(true)
  })
})

describe('trigger decisions create (or do not create) rows', () => {
  test('silent policy skips leave no trace', async () => {
    await handlePullRequestEvent(prEvent(s, 'opened', { number: 1, headSha: SHA1, draft: true }))
    setMode({ triggerMode: 'manual' })
    await handlePullRequestEvent(prEvent(s, 'opened', { number: 2, headSha: SHA1 }))
    setMode({ triggerMode: null })
    getDb().update(repos).set({ private: false }).where(eq(repos.id, s.repo.id)).run()
    await handlePullRequestEvent(prEvent(s, 'opened', { number: 3, headSha: SHA1, association: 'CONTRIBUTOR' }))
    expect(allReviews()).toHaveLength(0)
    expect(allJobs()).toHaveLength(0)
  })

  test('no model: one visible skip row per PR, refreshed on later pushes', async () => {
    setMode({})
    writeSettingsOverrides({ teamId: s.team.id, scope: 'team', scopeId: s.team.id, patch: { model: null } })
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: SHA1 }))
    await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: SHA2 }))
    expect(allReviews()).toHaveLength(1)
    expect(allReviews()[0]).toMatchObject({ status: 'skipped', skipReason: 'no_model', headSha: SHA2, trigger: 'push' })
    expect(allJobs()).toHaveLength(0)
  })

  test('a deleted provider resolves to no model', async () => {
    writeSettingsOverrides({
      teamId: s.team.id,
      scope: 'repo',
      scopeId: s.repo.id,
      patch: { model: { providerId: 'prov_gone', model: 'x' } },
    })
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: SHA1 }))
    expect(allReviews()[0]).toMatchObject({ status: 'skipped', skipReason: 'no_model' })
  })

  test('duplicate deliveries for the same head queue one review', async () => {
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: SHA1 }))
    await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: SHA1 }))
    await handlePullRequestEvent(prEvent(s, 'ready_for_review', { headSha: SHA1 }))
    expect(allReviews()).toHaveLength(1)
  })
})

describe('comment commands', () => {
  beforeEach(async () => {
    setMode({ triggerMode: 'manual' })
    h.gh.pulls.set(1, {
      number: 1,
      githubId: 90001,
      title: 'Add the thing',
      body: null,
      authorLogin: 'dev',
      authorAvatarUrl: null,
      authorAssociation: 'NONE',
      state: 'open',
      merged: false,
      draft: true,
      baseRef: 'main',
      headRef: 'feature',
      headSha: SHA1,
      isFork: true,
      updatedAt: new Date(nextUpdatedAt()),
      closedAt: null,
      mergedAt: null,
    })
  })

  test('@squash review from a maintainer: 👀, then a manual review even in manual mode on a draft fork PR', async () => {
    await handleIssueCommentEvent(issueCommentEvent(s, { body: '@squash review', login: 'boss', association: 'OWNER' }))
    expect(h.gh.addedReactions).toEqual([{ target: 'issue_comment', commentId: 555, content: 'eyes' }])
    expect(allReviews()[0]).toMatchObject({ status: 'queued', trigger: 'manual', requestedBy: 'boss', headSha: SHA1 })
    expect(prRow()).toMatchObject({ draft: true, isFork: true })
  })

  test('the app slug works as a handle', async () => {
    await handleIssueCommentEvent(issueCommentEvent(s, { body: '@squash-dev review' }))
    expect(allReviews()).toHaveLength(1)
  })

  test('ignored: outsiders, bots, plain issues, edits, quotes', async () => {
    await handleIssueCommentEvent(issueCommentEvent(s, { body: '@squash review', association: 'CONTRIBUTOR' }))
    await handleIssueCommentEvent(issueCommentEvent(s, { body: '@squash review', type: 'Bot', login: 'squash[bot]' }))
    await handleIssueCommentEvent(issueCommentEvent(s, { body: '@squash review', login: 'renovate[bot]' }))
    await handleIssueCommentEvent(issueCommentEvent(s, { body: '@squash review' }, false))
    await handleIssueCommentEvent({ ...issueCommentEvent(s, { body: '@squash review' }), action: 'edited' } as never)
    await handleIssueCommentEvent(issueCommentEvent(s, { body: '> @squash review\n\nwhy did it do that?' }))
    expect(allReviews()).toHaveLength(0)
    expect(h.gh.calls).toHaveLength(0)
  })

  test('no model: explains how to fix it', async () => {
    writeSettingsOverrides({ teamId: s.team.id, scope: 'team', scopeId: s.team.id, patch: { model: null } })
    await handleIssueCommentEvent(issueCommentEvent(s, { body: 'squash review' }))
    const reply = h.gh.callsTo('createIssueComment')[0]?.args[1] as { body: string }
    expect(reply.body).toContain('no model is configured')
    expect(reply.body).toContain('http://localhost:3000/t/acme/orgs/acme/api/settings')
    expect(allReviews()[0]).toMatchObject({ status: 'skipped', skipReason: 'no_model', trigger: 'manual' })
  })

  test('closed PR: says so', async () => {
    const pr = h.gh.pulls.get(1)
    if (pr) h.gh.pulls.set(1, { ...pr, state: 'closed' })
    await handleIssueCommentEvent(issueCommentEvent(s, { body: '@squash review' }))
    expect(firstBody('createIssueComment')).toContain('closed')
    expect(allReviews()).toHaveLength(0)
  })

  test('@squash remember on the conversation creates a rule and confirms', async () => {
    await handleIssueCommentEvent(
      issueCommentEvent(s, { body: '@squash remember amounts are integer cents', login: 'boss' }),
    )
    expect(h.remembered).toEqual([
      {
        repoId: s.repo.id,
        text: 'amounts are integer cents',
        authorLogin: 'boss',
        sourceUrl: `https://github.com/${s.repo.fullName}/pull/1#issuecomment-555`,
      },
    ])
    const reply = firstBody('createIssueComment')
    expect(reply).toContain('> amounts are integer cents')
    expect(reply).toContain('/t/acme/orgs/acme/api/rules')
  })

  test('@squash remember in a review thread replies in the thread', async () => {
    h.gh.reviewComments.set(777, {
      id: 777,
      path: 'a.ts',
      line: 1,
      side: 'RIGHT',
      body: 'hm',
      reviewId: 1,
      inReplyTo: null,
      commitId: SHA1,
    })
    await handleReviewCommentEvent(
      reviewCommentEvent(s, { body: 'squash remember we never log tokens' }, { headSha: SHA1 }),
    )
    expect(h.remembered[0]?.text).toBe('we never log tokens')
    expect(h.gh.addedReactions[0]).toMatchObject({ target: 'review_comment', commentId: 777 })
    expect(h.gh.callsTo('replyToReviewComment')).toHaveLength(1)
  })

  test('@squash review in a review thread uses the payload PR (no extra fetch)', async () => {
    await handleReviewCommentEvent(reviewCommentEvent(s, { body: '@squash review' }, { headSha: SHA2 }))
    expect(h.gh.callsTo('getPullRequest')).toHaveLength(0)
    expect(allReviews()[0]).toMatchObject({ trigger: 'manual', headSha: SHA2 })
  })

  test('a failing remember apologises instead of going silent', async () => {
    h.restore()
    h = installHarness({
      rememberRule: async () => {
        throw new Error('db down')
      },
    })
    await handleIssueCommentEvent(issueCommentEvent(s, { body: '@squash remember x' }))
    expect(firstBody('createIssueComment')).toContain("couldn't save that")
  })

  test("a refused remember posts the rules module's explanation", async () => {
    h.restore()
    h = installHarness({
      rememberRule: async () => {
        throw new AppError('CONFLICT', 'An admin disabled a rule like this one.')
      },
    })
    await handleIssueCommentEvent(issueCommentEvent(s, { body: '@squash remember x' }))
    expect(firstBody('createIssueComment')).toBe('An admin disabled a rule like this one.')
  })
})

describe('review threads', () => {
  test('unknown threads and other actions are no-ops', async () => {
    await handleReviewThreadEvent(threadEvent(s, 'resolved', { nodeId: 'PRRT_x', commentIds: [1] }))
    await handleReviewThreadEvent({
      ...threadEvent(s, 'resolved', { nodeId: 'x', commentIds: [] }),
      action: 'whatever',
    } as never)
  })
})
