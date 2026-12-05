import { eq } from 'drizzle-orm'
import { getDb } from '../db/client'
import { repos } from '../db/schema'
import {
  handleIssueCommentEvent,
  handlePullRequestEvent,
  handleReviewCommentEvent,
  handleReviewThreadEvent,
} from '../review/events'
import {
  enqueueInstallationSync,
  findOrgByInstallation,
  type InstallationLike,
  markInstallationRemoved,
  markReposRemoved,
  type RepoLike,
  setInstallationSuspended,
  upsertOrg,
  upsertRepo,
} from './sync'
import type {
  InstallationEvent,
  InstallationRepositoriesEvent,
  IssueCommentEvent,
  PullRequestEvent,
  PullRequestReviewCommentEvent,
  PullRequestReviewThreadEvent,
  RepositoryEvent,
} from './types'

// Routes a verified, de-duplicated webhook delivery (webhook.ts) to its effect.
// installation* / repository events update orgs/repos directly (fast, DB only) and queue a debounced
// syncInstallation so both paths converge. PR events go to the review pipeline (review/events.ts).

export type EventOutcome = 'processed' | 'ignored'

/** Coalesce bursts (e.g. 50 repos added one event at a time) into one follow-up sync. */
export const FOLLOW_UP_SYNC_DELAY_MS = 5_000

const reviewHandlers = {
  pull_request: (p: PullRequestEvent) => handlePullRequestEvent(p),
  issue_comment: (p: IssueCommentEvent) => handleIssueCommentEvent(p),
  pull_request_review_comment: (p: PullRequestReviewCommentEvent) => handleReviewCommentEvent(p),
  pull_request_review_thread: (p: PullRequestReviewThreadEvent) => handleReviewThreadEvent(p),
}
type ReviewHandlers = typeof reviewHandlers
let handlerOverrides: Partial<ReviewHandlers> | null = null

/** Tests only: replace review-pipeline handlers (without mocking the module process-wide). */
export function setReviewHandlersForTests(overrides: Partial<ReviewHandlers> | null): void {
  handlerOverrides = overrides
}

function review<K extends keyof ReviewHandlers>(event: K): ReviewHandlers[K] {
  return (handlerOverrides?.[event] ?? reviewHandlers[event]) as ReviewHandlers[K]
}

export async function routeWebhookEvent(event: string, payload: unknown): Promise<EventOutcome> {
  switch (event) {
    case 'installation':
      return onInstallation(payload as InstallationEvent)
    case 'installation_repositories':
      return onInstallationRepositories(payload as InstallationRepositoriesEvent)
    case 'repository':
      return onRepository(payload as RepositoryEvent)
    case 'pull_request':
      await review('pull_request')(payload as PullRequestEvent)
      return 'processed'
    case 'issue_comment':
      await review('issue_comment')(payload as IssueCommentEvent)
      return 'processed'
    case 'pull_request_review_comment':
      await review('pull_request_review_comment')(payload as PullRequestReviewCommentEvent)
      return 'processed'
    case 'pull_request_review_thread':
      await review('pull_request_review_thread')(payload as PullRequestReviewThreadEvent)
      return 'processed'
    default:
      // ping, pull_request_review, installation_target, … — acknowledged, nothing to do.
      return 'ignored'
  }
}

async function onInstallation(payload: InstallationEvent): Promise<EventOutcome> {
  const inst = payload.installation as unknown as InstallationLike
  switch (payload.action) {
    case 'created': {
      const org = getDb().transaction((tx) => {
        const o = upsertOrg(inst, { authoritative: true }, tx)
        if (o) for (const r of (payload.repositories ?? []) as RepoLike[]) upsertRepo(o, r, tx)
        return o
      })
      // stubs above lack default branch / archived: fill them in right away
      if (org) await enqueueInstallationSync(inst.id)
      return 'processed'
    }
    case 'deleted':
      markInstallationRemoved(inst.id)
      return 'processed'
    case 'suspend':
      upsertOrg(inst, { authoritative: false })
      setInstallationSuspended(inst.id, true, inst.suspended_at)
      return 'processed'
    case 'unsuspend':
      if (upsertOrg(inst, { authoritative: false, suspended: false })) await enqueueInstallationSync(inst.id)
      return 'processed'
    case 'new_permissions_accepted':
      if (upsertOrg(inst, { authoritative: false })) await enqueueInstallationSync(inst.id)
      return 'processed'
    default:
      return 'ignored'
  }
}

async function onInstallationRepositories(payload: InstallationRepositoriesEvent): Promise<EventOutcome> {
  const inst = payload.installation as unknown as InstallationLike
  const org = getDb().transaction((tx) => {
    const o = upsertOrg(inst, { authoritative: false }, tx)
    if (!o) return null // uninstalled: a late event must not resurrect it
    for (const r of (payload.repositories_added ?? []) as RepoLike[]) upsertRepo(o, r, tx)
    markReposRemoved(
      o,
      ((payload.repositories_removed ?? []) as RepoLike[]).map((r) => r.id),
      tx,
    )
    return o
  })
  if (!org) return 'ignored'
  await enqueueInstallationSync(inst.id, FOLLOW_UP_SYNC_DELAY_MS)
  return 'processed'
}

async function onRepository(payload: RepositoryEvent): Promise<EventOutcome> {
  const installationId = payload.installation?.id
  if (!installationId) return 'ignored'
  const org = findOrgByInstallation(installationId)
  if (!org || org.removedAt) return 'ignored'
  const repo = payload.repository as unknown as RepoLike & { owner?: { id: number } }

  if (payload.action === 'deleted') {
    markReposRemoved(org, [repo.id])
    return 'processed'
  }

  if (payload.action === 'transferred') {
    // Delivered to the installation(s) involved. If it now lives under this installation's account,
    // it is ours; otherwise it left this org (the new owner's installation, if any, adds it).
    if (repo.owner?.id === org.accountId) upsertRepo(org, repo)
    else markReposRemoved(org, [repo.id])
    await enqueueInstallationSync(installationId, FOLLOW_UP_SYNC_DELAY_MS)
    return 'processed'
  }

  // renamed, edited (default branch, …), archived/unarchived, privatized/publicized, created.
  const known = getDb()
    .select({ orgId: repos.orgId, removedAt: repos.removedAt })
    .from(repos)
    .where(eq(repos.githubId, repo.id))
    .get()
  const ours = known && known.orgId === org.id && !known.removedAt
  // A repo we don't track is only ours if the installation covers every repo of the account.
  if (!ours && org.repositorySelection !== 'all') return 'ignored'
  upsertRepo(org, repo)
  return 'processed'
}
