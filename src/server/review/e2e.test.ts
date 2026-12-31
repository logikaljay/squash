import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { getDb } from '../db/client'
import { addMember, makeUser } from '../db/fixtures'
import { pullRequests } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { resetEnv } from '../env'
import { type AgentRequest, getEngine, InferenceError } from '../inference/index'
import { resetWorkerForTests, runDueJobs } from '../jobs/worker'
import { writeSettingsOverrides } from '../settings/resolve'
import { handleIssueCommentEvent, handlePullRequestEvent, handleReviewThreadEvent, prInfoFromPayload } from './events'
import { FIRST_LOOK_SYSTEM } from './first-look'
import { registerReviewJobs } from './jobs'
import { PART_RUN } from './parts'
import { COMBINE_SYSTEM } from './prompt'
import { SUMMARY_MARKER } from './render'
import { runReview } from './run'
import type { ReviewOutput } from './schema'
import { cancelReview } from './service'
import { GitFixture } from './testing/git-fixture'
import { type Harness, installHarness } from './testing/harness'
import {
  allFindings,
  allJobs,
  allReviews,
  issueCommentEvent,
  makeJobsDue,
  makeScenario,
  prEvent,
  prObject,
  prRow,
  type Scenario,
  threadEvent,
} from './testing/scenario'

setupTestDb()

let h: Harness
let fx: GitFixture
let s: Scenario

const APP_BASE = [
  'export function total(items: number[]) {',
  '  let sum = 0',
  '  for (const i of items) sum += i',
  '  return sum',
  '}',
  '',
].join('\n')

beforeEach(() => {
  h = installHarness()
  fx = new GitFixture()
  h.remoteUrl = fx.url
  s = makeScenario()
  registerReviewJobs()
})

afterEach(() => {
  resetWorkerForTests()
  h.restore()
  fx.cleanup()
})

const runJobs = async () => {
  await Promise.all(runDueJobs())
}

/** A maintainer comments `@squash review` on PR #1, whose head GitHub reports as `headSha`. */
async function askForReview(headSha: string, login = 'maintainer'): Promise<void> {
  h.gh.pulls.set(1, prInfoFromPayload(prObject(s, { headSha })))
  await handleIssueCommentEvent(issueCommentEvent(s, { body: '@squash review', login }))
}

/** main has src/app.ts; the PR adds a `debugger` and a `console.log`. */
function openPr(): string {
  fx.commit('base', { 'src/app.ts': APP_BASE, 'bun.lock': 'lock v1\n' })
  fx.pushBranch('main')
  fx.checkout('feature', true)
  const head = fx.commit('feature', {
    'src/app.ts': [
      'export function total(items: number[]) {',
      '  let sum = 0',
      '  debugger',
      '  for (const i of items) sum += i',
      '  console.log(sum)',
      '  return sum',
      '}',
      '',
    ].join('\n'),
    'bun.lock': 'lock v2\n',
  })
  fx.publishPr(1)
  return head
}

describe('end to end: webhook → job → published review → incremental push resolves a finding', () => {
  test('the whole lifecycle', async () => {
    const head1 = openPr()

    // ── PR opened ────────────────────────────────────────────────────────────────────────────
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head1 }))
    expect(allReviews()).toHaveLength(1)
    expect(allReviews()[0]).toMatchObject({ status: 'queued', trigger: 'opened', headSha: head1 })
    expect(allJobs()).toHaveLength(1)
    expect(allJobs()[0]).toMatchObject({ kind: 'review.run', dedupeKey: `pr:${prRow()?.id}` })

    await runJobs()

    const r1 = allReviews()[0]
    expect(r1).toMatchObject({
      status: 'completed',
      mode: 'full',
      model: 'mock-1',
      providerKind: 'mock',
      findingsCount: 2,
      outputTokens: 321 * 2, // the first look and the review
      error: null,
    })
    expect(r1?.durationMs).toBeGreaterThanOrEqual(0)
    expect(r1?.riskScore).toBeGreaterThanOrEqual(1)

    // the first look: one call without file tools, on the whole PR's diff
    expect(h.firstLooks).toHaveLength(1)
    expect(h.firstLooks[0]?.workspaceDir).toBeUndefined()
    expect(h.firstLooks[0]?.prompt).toContain('R    3 +   debugger')
    expect(h.firstLooks[0]?.prompt).toContain('- bun.lock (lockfile)')

    // the prompt: diff with line numbers, untrusted fences, lockfile listed but not shown
    const prompt = h.requests[0]?.prompt ?? ''
    expect(prompt).toContain('R    3 +   debugger')
    expect(prompt).toMatch(/<untrusted-pr-[0-9a-f]{8}>\nTitle: Add the thing/)
    expect(prompt).toContain('- bun.lock (lockfile)')
    expect(prompt).not.toContain('lock v2')
    expect(h.requests[0]?.workspaceDir).toContain(r1?.id as string)

    // GitHub: check run → the first look (sticky comment, check run) → review with 2 inline
    // comments → the sticky comment edited in place → check run completed
    const gh = h.gh
    expect(gh.calls.map((c) => c.method)).toEqual([
      'createCheckRun',
      'findBotIssueComment',
      'createIssueComment',
      'updateCheckRun',
      'createReview',
      'listReviewThreads',
      'updateIssueComment',
      'updateCheckRun',
    ])
    const review = gh.reviews[0]
    expect(review?.commitId).toBe(head1)
    const comments = review?.comments.map((id) => gh.reviewComments.get(id)) ?? []
    expect(comments.map((c) => [c?.path, c?.line, c?.side])).toEqual([
      ['src/app.ts', 3, 'RIGHT'],
      ['src/app.ts', 5, 'RIGHT'],
    ])
    expect(comments[0]?.body).toContain('**🟡 Medium** · Leftover `debugger` statement')
    expect(comments[0]?.body).toContain('```suggestion\n\n```') // delete the line
    expect(comments[1]?.body).toContain('**⚪ Low** · Stray `console.log`')

    const f1 = allFindings()
    expect(f1).toHaveLength(2)
    for (const f of f1) {
      expect(f.status).toBe('open')
      expect(f.githubCommentId).not.toBeNull()
      expect(f.githubThreadId).toBe(`PRRT_${f.githubCommentId}`)
      expect(gh.reviewComments.get(f.githubCommentId as number)?.body).toContain(`<!-- squash:finding:${f.id} -->`)
    }

    const summary = [...gh.issueComments.values()]
    expect(summary).toHaveLength(1)
    expect(summary[0]?.body.startsWith(SUMMARY_MARKER)).toBe(true)
    expect(summary[0]?.body).toContain('**Open issues:** 2 (1 medium, 1 low)')
    expect(summary[0]?.body).not.toContain('Review in progress')
    const run1 = gh.checkRuns.get(r1?.checkRunId as number)
    expect(run1).toMatchObject({ headSha: head1, status: 'completed', conclusion: 'neutral' })
    expect(run1?.output.title).toBe('2 open issues (1 medium, 1 low)')
    expect(prRow()).toMatchObject({ lastReviewedSha: head1, summaryCommentId: summary[0]?.id })

    // ── second push: the debugger is removed ─────────────────────────────────────────────────
    const head2 = fx.commit('remove debugger', {
      'src/app.ts': [
        'export function total(items: number[]) {',
        '  let sum = 0',
        '  for (const i of items) sum += i',
        '  console.log(sum)',
        '  return sum',
        '}',
        '',
      ].join('\n'),
    })
    fx.publishPr(1)
    await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head2 }))
    await runJobs()

    const r2 = allReviews()[1]
    expect(r2).toMatchObject({
      status: 'completed',
      mode: 'incremental',
      baseSha: head1,
      trigger: 'push',
      findingsCount: 0,
    })
    // incremental prompt: only the new change, the open findings, and the previous summary
    const prompt2 = h.requests[1]?.prompt ?? ''
    expect(prompt2).toContain('INCREMENTAL review')
    expect(prompt2).toContain('L    3 -   debugger')
    expect(prompt2).not.toContain('R    5 +   console.log')
    for (const f of f1) expect(prompt2).toContain(`id: ${f.id}`)

    const [debuggerF, consoleF] = [
      allFindings().find((f) => f.title.includes('debugger')),
      allFindings().find((f) => f.title.includes('console')),
    ]
    expect(debuggerF).toMatchObject({ status: 'resolved', resolution: 'fixed', resolvedInReviewId: r2?.id })
    expect(consoleF).toMatchObject({ status: 'open', resolution: null })
    expect(allFindings()).toHaveLength(2) // nothing re-reported

    // GitHub: no new review (nothing new), a reply + resolved thread, the sticky edited in place
    expect(gh.reviews).toHaveLength(1)
    const reply = gh.callsTo('replyToReviewComment')[0]?.args[1] as { commentId: number; body: string }
    expect(reply.commentId).toBe(debuggerF?.githubCommentId as number)
    expect(reply.body).toStartWith(`Fixed in \`${head2.slice(0, 7)}\`, resolving.`)
    expect(gh.threads.get(debuggerF?.githubThreadId as string)?.isResolved).toBe(true)
    expect(gh.threads.get(consoleF?.githubThreadId as string)?.isResolved).toBe(false)
    expect(gh.issueComments.size).toBe(1)
    expect([...gh.issueComments.values()][0]?.body).toContain('**Open issues:** 1 (1 low) · **Resolved:** 1')
    expect([...gh.issueComments.values()][0]?.body).toContain(`(incremental since \`${head1.slice(0, 7)}\`)`)
    const run2 = gh.checkRuns.get(r2?.checkRunId as number)
    expect(run2).toMatchObject({ headSha: head2, conclusion: 'neutral' })
    expect(run2?.output.title).toBe('1 open issue (1 low)')
    expect(prRow()?.lastReviewedSha).toBe(head2)

    // ── a human resolves the console.log thread; replaying the webhook changes nothing ──────
    const ev = threadEvent(s, 'resolved', {
      nodeId: consoleF?.githubThreadId as string,
      commentIds: [consoleF?.githubCommentId as number],
    })
    await handleReviewThreadEvent(ev)
    await handleReviewThreadEvent(ev)
    expect(allFindings().find((f) => f.id === consoleF?.id)).toMatchObject({
      status: 'resolved',
      resolution: 'thread_resolved',
    })

    // ── PR merged: pending work stops, reactions sync, learning is handed off ────────────────
    await handlePullRequestEvent(prEvent(s, 'closed', { headSha: head2, state: 'closed', merged: true }))
    expect(prRow()).toMatchObject({ state: 'merged' })
    expect(prRow()?.mergedAt).not.toBeNull()
    await runJobs()
    expect(h.learned).toEqual([prRow()?.id as string])
  })
})

