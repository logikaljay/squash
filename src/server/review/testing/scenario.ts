import { eq } from 'drizzle-orm'
import { getDb } from '../../db/client'
import { makeOrg, makeProvider, makeRepo, makeTeam, makeUser } from '../../db/fixtures'
import { findings, jobs, type Org, type Provider, pullRequests, type Repo, reviews, type Team } from '../../db/schema'
import type {
  IssueCommentEvent,
  PullRequestEvent,
  PullRequestReviewCommentEvent,
  PullRequestReviewThreadEvent,
} from '../../github/types'
import { writeSettingsOverrides } from '../../settings/resolve'

// A watched repo of an org linked to a team, with a mock model configured, plus webhook payload
// builders shaped like GitHub's.

export interface Scenario {
  team: Team
  org: Org
  repo: Repo
  provider: Provider
}

export function makeScenario(opts: { model?: boolean; private?: boolean; watched?: boolean } = {}): Scenario {
  const team = makeTeam(makeUser(), { slug: 'acme' })
  const org = makeOrg(team, { accountLogin: 'acme' })
  const repo = makeRepo(org, { name: 'api', watched: opts.watched ?? true, private: opts.private ?? true })
  const provider = makeProvider(team)
  if (opts.model !== false)
    writeSettingsOverrides({
      teamId: team.id,
      scope: 'team',
      scopeId: team.id,
      patch: { model: { providerId: provider.id, model: 'mock-1' } },
    })
  return { team, org, repo, provider }
}

let clock = Date.parse('2026-01-01T00:00:00Z')
/** Strictly increasing GitHub `updated_at` values. */
export const nextUpdatedAt = () => {
  clock += 1000
  return new Date(clock).toISOString()
}

export interface PrState {
  number?: number
  headSha: string
  draft?: boolean
  state?: 'open' | 'closed'
  merged?: boolean
  association?: string
  title?: string
  body?: string
  fork?: boolean
  updatedAt?: string
}

export function prObject(s: Scenario, p: PrState) {
  const full = s.repo.fullName
  return {
    number: p.number ?? 1,
    id: 90_000 + (p.number ?? 1),
    title: p.title ?? 'Add the thing',
    body: p.body ?? 'This adds the thing.',
    user: { login: 'dev', avatar_url: 'https://avatars.example/dev', type: 'User' },
    author_association: p.association ?? 'MEMBER',
    state: p.state ?? 'open',
    merged: p.merged ?? false,
    merged_at: p.merged ? new Date(clock).toISOString() : null,
    closed_at: p.state === 'closed' ? new Date(clock).toISOString() : null,
    updated_at: p.updatedAt ?? nextUpdatedAt(),
    draft: p.draft ?? false,
    base: { ref: 'main', sha: '0'.repeat(40), repo: { full_name: full } },
    head: { ref: 'feature', sha: p.headSha, repo: { full_name: p.fork ? 'someone/api' : full } },
  }
}

export function prEvent(s: Scenario, action: string, p: PrState): PullRequestEvent {
  return {
    action,
    number: p.number ?? 1,
    pull_request: prObject(s, p),
    repository: { id: s.repo.githubId, full_name: s.repo.fullName, private: s.repo.private },
    installation: { id: s.org.installationId },
    sender: { login: 'dev', type: 'User' },
  } as unknown as PullRequestEvent
}

export interface CommentOpts {
  body: string
  login?: string
  association?: string
  type?: 'User' | 'Bot'
  id?: number
  number?: number
}

export function issueCommentEvent(s: Scenario, c: CommentOpts, onPr = true): IssueCommentEvent {
  return {
    action: 'created',
    issue: { number: c.number ?? 1, ...(onPr ? { pull_request: { url: 'x' } } : {}) },
    comment: {
      id: c.id ?? 555,
      body: c.body,
      html_url: `https://github.com/${s.repo.fullName}/pull/1#issuecomment-${c.id ?? 555}`,
      author_association: c.association ?? 'MEMBER',
      user: { login: c.login ?? 'maintainer', type: c.type ?? 'User' },
    },
    repository: { id: s.repo.githubId, full_name: s.repo.fullName },
    installation: { id: s.org.installationId },
  } as unknown as IssueCommentEvent
}

export function reviewCommentEvent(s: Scenario, c: CommentOpts, pr: PrState): PullRequestReviewCommentEvent {
  return {
    action: 'created',
    comment: {
      id: c.id ?? 777,
      body: c.body,
      html_url: `https://github.com/${s.repo.fullName}/pull/1#discussion_r${c.id ?? 777}`,
      author_association: c.association ?? 'MEMBER',
      user: { login: c.login ?? 'maintainer', type: c.type ?? 'User' },
    },
    pull_request: prObject(s, pr),
    repository: { id: s.repo.githubId, full_name: s.repo.fullName },
  } as unknown as PullRequestReviewCommentEvent
}

export function threadEvent(
  s: Scenario,
  action: 'resolved' | 'unresolved',
  thread: { nodeId: string; commentIds: number[] },
): PullRequestReviewThreadEvent {
  return {
    action,
    thread: { node_id: thread.nodeId, comments: thread.commentIds.map((id) => ({ id })) },
    repository: { id: s.repo.githubId, full_name: s.repo.fullName },
  } as unknown as PullRequestReviewThreadEvent
}

// ── small queries ───────────────────────────────────────────────────────────────────────────────

export const allReviews = () => getDb().select().from(reviews).orderBy(reviews.createdAt).all()
export const allFindings = () => getDb().select().from(findings).orderBy(findings.createdAt).all()
export const allJobs = () => getDb().select().from(jobs).all()
export const prRow = (number = 1) => getDb().select().from(pullRequests).where(eq(pullRequests.number, number)).get()
export const reviewRow = (id: string) => getDb().select().from(reviews).where(eq(reviews.id, id)).get()

/** Make every queued job due now (skip retry backoff). */
export function makeJobsDue(): void {
  getDb()
    .update(jobs)
    .set({ runAt: new Date(0) })
    .where(eq(jobs.status, 'queued'))
    .run()
}