describe('with the real context, inference (mock provider) and rules modules', () => {
  test('a review runs end to end and repo rule files reach the prompt', async () => {
    h.restore()
    const requests: AgentRequest<unknown>[] = []
    h = installHarness(
      {
        // the real getEngine() → mock provider, wrapped only to record the request
        engine: async (providerId) => {
          const real = await getEngine(providerId)
          return {
            kind: real.kind,
            listModels: () => real.listModels(),
            test: (m) => real.test(m),
            run: (req) => {
              requests.push(req as AgentRequest<unknown>)
              return real.run(req)
            },
          }
        },
      },
      ['loadRules', 'repoContext', 'repoContextByGithubId'],
    )
    h.remoteUrl = fx.url
    fx.commit('base', { 'src/app.ts': APP_BASE, '.squash/rules.md': 'Never ship debugger statements.\n' })
    fx.pushBranch('main')
    fx.checkout('feature', true)
    const head = fx.commit('feature', { 'src/app.ts': APP_BASE.replace('  let sum = 0', '  let sum = 0\n  debugger') })
    fx.publishPr(1)
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head }))
    await runJobs()
    const r = allReviews()[0]
    expect(r).toMatchObject({ status: 'completed', providerKind: 'mock', findingsCount: 1 })
    expect(h.gh.reviews[0]?.comments).toHaveLength(1)
    expect(allFindings()[0]).toMatchObject({ path: 'src/app.ts', line: 3, status: 'open' })
    const review = requests.find((q) => q.system !== FIRST_LOOK_SYSTEM)
    expect(review?.prompt).toContain('Never ship debugger statements.')
    expect(review?.prompt).toMatch(/### Rule id: file:/)
    // the first look came first, from the mock provider like the review
    expect(requests[0]?.system).toBe(FIRST_LOOK_SYSTEM)
    expect(requests).toHaveLength(2)
  })
})

describe('supersede and stale results', () => {
  test('a newer push while queued supersedes the queued review; one job runs, for the new head', async () => {
    const head1 = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head1 }))
    const head2 = fx.commit('more', { 'src/b.ts': 'export const b = 1\n' })
    fx.publishPr(1)
    await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head2 }))
    expect(allReviews().map((r) => r.status)).toEqual(['superseded', 'queued'])
    expect(allJobs()).toHaveLength(1)
    await runJobs()
    expect(allReviews().map((r) => r.status)).toEqual(['superseded', 'completed'])
    expect(h.requests).toHaveLength(1)
    expect(h.gh.reviews[0]?.commitId).toBe(head2)
  })

  test('a review that finishes after the head moved posts no findings and says so', async () => {
    const head1 = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head1 }))
    h.engineRun = async (req) => {
      // a push lands while the model is thinking
      getDb()
        .update(pullRequests)
        .set({ headSha: 'f'.repeat(40) })
        .where(eq(pullRequests.number, 1))
        .run()
      return req.mockOutput?.()
    }
    await runJobs()
    const r = allReviews()[0]
    expect(r).toMatchObject({ status: 'superseded' })
    expect(h.gh.reviews).toHaveLength(0)
    // the first look was posted before the head moved: its comment no longer says "in progress"
    expect(h.gh.issueComments.size).toBe(1)
    const sticky = [...h.gh.issueComments.values()][0]?.body ?? ''
    expect(sticky).not.toContain('Review in progress')
    expect(sticky).toContain(`**squash stopped reviewing \`${head1.slice(0, 7)}\`:** a newer review`)
    expect(h.gh.checkRuns.get(r?.checkRunId as number)).toMatchObject({ status: 'completed', conclusion: 'cancelled' })
    expect(allFindings()).toHaveLength(0)
  })

  test('a synchronize event aborts a running review of the old head', async () => {
    const head1 = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head1 }))
    const head2 = fx.commit('more', { 'src/b.ts': 'export const b = 1\n' })
    fx.publishPr(1)
    h.engineRun = async (req) => {
      await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head2 }))
      if (req.signal?.aborted) throw req.signal.reason
      return req.mockOutput?.()
    }
    await runJobs()
    expect(allReviews().map((r) => r.status)).toEqual(['superseded', 'queued'])
    h.engineRun = null
    await runJobs()
    expect(allReviews().map((r) => r.status)).toEqual(['superseded', 'completed'])
  })

  test('closing the PR stops a queued review', async () => {
    const head1 = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head1 }))
    await handlePullRequestEvent(prEvent(s, 'closed', { headSha: head1, state: 'closed' }))
    expect(allReviews()[0]).toMatchObject({ status: 'skipped', skipReason: 'pr_closed' })
    await runJobs()
    expect(h.requests).toHaveLength(0)
    expect(allReviews()[0]?.status).toBe('skipped')
  })
})

describe('failures leave truthful terminal states', () => {
  test('bad credentials fail permanently: row failed, check run closed, job failed', async () => {
    const head1 = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head1 }))
    h.engineRun = async () => {
      throw Object.assign(new Error('401 invalid x-api-key'), { status: 401 })
    }
    await runJobs()
    const r = allReviews()[0]
    expect(r?.status).toBe('failed')
    expect(r?.error).toContain('rejected the credentials')
    expect(h.gh.checkRuns.get(r?.checkRunId as number)).toMatchObject({ status: 'completed', conclusion: 'neutral' })
    expect(h.gh.checkRuns.get(r?.checkRunId as number)?.output.title).toBe('Review failed')
    expect(allJobs()[0]?.status).toBe('failed')
  })

  test('rate limits retry through the job queue, reusing the check run', async () => {
    const head1 = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head1 }))
    let calls = 0
    h.engineRun = async (req) => {
      calls++
      if (calls === 1) throw Object.assign(new Error('429 Too Many Requests'), { status: 429 })
      return req.mockOutput?.()
    }
    await runJobs()
    expect(allReviews()[0]).toMatchObject({ status: 'queued' })
    expect(allReviews()[0]?.error).toContain('rate limiting')
    expect(allJobs()[0]).toMatchObject({ status: 'queued', attempts: 1 })
    const checkRunId = allReviews()[0]?.checkRunId as number
    expect(h.gh.checkRuns.get(checkRunId)?.status).toBe('in_progress')
    makeJobsDue()
    await runJobs()
    expect(allReviews()[0]).toMatchObject({ status: 'completed', error: null, checkRunId })
    expect(h.gh.callsTo('createCheckRun')).toHaveLength(1)
    // the first look is taken once, and the check keeps saying the risk while the retry waits
    expect(h.firstLooks).toHaveLength(1)
    const risk = `${allReviews()[0]?.riskScore}/10`
    expect(h.gh.checkRuns.get(checkRunId)?.history.map((x) => x.title)).toContain(
      `Low risk (${risk}) · reviewing… (retry 1 of 3)`,
    )
    expect(allReviews()[0]?.outputTokens).toBe(321 * 2)
  })

  test("a provider's Retry-After sets when the review job runs again", async () => {
    const head1 = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head1 }))
    h.engineRun = async () => {
      throw new InferenceError('rate_limited', '429 Too Many Requests', { status: 429, retryAfterMs: 120_000 })
    }
    const before = Date.now()
    await runJobs()
    expect(allReviews()[0]).toMatchObject({ status: 'queued' })
    const job = allJobs()[0]
    expect(job).toMatchObject({ status: 'queued', attempts: 1 })
    expect(job?.runAt.getTime()).toBeGreaterThanOrEqual(before + 120_000)
    expect(job?.runAt.getTime()).toBeLessThanOrEqual(Date.now() + 120_000)
  })

  test('the model disappearing between event and job is a visible skip', async () => {
    const head1 = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head1 }))
    writeSettingsOverrides({ teamId: s.team.id, scope: 'team', scopeId: s.team.id, patch: { model: null } })
    await runJobs()
    expect(allReviews()[0]).toMatchObject({ status: 'skipped', skipReason: 'no_model' })
  })

  test('nothing reviewable (only a lockfile changed) completes as a skip and advances lastReviewedSha', async () => {
    fx.commit('base', { 'src/app.ts': APP_BASE, 'bun.lock': 'v1\n' })
    fx.pushBranch('main')
    fx.checkout('feature', true)
    const head = fx.commit('bump', { 'bun.lock': 'v2\n' })
    fx.publishPr(1)
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head }))
    await runJobs()
    expect(allReviews()[0]).toMatchObject({ status: 'skipped', skipReason: 'no_changes' })
    expect(prRow()?.lastReviewedSha).toBe(head)
    expect(h.requests).toHaveLength(0)
    expect(h.gh.checkRuns.get(allReviews()[0]?.checkRunId as number)).toMatchObject({ conclusion: 'success' })
  })

  test('findings that cannot be anchored go in the body; a model answer with bogus ids is filtered', async () => {
    const head1 = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head1 }))
    h.engineRun = async () =>
      ({
        summary: 'x',
        risk: { score: 4, rationale: 'y' },
        findings: [
          {
            path: 'src/elsewhere.ts',
            line: 99,
            side: 'RIGHT',
            severity: 'high',
            category: 'api-contract',
            title: 'Callers still pass a string',
            body: 'b',
            confidence: 0.9,
          },
        ],
        resolved: [{ findingId: 'fnd_doesnotexist', reason: 'x' }],
      }) satisfies ReviewOutput
    await runJobs()
    expect(h.gh.reviews[0]?.comments).toHaveLength(0)
    expect(h.gh.reviews[0]?.body).toContain('Callers still pass a string')
    expect(allFindings()[0]).toMatchObject({ githubCommentId: null, path: 'src/elsewhere.ts' })
  })
})

// ── large pull requests: reviewed in parts ─────────────────────────────────────────────────────

/** `n` lines of code, with `plant` (if any) as line `at`. */
function code(prefix: string, n: number, plant?: { at: number; line: string }): string {
  return `${Array.from({ length: n }, (_, i) =>
    plant && i + 1 === plant.at ? plant.line : `export const ${prefix}_${i} = ${i}`,
  ).join('\n')}\n`
}

/**
 * 3,500 reviewable lines in three directories (split into two parts: src/zones/ and
 * src/{common,rates}/), one planted defect per directory, plus a lockfile and a router-generated
 * route tree that are never shown to the model.
 */
function largeFiles(): Record<string, string> {
  const files: Record<string, string> = {}
  for (let i = 0; i < 4; i++)
    files[`src/zones/z${i}.ts`] = code(`z${i}`, 400, i === 1 ? { at: 10, line: '  debugger' } : undefined)
  for (let i = 0; i < 4; i++)
    files[`src/rates/r${i}.ts`] = code(`r${i}`, 400, i === 2 ? { at: 20, line: '  console.log(rate)' } : undefined)
  files['src/common/c.ts'] = code('c', 300, { at: 5, line: 'export const parse = (s: string) => eval(s)' })
  files['src/routeTree.gen.ts'] = `// This file was automatically generated by TanStack Router.\n${code('route', 700)}`
  files['bun.lock'] = 'lock v2\n'
  return files
}

function openLargePr(): string {
  fx.commit('base', { 'src/app.ts': APP_BASE, 'bun.lock': 'lock v1\n' })
  fx.pushBranch('main')
  fx.checkout('feature', true)
  const head = fx.commit('big feature', largeFiles())
  fx.publishPr(1)
  return head
}

const partOf = (req: { prompt: string }) =>
  /You are reviewing part (\d+) of (\d+)/.exec(req.prompt)?.slice(1).map(Number)
const isZonesPart = (req: { prompt: string }) => req.prompt.includes('### src/zones/')

describe('a large pull request is reviewed in parts', () => {
  test('one review, one sticky comment, one check run; findings from every part; "reviewed in 2 parts"', async () => {
    const head = openLargePr()
    await askForReview(head)
    await runJobs()

    // three model calls: two parts, then one call combining their summaries
    expect(h.requests).toHaveLength(3)
    const partReqs = h.requests.filter((r) => partOf(r))
    expect(partReqs.map((r) => partOf(r)?.join('/')).sort()).toEqual(['1/2', '2/2'])
    const zones = partReqs.find(isZonesPart)
    const rest = partReqs.find((r) => !isZonesPart(r))
    // each part sees only its own diff, the whole map, and what was left out
    expect(zones?.prompt).toContain('### src/zones/z1.ts [added]')
    expect(zones?.prompt).not.toContain('### src/rates/')
    expect(rest?.prompt).toContain('### src/rates/r2.ts [added]')
    expect(rest?.prompt).toContain('### src/common/c.ts [added]')
    expect(rest?.prompt).not.toContain('### src/zones/')
    for (const r of partReqs) {
      expect(r.prompt).toContain('## Map of the whole pull request')
      expect(r.prompt).toContain('← your part')
      expect(r.prompt).toContain('  - src/zones/z0.ts (+400 −0)')
      expect(r.prompt).toContain('  - src/rates/r0.ts (+400 −0)')
      expect(r.prompt).toContain('- src/routeTree.gen.ts (generated)')
      expect(r.prompt).toContain('- bun.lock (lockfile)')
      expect(r.prompt).toContain('Report findings only on files in your part')
      expect(r.workspaceDir).toBe(partReqs[0]?.workspaceDir as string)
      // parts queue behind calls someone is waiting on (Codex runs one at a time)
      expect(r.background).toBe(true)
    }
    const combine = h.requests[2]
    expect(combine?.background).toBeUndefined()
    expect(h.firstLooks[0]?.background).toBeUndefined()
    expect(combine?.system).toBe(COMBINE_SYSTEM)
    expect(combine?.workspaceDir).toBeUndefined()
    expect(combine?.prompt).toContain('### Part 1: src/ (common/, rates/) (5 files, 1,900 changed lines)')
    expect(combine?.prompt).toContain('### Part 2: src/zones/ (4 files, 1,600 changed lines)')

    const r = allReviews()[0]
    expect(r).toMatchObject({ status: 'completed', mode: 'full', findingsCount: 3, error: null })
    // tokens and cost across every call (the first look included); duration on the one row
    expect(h.firstLooks).toHaveLength(1)
    const expectedInput = [...h.firstLooks, ...h.requests].reduce((n, q) => n + Math.ceil(q.prompt.length / 4), 0)
    expect(r?.inputTokens).toBe(expectedInput)
    expect(r?.outputTokens).toBe(321 * 4)
    // a large diff is cut to fit the first look; the file list stays complete
    expect(h.firstLooks[0]?.prompt).toContain('The diff above is cut to fit')
    expect(h.firstLooks[0]?.prompt).toContain('- src/zones/z3.ts [added] (+400 −0)')
    // and the combining call is told what is already posted
    expect(combine?.prompt).toContain('## Summary and risk already posted')
    expect(r?.costUsd).toBeNull()
    expect(r?.durationMs).toBeGreaterThanOrEqual(0)
    expect(r?.summary).toContain('across `src/ (common/, rates/)`, `src/zones/`')
    expect(r?.riskScore).toBeGreaterThanOrEqual(1)

    // GitHub: one check run, one review carrying findings from both parts, one sticky comment
    const gh = h.gh
    expect(gh.callsTo('createCheckRun')).toHaveLength(1)
    expect(gh.reviews).toHaveLength(1)
    const comments = gh.reviews[0]?.comments.map((id) => gh.reviewComments.get(id)) ?? []
    expect(comments.map((c) => [c?.path, c?.line]).sort()).toEqual([
      ['src/common/c.ts', 5],
      ['src/rates/r2.ts', 20],
      ['src/zones/z1.ts', 10],
    ])
    expect(gh.reviews[0]?.body).toContain('in 2 parts')
    expect(gh.issueComments.size).toBe(1)
    const sticky = [...gh.issueComments.values()][0]?.body ?? ''
    expect(sticky).toContain(`Last reviewed \`${head.slice(0, 7)}\` in 2 parts`)
    expect(sticky).toContain('**Open issues:** 3 (1 high, 1 medium, 1 low)')
    expect(sticky).not.toContain('Partly reviewed')
    const run = gh.checkRuns.get(r?.checkRunId as number)
    expect(run).toMatchObject({ status: 'completed', conclusion: 'neutral' })
    expect(run?.output.title).toBe('3 open issues (1 high, 1 medium, 1 low)')
    expect(run?.output.summary).toStartWith(
      'Reviewed in 2 parts (9 files, 3,500 changed lines). Not sent to the model: 1 lockfile and 1 generated file.',
    )
    expect(run?.history.map((x) => x.title)).toContain('High risk (7/10) · reviewing… (0 of 2 parts done)')
    expect(run?.history.at(-1)?.status).toBe('completed')
    expect(prRow()?.lastReviewedSha).toBe(head)
  })

  test('one part that cannot be reviewed: published, and every comment says which files were not reviewed', async () => {
    const head = openLargePr()
    await askForReview(head)
    h.engineRun = async (req) => {
      if (isZonesPart(req)) throw new InferenceError('refused', 'The model declined this request')
      return req.mockOutput?.()
    }
    await runJobs()
    const r = allReviews()[0]
    expect(r).toMatchObject({ status: 'completed', findingsCount: 2 })
    expect(r?.error).toStartWith('Partly reviewed: 1 of 2 parts could not be reviewed (part 2, src/zones/:')
    expect(
      allFindings()
        .map((f) => f.path)
        .sort(),
    ).toEqual(['src/common/c.ts', 'src/rates/r2.ts'])
    const sticky = [...h.gh.issueComments.values()][0]?.body ?? ''
    expect(sticky).toContain(
      '**Partly reviewed.** squash reviewed this PR in 2 parts, but one part (4 files, 1,600 changed lines)',
    )
    expect(sticky).toContain('`src/zones/z0.ts`, `src/zones/z1.ts`, `src/zones/z2.ts`, `src/zones/z3.ts`')
    expect(sticky).toContain('The model declined to review this change')
    const run = h.gh.checkRuns.get(r?.checkRunId as number)
    expect(run).toMatchObject({ conclusion: 'neutral' })
    expect(run?.output.title).toBe('Partly reviewed: 2 open issues (1 high, 1 low)')
    expect(h.gh.reviews[0]?.body).toContain('1 not reviewed')
    // not marked reviewed: the next review covers the missing part again
    expect(prRow()?.lastReviewedSha).toBeNull()
  })

  test('when most of the change could not be reviewed, nothing is published and the job retries as a whole', async () => {
    const saved = [...PART_RUN.backoffMs]
    PART_RUN.backoffMs.splice(0, saved.length, 1, 1)
    try {
      const head = openLargePr()
      await askForReview(head)
      let attempts = 0
      h.engineRun = async (req) => {
        if (partOf(req) && !isZonesPart(req)) {
          attempts++
          throw new InferenceError('unavailable', '503 overloaded')
        }
        return req.mockOutput?.()
      }
      await runJobs()
      expect(attempts).toBe(PART_RUN.maxAttempts) // retried in process first
      const r = allReviews()[0]
      expect(r?.status).toBe('queued')
      expect(r?.error).toContain('1 of 2 parts could not be reviewed')
      expect(allJobs()[0]).toMatchObject({ status: 'queued', attempts: 1 })
      expect(h.gh.reviews).toHaveLength(0)
      // only the first look is on the PR, and it still says the review is running (it will retry)
      expect(h.gh.issueComments.size).toBe(1)
      expect([...h.gh.issueComments.values()][0]?.body).toContain('**Review in progress**')
      // the retry succeeds: one review, one check run
      h.engineRun = null
      makeJobsDue()
      await runJobs()
      expect(allReviews()[0]).toMatchObject({ status: 'completed', error: null, findingsCount: 3 })
      expect(h.gh.callsTo('createCheckRun')).toHaveLength(1)
      expect(h.gh.reviews).toHaveLength(1)
    } finally {
      PART_RUN.backoffMs.splice(0, PART_RUN.backoffMs.length, ...saved)
    }
  })

  test('bad credentials in any part fail the whole review at once', async () => {
    const head = openLargePr()
    await askForReview(head)
    h.engineRun = async (req) => {
      if (isZonesPart(req)) throw Object.assign(new Error('401 invalid x-api-key'), { status: 401 })
      if (req.signal && !req.signal.aborted) await new Promise((r) => req.signal?.addEventListener('abort', r))
      throw req.signal?.reason
    }
    await runJobs()
    const r = allReviews()[0]
    expect(r?.status).toBe('failed')
    expect(r?.error).toContain('rejected the credentials')
    expect(h.gh.reviews).toHaveLength(0)
    expect(h.gh.checkRuns.get(r?.checkRunId as number)?.output.title).toBe('Review failed')
    expect(allJobs()[0]?.status).toBe('failed')
  })

  test('over the configured automatic ceiling (SQUASH_REVIEW_LARGE_PRS=auto): skipped with a note that says so and how big the PR is', async () => {
    process.env.SQUASH_REVIEW_MAX_LINES = '1000'
    process.env.SQUASH_REVIEW_LARGE_PRS = 'auto'
    resetEnv()
    try {
      const head = openLargePr()
      await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head }))
      await runJobs()
      expect(h.requests).toHaveLength(0)
      expect(h.firstLooks).toHaveLength(0) // over the limit: not even a first look
      const r = allReviews()[0]
      expect(r).toMatchObject({ status: 'skipped', skipReason: 'diff_too_large' })
      const sticky = [...h.gh.issueComments.values()][0]?.body ?? ''
      expect(sticky).toContain("over this instance's review limit")
      expect(sticky).toContain('It changes 3,500 lines in 9 files')
      expect(sticky).toContain('reviews up to 1,000 changed lines automatically')
      expect(sticky).toContain('`SQUASH_REVIEW_MAX_LINES`')
      expect(sticky).toContain('`@squash review` (up to 100,000 changed lines)')
      const run = h.gh.checkRuns.get(r?.checkRunId as number)
      expect(run).toMatchObject({ conclusion: 'skipped' })
      expect(run?.output.title).toBe('Over the review limit (3,500 of 1,000 lines)')
    } finally {
      delete process.env.SQUASH_REVIEW_MAX_LINES
      delete process.env.SQUASH_REVIEW_LARGE_PRS
      resetEnv()
    }
  })

  test('a large PR that even an explicit request could not review says so instead of inviting one', async () => {
    process.env.SQUASH_REVIEW_MAX_LINES_MANUAL = '1000'
    process.env.SQUASH_REVIEW_MAX_LINES = '1000'
    resetEnv()
    try {
      const head = openLargePr()
      await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head }))
      await runJobs()
      expect(h.requests).toHaveLength(0)
      expect(allReviews()[0]).toMatchObject({ status: 'skipped', skipReason: 'diff_too_large' })
      const sticky = [...h.gh.issueComments.values()][0]?.body ?? ''
      expect(sticky).toContain('reviews up to 1,000 changed lines when a maintainer asks')
      expect(sticky).not.toContain('only when asked')
    } finally {
      delete process.env.SQUASH_REVIEW_MAX_LINES_MANUAL
      delete process.env.SQUASH_REVIEW_MAX_LINES
      resetEnv()
    }
  })
})

// ── large pull requests are reviewed on request ────────────────────────────────────────────────

const sticky = () => [...h.gh.issueComments.values()][0]?.body ?? ''
const LARGE_NOTICE = '**squash reviews large pull requests only when asked.**'

describe('the long lane', () => {
  /** A stand-in for `JobContext.enterLongLane` that waits, and records what was on GitHub meanwhile. */
  function waitingLane() {
    const seen: { calls: number; title?: string; partsSoFar?: number } = { calls: 0 }
    const enterLongLane = async (options?: { signal?: AbortSignal; onWait?: () => void }) => {
      seen.calls++
      options?.onWait?.()
      await Bun.sleep(20) // the check run update is chained, not awaited
      const review = allReviews()[0]
      seen.title = h.gh.checkRuns.get(review?.checkRunId as number)?.output.title
      seen.partsSoFar = h.requests.filter((r) => partOf(r)).length
    }
    return { seen, enterLongLane }
  }

  test('a review in parts waits for its turn before any part, and its check run says why', async () => {
    const head = openLargePr()
    await askForReview(head)
    const lane = waitingLane()
    await runReview(allReviews()[0]?.id as string, { enterLongLane: lane.enterLongLane })
    expect(lane.seen.calls).toBe(1)
    expect(lane.seen.partsSoFar).toBe(0)
    expect(lane.seen.title).toEndWith('waiting for another large review')
    // once its turn came, the parts ran and the review was published
    expect(h.requests.filter((r) => partOf(r))).toHaveLength(2)
    expect(allReviews()[0]).toMatchObject({ status: 'completed', headSha: head })
  })

  test('a single-pass review never enters it', async () => {
    const head = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head }))
    const lane = waitingLane()
    await runReview(allReviews()[0]?.id as string, { enterLongLane: lane.enterLongLane })
    expect(lane.seen.calls).toBe(0)
    expect(allReviews()[0]).toMatchObject({ status: 'completed', headSha: head })
    expect(h.requests.every((r) => r.background === undefined)).toBe(true)
  })
})

describe('large pull requests wait for an explicit request', () => {
  test('opened and pushed to: held back once, one refreshed row, only a first look, nothing repeated', async () => {
    const head1 = openLargePr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head1 }))
    await runJobs()

    // no review went to the model: the decision cost a fetch, a diff and the first look
    expect(h.requests).toHaveLength(0)
    expect(h.firstLooks).toHaveLength(1)
    expect(allReviews()).toHaveLength(1)
    const r1 = allReviews()[0]
    expect(r1).toMatchObject({
      status: 'skipped',
      skipReason: 'large_pr',
      trigger: 'opened',
      headSha: head1,
      model: 'mock-1',
      riskScore: 7,
      outputTokens: 321,
      error: '3,500 changed lines in 9 files: 2 parts.',
    })
    expect(r1?.summary).toContain('First look by the mock provider')
    // the check on that commit says so, and what the first look found
    const run1 = h.gh.checkRuns.get(r1?.checkRunId as number)
    expect(run1).toMatchObject({ headSha: head1, status: 'completed', conclusion: 'skipped' })
    expect(run1?.output.title).toBe('Not reviewed automatically: large PR (3,500 lines, 2 parts)')
    expect(run1?.output.summary).toStartWith('**High risk** (7/10).')
    // the sticky comment, worded for the author: the notice, then the risk and summary
    expect(h.gh.issueComments.size).toBe(1)
    expect(sticky()).toContain('**High risk** (7/10).')
    expect(sticky()).toContain(r1?.summary as string)
    expect(sticky()).not.toContain('Review in progress')
    expect(sticky().indexOf(LARGE_NOTICE)).toBeLessThan(sticky().indexOf('**High risk**'))
    expect(sticky()).toContain(LARGE_NOTICE)
    expect(sticky()).toContain(
      "This one changes 3,500 lines in 9 files that squash reviews (lockfiles, generated, vendored and deleted files don't count), which takes 2 parts, so it isn't reviewed automatically when it's opened or pushed to. When it's ready for review, comment `@squash review`.",
    )
    expect(h.gh.reviews).toHaveLength(0)

    // a push that keeps it large: the same row follows the PR; the comment is edited, not re-posted
    const head2 = fx.commit('more', { 'src/zones/z0.ts': code('z0', 420) })
    fx.publishPr(1)
    await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head2 }))
    await runJobs()
    expect(h.requests).toHaveLength(0)
    expect(h.firstLooks).toHaveLength(2)
    // the second first look was given the first one to update
    expect(h.firstLooks[1]?.prompt).toContain('## Previous summary and risk')
    expect(allReviews()).toHaveLength(1)
    expect(allReviews()[0]).toMatchObject({ id: r1?.id, skipReason: 'large_pr', trigger: 'push', headSha: head2 })
    // the one row says what the PR's first looks cost together
    expect(allReviews()[0]?.outputTokens).toBe(321 * 2)
    expect(allReviews()[0]?.summary).toContain('+3520 −0')
    const run2 = h.gh.checkRuns.get(allReviews()[0]?.checkRunId as number)
    expect(run2).toMatchObject({ headSha: head2, conclusion: 'skipped' })
    // the check of the new commit points at the row that stayed
    expect(run2?.detailsUrl).toContain(`/reviews/${r1?.id}`)
    expect(h.gh.callsTo('createIssueComment')).toHaveLength(1)
    expect(h.gh.issueComments.size).toBe(1)
    expect(sticky()).toContain('3,520 lines in 9 files')
    expect(sticky().split(LARGE_NOTICE)).toHaveLength(2) // one notice, not two

    // a push that changes nothing squash reviews the size of: no edit at all
    const edits = h.gh.callsTo('updateIssueComment').length
    const head3 = fx.commit('lockfile', { 'bun.lock': 'lock v3\n' })
    fx.publishPr(1)
    await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head3 }))
    await runJobs()
    expect(h.gh.callsTo('updateIssueComment')).toHaveLength(edits)
    expect(allReviews()).toHaveLength(1)
    expect(h.requests).toHaveLength(0)
  })

  test('at, under and over the line: one part is reviewed automatically, two parts wait', async () => {
    // exactly one part's worth (2,500 changed lines) is an ordinary review
    fx.commit('base', { 'src/app.ts': APP_BASE })
    fx.pushBranch('main')
    fx.checkout('feature', true)
    const at = fx.commit('at the line', { 'src/one.ts': code('one', 2_500) })
    fx.publishPr(1)
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: at }))
    await runJobs()
    expect(allReviews()[0]).toMatchObject({ status: 'completed' })
    expect(h.requests).toHaveLength(1)
    expect(h.requests[0]?.prompt).not.toContain('You are reviewing part')

    // one line more makes the PR two parts: a push to it is held back, however small the push
    const over = fx.commit('one more line', { 'src/one.ts': code('one', 2_501) })
    fx.publishPr(1)
    await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: over }))
    await runJobs()
    expect(h.requests).toHaveLength(1)
    expect(allReviews()[1]).toMatchObject({ status: 'skipped', skipReason: 'large_pr', headSha: over })
    // it was reviewed before, so the notice says asking again is incremental, and how big that is
    expect(sticky()).toContain(
      `squash has reviewed it up to \`${at.slice(0, 7)}\` before, so that reviews only what changed since (1 line).`,
    )

    // shrinking back under the line: the next push is reviewed automatically again
    const under = fx.commit('smaller', {
      'src/one.ts': code('one', 2_000, { at: 1, line: 'export const first = 1' }),
    })
    fx.publishPr(1)
    await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: under }))
    await runJobs()
    expect(h.requests).toHaveLength(2)
    expect(allReviews().at(-1)).toMatchObject({ status: 'completed', headSha: under, trigger: 'push' })
  })

  test('with an earlier review on the PR: the first look of the large PR replaces its summary', async () => {
    const head1 = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head1 }))
    await runJobs()
    const summary = allReviews()[0]?.summary as string
    expect(sticky()).toContain(summary)

    const head2 = fx.commit('big push', largeFiles())
    fx.publishPr(1)
    await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head2 }))
    await runJobs()
    const held = allReviews()[1]
    expect(held).toMatchObject({ status: 'skipped', skipReason: 'large_pr' })
    expect(h.requests).toHaveLength(1)
    const after = sticky()
    expect(h.gh.issueComments.size).toBe(1)
    expect(after).toContain(LARGE_NOTICE)
    expect(after).toContain(`squash has reviewed it up to \`${head1.slice(0, 7)}\` before`)
    expect(after).toContain(held?.summary as string) // the PR as it is now
    expect(after).not.toContain(summary)
    expect(after).toContain('**High risk** (7/10).')
    expect(after).toContain('**Open issues:** 2 (1 medium, 1 low)') // from the earlier review
    expect(after.indexOf(LARGE_NOTICE)).toBeLessThan(after.indexOf('**High risk**'))
  })

  test('with an earlier summary on the PR and no first look: the summary is kept and the notice added', async () => {
    const head1 = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head1 }))
    await runJobs()
    const before = sticky()
    expect(before).toContain('**Open issues:** 2 (1 medium, 1 low)')
    const summary = allReviews()[0]?.summary as string
    expect(before).toContain(summary)

    h.firstLookRun = async () => {
      throw new InferenceError('unavailable', '503 overloaded')
    }
    const head2 = fx.commit('big push', largeFiles())
    fx.publishPr(1)
    await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head2 }))
    await runJobs()
    expect(allReviews()[1]).toMatchObject({ status: 'skipped', skipReason: 'large_pr', model: null, summary: null })
    expect(h.requests).toHaveLength(1)
    const after = sticky()
    expect(h.gh.issueComments.size).toBe(1)
    expect(after.startsWith(SUMMARY_MARKER)).toBe(true)
    expect(after).toContain(LARGE_NOTICE)
    expect(after).toContain(summary) // the earlier summary stays
    expect(after).toContain('**Open issues:** 2 (1 medium, 1 low)')
    expect(after).toContain(`Last reviewed \`${head1.slice(0, 7)}\``)
    expect(after.indexOf(LARGE_NOTICE)).toBeLessThan(after.indexOf(summary))
  })

  test('@squash review reviews it in parts; asking again later is incremental', async () => {
    const head1 = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head1 }))
    await runJobs()
    expect(allReviews()[0]).toMatchObject({ status: 'completed', findingsCount: 2 })
    const debuggerF = allFindings().find((f) => f.title.includes('debugger'))
    const head2 = fx.commit('big push', { ...largeFiles(), 'src/app.ts': APP_BASE })
    fx.publishPr(1)
    await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head2 }))
    await runJobs()
    expect(allReviews()[1]).toMatchObject({ status: 'skipped', skipReason: 'large_pr' })
    expect(h.requests).toHaveLength(1)

    await askForReview(head2)
    await runJobs()
    const r2 = allReviews()[2]
    expect(r2).toMatchObject({
      status: 'completed',
      trigger: 'manual',
      requestedBy: 'maintainer',
      mode: 'incremental',
      baseSha: head1,
      findingsCount: 3,
    })
    const reqs = h.requests.slice(1)
    expect(reqs.filter((r) => partOf(r))).toHaveLength(2)
    for (const r of reqs.filter((q) => partOf(q))) expect(r.prompt).toContain('INCREMENTAL review')
    // the earlier findings were shown to a part, and the fixed one is resolved
    expect(reqs.filter((r) => r.prompt.includes(`id: ${debuggerF?.id}`))).toHaveLength(1)
    expect(allFindings().find((f) => f.id === debuggerF?.id)).toMatchObject({ status: 'resolved', resolution: 'fixed' })
    const combine = reqs.find((q) => q.system === COMBINE_SYSTEM)
    expect(combine?.prompt).toContain('INCREMENTAL')
    expect(combine?.prompt).toContain('Previous summary of the whole pull request')
    // the review replaced the notice
    expect(sticky()).toContain('in 2 parts (incremental since')
    expect(sticky()).not.toContain(LARGE_NOTICE)
    expect(prRow()?.lastReviewedSha).toBe(head2)

    // a small push afterwards: still a large PR, so held back, and asking again costs only that push
    const head3 = fx.commit('small fix', { 'src/rates/r0.ts': code('r0', 401) })
    fx.publishPr(1)
    await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head3 }))
    await runJobs()
    expect(allReviews()[3]).toMatchObject({ status: 'skipped', skipReason: 'large_pr', headSha: head3 })
    expect(sticky()).toContain(
      `up to \`${head2.slice(0, 7)}\` before, so that reviews only what changed since (1 line).`,
    )
    const calls = h.requests.length
    await askForReview(head3)
    await runJobs()
    expect(allReviews()[4]).toMatchObject({ status: 'completed', mode: 'incremental', baseSha: head2 })
    expect(h.requests.length - calls).toBe(1) // one part: the increment, not the PR
  })

  test('@squash review while the automatic review is still queued makes it explicit instead of holding it back', async () => {
    const head = openLargePr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head }))
    await askForReview(head)
    expect(allReviews()).toHaveLength(1)
    expect(allReviews()[0]).toMatchObject({ status: 'queued', trigger: 'manual', requestedBy: 'maintainer' })
    await runJobs()
    expect(allReviews()[0]).toMatchObject({ status: 'completed', findingsCount: 3 })
    expect(h.requests.filter((r) => partOf(r))).toHaveLength(2)
  })

  test('SQUASH_REVIEW_LARGE_PRS=auto restores automatic reviews of large PRs', async () => {
    process.env.SQUASH_REVIEW_LARGE_PRS = 'auto'
    resetEnv()
    try {
      const head = openLargePr()
      await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head }))
      await runJobs()
      expect(allReviews()[0]).toMatchObject({ status: 'completed', trigger: 'opened', findingsCount: 3 })
      expect(h.requests.filter((r) => partOf(r))).toHaveLength(2)
    } finally {
      delete process.env.SQUASH_REVIEW_LARGE_PRS
      resetEnv()
    }
  })
})

// ── a push never restarts or wastes a large review ─────────────────────────────────────────────

describe('a running review in parts finishes on its own commit', () => {
  /**
   * `@squash review` on the large PR, then `during` runs while the first part is with the model (and
   * any job it queued runs then too, while the large review is still going).
   */
  async function reviewWith(head: string, during: () => Promise<void>): Promise<void> {
    await askForReview(head)
    let fired = false
    h.engineRun = async (req) => {
      if (!fired && partOf(req)) {
        fired = true
        await during()
        await runJobs()
      }
      if (req.signal?.aborted) throw req.signal.reason
      return req.mockOutput?.()
    }
    await runJobs()
    h.engineRun = null
  }

  test('a push mid-way: not aborted, published on the reviewed commit, and the newer commit is held back', async () => {
    const head1 = openLargePr()
    let head2 = ''
    await reviewWith(head1, async () => {
      head2 = fx.commit('more', { 'src/b.ts': 'export const b = 1\n' })
      fx.publishPr(1)
      await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head2 }))
    })
    const [large, held] = allReviews()
    // the large review completed on head1: every part ran once, nothing restarted
    expect(large).toMatchObject({ status: 'completed', headSha: head1, trigger: 'manual', findingsCount: 3 })
    expect(h.requests.filter((r) => partOf(r))).toHaveLength(2)
    expect(h.requests.filter((r) => r.system === COMBINE_SYSTEM)).toHaveLength(1)
    // the push was held back while it ran, without a model call or a fetch of its own
    expect(held).toMatchObject({
      status: 'skipped',
      skipReason: 'large_review_running',
      headSha: head2,
      trigger: 'push',
    })
    expect(held?.error).toBe(
      `squash was still reviewing \`${head1.slice(0, 7)}\` (2 parts) when this commit was pushed.`,
    )
    const heldRun = h.gh.checkRuns.get(held?.checkRunId as number)
    expect(heldRun).toMatchObject({ headSha: head2, conclusion: 'skipped' })
    expect(heldRun?.output.title).toBe('Not reviewed: an earlier commit was still being reviewed')
    expect(heldRun?.output.summary).toContain(`squash was reviewing \`${head1.slice(0, 7)}\` (2 parts)`)

    // GitHub: the review is on head1, inline, and says it is not the latest commit
    expect(h.gh.reviews).toHaveLength(1)
    const review = h.gh.reviews[0]
    expect(review?.commitId).toBe(head1)
    expect(review?.comments).toHaveLength(3)
    expect(review?.body).toContain(`**This review covers \`${head1.slice(0, 7)}\`, not the latest commit.**`)
    expect(review?.body).toContain(`Reviewed \`${head1.slice(0, 7)}\` in 2 parts, not the latest commit`)
    // the sticky comment: the review's notice replaced the "still reviewing" one
    expect(h.gh.issueComments.size).toBe(1)
    expect(sticky()).toContain(
      `**This review covers \`${head1.slice(0, 7)}\`, not the latest commit.** New commits were pushed while squash was reviewing this pull request (it is now at \`${head2.slice(0, 7)}\`). squash finished the review it had started instead of starting again, so the newer commits are not covered. To have them reviewed, comment \`@squash review\`: squash then reviews only what changed since \`${head1.slice(0, 7)}\`.`,
    )
    expect(sticky()).not.toContain('is still reviewing')
    // the check run of the reviewed commit
    const run = h.gh.checkRuns.get(large?.checkRunId as number)
    expect(run).toMatchObject({ headSha: head1, status: 'completed', conclusion: 'neutral' })
    expect(run?.output.summary).toStartWith(`**This review covers \`${head1.slice(0, 7)}\`, not the latest commit.**`)
    // recorded as the last reviewed commit
    expect(prRow()?.lastReviewedSha).toBe(head1)

    // a later explicit request is incremental from it, and costs what the push costs
    const calls = h.requests.length
    await askForReview(head2)
    await runJobs()
    expect(allReviews()[2]).toMatchObject({ status: 'completed', mode: 'incremental', baseSha: head1, headSha: head2 })
    expect(h.requests.length - calls).toBe(1)
    expect(h.gh.reviews).toHaveLength(1) // nothing new to flag in that push
    expect(sticky()).not.toContain('not the latest commit')

    // a further push: the PR is still large, so it waits again
    const head3 = fx.commit('again', { 'src/b.ts': 'export const b = 2\n' })
    fx.publishPr(1)
    await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head3 }))
    await runJobs()
    expect(allReviews().at(-1)).toMatchObject({ status: 'skipped', skipReason: 'large_pr', headSha: head3 })
    expect(h.requests.length - calls).toBe(1)
  })

  test('the "still reviewing" notice goes on the sticky comment while it runs', async () => {
    const head1 = openLargePr()
    let during = ''
    await reviewWith(head1, async () => {
      const head2 = fx.commit('more', { 'src/b.ts': 'export const b = 1\n' })
      fx.publishPr(1)
      await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head2 }))
      await runJobs()
      during = sticky()
    })
    expect(during).toContain(`**squash is still reviewing \`${head1.slice(0, 7)}\`.**`)
    expect(during).toContain('in 2 parts')
    expect(during).not.toContain('comment `@squash review`') // it doesn't invite a second review
  })

  test('a force-push that removes the reviewed commit: findings go in the review body, which says so', async () => {
    const head1 = openLargePr()
    let head2 = ''
    await reviewWith(head1, async () => {
      fx.checkout('main')
      fx.checkout('rewrite', true)
      head2 = fx.commit('rewritten', { 'src/zones/z9.ts': code('z9', 10) })
      fx.publishPr(1)
      await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head2 }))
    })
    const large = allReviews()[0]
    expect(large).toMatchObject({ status: 'completed', headSha: head1, findingsCount: 3 })
    expect(h.gh.reviews).toHaveLength(1)
    const review = h.gh.reviews[0]
    // no lines to comment on: attached to the PR's head, everything in the body
    expect(review?.commitId).toBeNull()
    expect(review?.comments).toHaveLength(0)
    expect(review?.body).toContain(
      `**This review covers \`${head1.slice(0, 7)}\`, which is no longer part of this pull request.**`,
    )
    expect(review?.body).toContain(
      `\`${head1.slice(0, 7)}\` is no longer part of this pull request, so these can't go on its lines:`,
    )
    expect(review?.body).toContain('Leftover `debugger` statement')
    expect(allFindings().every((f) => f.githubCommentId === null)).toBe(true)
    expect(sticky()).toContain('To review the pull request as it is now, comment `@squash review`.')
    // a later request can't be incremental from a commit that is gone: it is a full review
    await askForReview(head2)
    await runJobs()
    expect(allReviews().at(-1)).toMatchObject({ status: 'completed', mode: 'full', headSha: head2 })
  })

  test('GitHub refusing the reviewed commit falls back to a body-only review on the PR head', async () => {
    const head1 = openLargePr()
    let head2 = ''
    h.gh.prCommits.set(1, new Set()) // GitHub knows no commit: every review with a commit_id is a 422
    await reviewWith(head1, async () => {
      head2 = fx.commit('more', { 'src/b.ts': 'export const b = 1\n' })
      fx.publishPr(1)
      await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head2 }))
    })
    expect(allReviews()[0]).toMatchObject({ status: 'completed', findingsCount: 3 })
    expect(h.gh.callsTo('createReview').map((c) => (c.args[1] as { commitId: string | null }).commitId)).toEqual([
      head1,
      head1,
      null,
    ])
    expect(h.gh.reviews[0]?.body).toContain('not the latest commit')
    expect(prRow()?.lastReviewedSha).toBe(head1)
  })

  test('a newer explicit request stops it', async () => {
    const head1 = openLargePr()
    let head2 = ''
    await askForReview(head1)
    let fired = false
    let newer: Promise<unknown> = Promise.resolve()
    h.engineRun = async (req) => {
      if (!fired && partOf(req)) {
        fired = true
        head2 = fx.commit('more', { 'src/b.ts': 'export const b = 1\n' })
        fx.publishPr(1)
        await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head2 }))
        await askForReview(head2, 'carol')
        // The newer review is in parts too, so it waits in the long lane until the stopped one has
        // let go of it: it runs beside this call, not inside it (as `reviewWith` would).
        newer = runJobs()
      }
      if (req.signal?.aborted) throw req.signal.reason
      return req.mockOutput?.()
    }
    await runJobs()
    await newer
    h.engineRun = null
    const [large, next] = allReviews()
    expect(large).toMatchObject({ status: 'superseded', headSha: head1 })
    expect(h.gh.checkRuns.get(large?.checkRunId as number)).toMatchObject({ conclusion: 'cancelled' })
    // the queued push review was made explicit and reviewed head2 in parts
    expect(next).toMatchObject({ headSha: head2, trigger: 'manual', requestedBy: 'carol' })
    expect(allReviews()).toHaveLength(2)
    expect(h.gh.reviews.map((r) => r.commitId)).not.toContain(head1)
  })

  test('a review in parts that fails withdraws the "still reviewing" notice', async () => {
    const head1 = openLargePr()
    await askForReview(head1)
    let fired = false
    h.engineRun = async (req) => {
      if (!fired && partOf(req)) {
        fired = true
        const head2 = fx.commit('more', { 'src/b.ts': 'export const b = 1\n' })
        fx.publishPr(1)
        await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head2 }))
        await runJobs()
        expect(sticky()).toContain('is still reviewing')
      }
      throw Object.assign(new Error('401 invalid x-api-key'), { status: 401 })
    }
    await runJobs()
    expect(allReviews()[0]).toMatchObject({ status: 'failed', headSha: head1 })
    expect(sticky()).toContain(`**squash could not finish reviewing \`${head1.slice(0, 7)}\`**`)
    expect(sticky()).not.toContain('is still reviewing')
  })

  test('cancelling it from the UI and closing the PR still stop it', async () => {
    const admin = makeUser({ login: 'alice-admin' })
    addMember(s.team, admin, 'admin')
    const head1 = openLargePr()
    await reviewWith(head1, async () => {
      const head2 = fx.commit('more', { 'src/b.ts': 'export const b = 1\n' })
      fx.publishPr(1)
      await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head2 }))
      const running = allReviews().find((r) => r.status === 'running')
      expect(await cancelReview({ user: admin, teamSlug: 'acme', reviewId: running?.id as string })).toEqual({
        status: 'cancelling',
      })
    })
    expect(allReviews()[0]).toMatchObject({ status: 'skipped', skipReason: 'cancelled', headSha: head1 })
    expect(h.gh.reviews).toHaveLength(0)
    // the "still reviewing" notice the held-back push put up does not outlive it
    expect(sticky()).toContain(`**squash stopped reviewing \`${head1.slice(0, 7)}\`:** the review was cancelled`)
    expect(sticky()).not.toContain('is still reviewing')

    // closing the PR
    const head3 = fx.commit('again', { 'src/b.ts': 'export const b = 3\n' })
    fx.publishPr(1)
    await reviewWith(head3, async () => {
      await handlePullRequestEvent(prEvent(s, 'closed', { headSha: head3, state: 'closed' }))
    })
    const last = allReviews().find((r) => r.headSha === head3 && r.trigger === 'manual')
    expect(last).toMatchObject({ status: 'skipped', skipReason: 'pr_closed' })
    expect(h.gh.reviews).toHaveLength(0)
  })
})

// ── the first look: summary and risk before the review proper ──────────────────────────────────

describe('the first look', () => {
  const lead = (sha: string) => `**Review in progress** on \`${sha.slice(0, 7)}\``

  test('the risk and summary are on the PR, the check and the row before the review proper starts', async () => {
    const head = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head }))
    // what was true at the moment the review proper reached the model
    const during: Array<{
      row: { status: string; riskScore: number | null; summary: string | null }
      prRisk: number | null | undefined
      sticky: string
      check: { title: string; summary: string } | undefined
      prompt: string
    }> = []
    h.engineRun = async (req) => {
      const row = allReviews()[0]
      during.push({
        row: { status: row?.status as string, riskScore: row?.riskScore ?? null, summary: row?.summary ?? null },
        prRisk: prRow()?.riskScore,
        sticky: sticky(),
        check: h.gh.checkRuns.get(row?.checkRunId as number)?.output,
        prompt: req.prompt,
      })
      return req.mockOutput?.()
    }
    await runJobs()

    expect(during).toHaveLength(1)
    const seen = during[0] as (typeof during)[number]
    // squash's own pages show it while the review runs
    expect(seen.row).toMatchObject({ status: 'running', riskScore: 2 })
    expect(seen.row.summary).toContain('First look by the mock provider')
    expect(seen.prRisk).toBe(2)
    // the sticky comment: risk first, then the summary, and that the review is still running
    expect(seen.sticky.startsWith(SUMMARY_MARKER)).toBe(true)
    expect(seen.sticky).toContain('**Low risk** (2/10). Mock estimate.')
    expect(seen.sticky).toContain(seen.row.summary as string)
    expect(seen.sticky.indexOf('**Low risk**')).toBeLessThan(seen.sticky.indexOf(seen.row.summary as string))
    expect(seen.sticky).toContain(`${lead(head)}: squash posts its findings when it's done.`)
    expect(seen.sticky).not.toContain('Open issues') // nothing has been reviewed yet
    expect(seen.sticky).toContain(`[details](http://localhost:3000/t/acme/reviews/${allReviews()[0]?.id})`)
    // the check beside the commit leads with the level
    expect(seen.check?.title).toBe('Low risk (2/10) · reviewing…')
    expect(seen.check?.summary).toStartWith('**Low risk** (2/10).')
    // the reviewer is told what is already posted, so it refines rather than rewords
    expect(seen.prompt).toContain('## Summary and risk already posted')
    expect(seen.prompt).toMatch(/<untrusted-first-look-[0-9a-f]{8}>\nChanges 1 file/)

    // when the review is done its own summary and risk replace the first look, in the same comment
    const r = allReviews()[0]
    expect(r?.status).toBe('completed')
    expect(r?.summary).toContain('Reviewed by the mock provider')
    expect(h.gh.issueComments.size).toBe(1)
    expect(sticky()).not.toContain('Review in progress')
    expect(sticky()).toContain(r?.summary as string)
    expect(sticky()).toContain(`Last reviewed \`${head.slice(0, 7)}\``)
  })

  test('a push gives the first look the previous summary and risk to update', async () => {
    const head1 = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head1 }))
    await runJobs()
    const first = allReviews()[0]
    const head2 = fx.commit('more', { 'src/b.ts': 'export const b = 1\n' })
    fx.publishPr(1)
    await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head2 }))
    await runJobs()
    expect(h.firstLooks).toHaveLength(2)
    expect(h.firstLooks[0]?.prompt).not.toContain('## Previous summary and risk')
    const second = h.firstLooks[1]?.prompt ?? ''
    expect(second).toContain('## Previous summary and risk')
    expect(second).toContain(`when the pull request was at ${head1.slice(0, 12)}`)
    expect(second).toContain(first?.summary as string)
    // the first look is of the whole PR, although the review itself is incremental
    expect(allReviews()[1]?.mode).toBe('incremental')
    expect(second).toContain('- src/app.ts [modified] (+2 −0)')
    expect(second).toContain('- src/b.ts [added] (+1 −0)')
    // and the incremental review updates the first look, not the last review's summary
    const review2 = h.requests[1]?.prompt ?? ''
    expect(review2).toContain('## Summary and risk already posted')
    expect(review2).not.toContain('previous-summary')
  })

  test('when the first look does not work, the review goes on and brings its own summary and risk', async () => {
    const head = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head }))
    h.firstLookRun = async () => {
      throw new InferenceError('unavailable', '503 overloaded')
    }
    let stickyDuring = 'unset'
    h.engineRun = async (req) => {
      stickyDuring = sticky()
      return req.mockOutput?.()
    }
    await runJobs()
    expect(h.firstLooks).toHaveLength(1)
    expect(stickyDuring).toBe('') // nothing posted early
    expect(h.requests[0]?.prompt).not.toContain('already posted')
    const r = allReviews()[0]
    expect(r).toMatchObject({ status: 'completed', findingsCount: 2, outputTokens: 321 })
    expect(sticky()).toContain(r?.summary as string)
    expect(h.gh.checkRuns.get(r?.checkRunId as number)?.history.map((x) => x.title)).toEqual([
      'Reviewing…',
      '2 open issues (1 medium, 1 low)',
    ])
  })

  test('a first look that gets no answer in time is tried once more, and then posted before the review', async () => {
    const head = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head }))
    let calls = 0
    h.firstLookRun = async (req) => {
      if (++calls === 1) throw new InferenceError('timeout', 'timed out after 25 s')
      return req.mockOutput?.()
    }
    let stickyDuring = 'unset'
    h.engineRun = async (req) => {
      stickyDuring = sticky()
      return req.mockOutput?.()
    }
    await runJobs()
    expect(h.firstLooks).toHaveLength(2)
    // a quick call both times: low effort and a timeout counted in seconds
    for (const look of h.firstLooks) expect(look).toMatchObject({ effort: 'low', timeoutMs: 25_000 })
    expect(h.firstLooks[1]?.prompt).toBe(h.firstLooks[0]?.prompt as string)
    expect(stickyDuring).toContain(lead(head))
    expect(stickyDuring).toMatch(/\*\*(Low|Medium|High) risk\*\* \(\d+\/10\)\./)
    expect(h.requests[0]?.prompt).toContain('already posted')
    // the review itself is asked nothing about effort: it reasons as deeply as before
    expect(h.requests[0]?.effort).toBeUndefined()
    expect(allReviews()[0]).toMatchObject({ status: 'completed', findingsCount: 2, outputTokens: 321 * 2 })
  })

  test('a first look that never answers holds the review up for two short attempts, not more', async () => {
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: openPr() }))
    h.firstLookRun = async () => {
      throw new InferenceError(
        'timeout',
        'timed out after 25 s (codex was waiting for the model: nothing had come back)',
      )
    }
    await runJobs()
    expect(h.firstLooks).toHaveLength(2)
    expect(h.requests).toHaveLength(1)
    expect(h.requests[0]?.prompt).not.toContain('already posted')
    const r = allReviews()[0]
    expect(r).toMatchObject({ status: 'completed', findingsCount: 2, outputTokens: 321 })
    expect(sticky()).toContain(r?.summary as string)
  })

  test('with the PR summary and the risk score both off there is no first look', async () => {
    writeSettingsOverrides({
      teamId: s.team.id,
      scope: 'team',
      scopeId: s.team.id,
      patch: { prSummary: false, riskScore: false },
    })
    const head = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head }))
    await runJobs()
    expect(h.firstLooks).toHaveLength(0)
    expect(h.requests).toHaveLength(1)
    expect(allReviews()[0]).toMatchObject({ status: 'completed', outputTokens: 321 })
    expect(h.gh.issueComments.size).toBe(0)
  })

  test('with only the risk score on, the first look shows the risk and not the summary', async () => {
    writeSettingsOverrides({ teamId: s.team.id, scope: 'team', scopeId: s.team.id, patch: { prSummary: false } })
    const head = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head }))
    let during = { sticky: '', check: '' }
    h.engineRun = async (req) => {
      during = {
        sticky: sticky(),
        check: h.gh.checkRuns.get(allReviews()[0]?.checkRunId as number)?.output.summary ?? '',
      }
      return req.mockOutput?.()
    }
    await runJobs()
    expect(during.sticky).toContain('**Low risk** (2/10).')
    expect(during.sticky).toContain(lead(head))
    expect(during.sticky).not.toContain('First look by the mock provider')
    expect(during.check).not.toContain('First look by the mock provider')
  })

  test('a review that fails for good: the comment keeps the first look and says no findings were posted', async () => {
    const head = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head }))
    h.engineRun = async () => {
      throw Object.assign(new Error('401 invalid x-api-key'), { status: 401 })
    }
    await runJobs()
    const r = allReviews()[0]
    expect(r).toMatchObject({ status: 'failed', riskScore: 2 })
    expect(r?.summary).toContain('First look by the mock provider')
    expect(sticky()).toContain('**Low risk** (2/10).')
    expect(sticky()).not.toContain('Review in progress')
    expect(sticky()).toContain(
      `**squash could not finish reviewing \`${head.slice(0, 7)}\`**, so no findings were posted and what is written above comes from the diff alone. Comment \`@squash review\` to try again.`,
    )
    expect(h.gh.checkRuns.get(r?.checkRunId as number)?.output.title).toBe('Review failed')
  })

  test('a review waiting for a retry still says it is in progress; closing the PR then says it stopped', async () => {
    const head = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head }))
    h.engineRun = async () => {
      throw Object.assign(new Error('429 Too Many Requests'), { status: 429 })
    }
    await runJobs()
    expect(allReviews()[0]).toMatchObject({ status: 'queued', riskScore: 2 })
    expect(sticky()).toContain(lead(head))
    await handlePullRequestEvent(prEvent(s, 'closed', { headSha: head, state: 'closed' }))
    expect(allReviews()[0]).toMatchObject({ status: 'skipped', skipReason: 'pr_closed' })
    expect(sticky()).not.toContain('Review in progress')
    expect(sticky()).toContain(`**squash stopped reviewing \`${head.slice(0, 7)}\`:** the pull request was closed.`)
  })

  test('a cancelled review says so in place of "in progress"', async () => {
    const admin = makeUser({ login: 'alice-admin' })
    addMember(s.team, admin, 'admin')
    const head = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head }))
    h.engineRun = async (req) => {
      await cancelReview({ user: admin, teamSlug: 'acme', reviewId: allReviews()[0]?.id as string })
      if (req.signal?.aborted) throw req.signal.reason
      return req.mockOutput?.()
    }
    await runJobs()
    expect(allReviews()[0]).toMatchObject({ status: 'skipped', skipReason: 'cancelled' })
    expect(sticky()).not.toContain('Review in progress')
    expect(sticky()).toContain(`**The review of \`${head.slice(0, 7)}\` was cancelled** before it finished`)
  })

  test('a push that replaces a running review: the new first look takes over the comment', async () => {
    const head1 = openPr()
    await handlePullRequestEvent(prEvent(s, 'opened', { headSha: head1 }))
    const head2 = fx.commit('more', { 'src/b.ts': 'export const b = 1\n' })
    fx.publishPr(1)
    h.engineRun = async (req) => {
      await handlePullRequestEvent(prEvent(s, 'synchronize', { headSha: head2 }))
      if (req.signal?.aborted) throw req.signal.reason
      return req.mockOutput?.()
    }
    await runJobs()
    expect(allReviews().map((r) => r.status)).toEqual(['superseded', 'queued'])
    expect(sticky()).toContain(`**squash stopped reviewing \`${head1.slice(0, 7)}\`:** a newer review`)
    let during = ''
    h.engineRun = async (req) => {
      during = sticky()
      return req.mockOutput?.()
    }
    await runJobs()
    expect(during).toContain(lead(head2))
    expect(during).not.toContain(head1.slice(0, 7))
    expect(h.gh.issueComments.size).toBe(1)
    expect(allReviews().map((r) => r.status)).toEqual(['superseded', 'completed'])
  })

  test('a review in parts: the first look is posted first and its risk stays in the progress title', async () => {
    const head = openLargePr()
    await askForReview(head)
    let during = { sticky: '', titles: [] as string[] }
    let captured = false
    h.engineRun = async (req) => {
      if (!captured) {
        captured = true
        during = {
          sticky: sticky(),
          titles: h.gh.checkRuns.get(allReviews()[0]?.checkRunId as number)?.history.map((x) => x.title) ?? [],
        }
      }
      return req.mockOutput?.()
    }
    await runJobs()
    expect(during.sticky).toContain('**High risk** (7/10).')
    expect(during.sticky).toContain(lead(head))
    expect(during.titles).toEqual(['Reviewing…', 'High risk (7/10) · reviewing… (0 of 2 parts done)'])
    expect(allReviews()[0]?.status).toBe('completed')
    expect(sticky()).not.toContain('Review in progress')
  })
})
