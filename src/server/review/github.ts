import type { Octokit } from 'octokit'
import type { FindingSide } from '@/lib/enums'

// The narrow slice of GitHub the review pipeline uses. One real implementation over octokit
// (`octokitReviewGitHub`) and a recording fake for tests (`testing/fake-github.ts`). Everything is
// addressed by (owner, repo); the implementation is bound to one installation.

export interface RepoRef {
  owner: string
  repo: string
}

export interface CheckRunOutput {
  title: string
  summary: string
}

export interface ReviewCommentInput {
  path: string
  body: string
  line: number
  side: FindingSide
  startLine?: number
  startSide?: FindingSide
}

export interface PostedReviewComment {
  id: number
  body: string
}

export interface ReviewThreadInfo {
  /** GraphQL node id of the PullRequestReviewThread. */
  id: string
  isResolved: boolean
  /** REST id of the first comment in the thread. */
  firstCommentId: number | null
}

export interface PullRequestInfo {
  number: number
  githubId: number
  title: string
  body: string | null
  authorLogin: string
  authorAvatarUrl: string | null
  authorAssociation: string | null
  state: 'open' | 'closed'
  merged: boolean
  draft: boolean
  baseRef: string
  headRef: string
  headSha: string
  isFork: boolean
  updatedAt: Date
  closedAt: Date | null
  mergedAt: Date | null
}

export type ReactionContent = 'eyes' | '+1' | 'confused' | 'rocket'

export interface ReviewGitHub {
  getPullRequest(r: RepoRef, number: number): Promise<PullRequestInfo>
  createCheckRun(
    r: RepoRef,
    args: { headSha: string; detailsUrl: string | null; externalId: string; output: CheckRunOutput },
  ): Promise<{ id: number }>
  updateCheckRun(
    r: RepoRef,
    id: number,
    args: (
      | { status: 'in_progress'; output: CheckRunOutput }
      | {
          status: 'completed'
          conclusion: 'success' | 'neutral' | 'cancelled' | 'skipped' | 'failure'
          output: CheckRunOutput
        }
    ) & { detailsUrl?: string | null },
  ): Promise<void>
  /**
   * Creates a COMMENT review and returns the posted inline comments (with their bodies). `commitId`
   * null leaves it to GitHub (the PR's latest commit): only for a body-only review of a commit that
   * is no longer part of the PR.
   */
  createReview(
    r: RepoRef,
    args: { pullNumber: number; commitId: string | null; body: string; comments: ReviewCommentInput[] },
  ): Promise<{ id: number; comments: PostedReviewComment[] }>
  listReviewThreads(r: RepoRef, pullNumber: number): Promise<ReviewThreadInfo[]>
  resolveReviewThread(threadId: string): Promise<void>
  replyToReviewComment(
    r: RepoRef,
    args: { pullNumber: number; commentId: number; body: string },
  ): Promise<{ id: number }>
  createIssueComment(r: RepoRef, args: { issueNumber: number; body: string }): Promise<{ id: number }>
  /** Throws an error with `status: 404` when the comment no longer exists. */
  updateIssueComment(r: RepoRef, args: { commentId: number; body: string }): Promise<void>
  /** A squash-authored (bot) issue comment on the PR containing `marker`, if any. */
  findBotIssueComment(
    r: RepoRef,
    args: { issueNumber: number; marker: string },
  ): Promise<{ id: number; body: string } | null>
  /** 👍/👎 counts on a review comment; null when the comment was deleted. */
  getReviewCommentReactions(r: RepoRef, commentId: number): Promise<{ up: number; down: number } | null>
  addReaction(
    r: RepoRef,
    args: { target: 'issue_comment' | 'review_comment'; commentId: number; content: ReactionContent },
  ): Promise<void>
}

/** HTTP status of an octokit (or fake) error, if any. */
export function httpStatus(error: unknown): number | null {
  const s = (error as { status?: unknown } | null)?.status
  return typeof s === 'number' ? s : null
}

const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { id isResolved comments(first: 1) { nodes { databaseId } } }
      }
    }
  }
}`

interface ThreadsPage {
  repository: {
    pullRequest: {
      reviewThreads: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null }
        nodes: Array<{ id: string; isResolved: boolean; comments: { nodes: Array<{ databaseId: number | null }> } }>
      }
    } | null
  } | null
}

const toDate = (v: string | null | undefined) => (v ? new Date(v) : null)

export function octokitReviewGitHub(octokit: Octokit): ReviewGitHub {
  return {
    async getPullRequest(r, number) {
      const { data } = await octokit.rest.pulls.get({ owner: r.owner, repo: r.repo, pull_number: number })
      return {
        number: data.number,
        githubId: Number(data.id),
        title: data.title,
        body: data.body ?? null,
        authorLogin: data.user?.login ?? 'ghost',
        authorAvatarUrl: data.user?.avatar_url ?? null,
        authorAssociation: (data.author_association as string | undefined) ?? null,
        state: data.state === 'open' ? 'open' : 'closed',
        merged: !!data.merged_at,
        draft: !!data.draft,
        baseRef: data.base.ref,
        headRef: data.head.ref,
        headSha: data.head.sha,
        isFork: !data.head.repo || data.head.repo.full_name !== data.base.repo.full_name,
        updatedAt: new Date(data.updated_at),
        closedAt: toDate(data.closed_at),
        mergedAt: toDate(data.merged_at),
      }
    },

    async createCheckRun(r, args) {
      const { data } = await octokit.rest.checks.create({
        owner: r.owner,
        repo: r.repo,
        name: 'squash',
        head_sha: args.headSha,
        status: 'in_progress',
        started_at: new Date().toISOString(),
        external_id: args.externalId,
        ...(args.detailsUrl ? { details_url: args.detailsUrl } : {}),
        output: args.output,
      })
      return { id: Number(data.id) }
    },

    async updateCheckRun(r, id, args) {
      await octokit.rest.checks.update({
        owner: r.owner,
        repo: r.repo,
        check_run_id: id,
        status: args.status,
        output: args.output,
        ...(args.detailsUrl ? { details_url: args.detailsUrl } : {}),
        ...(args.status === 'completed' ? { conclusion: args.conclusion, completed_at: new Date().toISOString() } : {}),
      })
    },

    async createReview(r, args) {
      const { data } = await octokit.rest.pulls.createReview({
        owner: r.owner,
        repo: r.repo,
        pull_number: args.pullNumber,
        ...(args.commitId ? { commit_id: args.commitId } : {}),
        event: 'COMMENT',
        body: args.body,
        comments: args.comments.map((c) => ({
          path: c.path,
          body: c.body,
          line: c.line,
          side: c.side,
          ...(c.startLine ? { start_line: c.startLine, start_side: c.startSide ?? c.side } : {}),
        })),
      })
      const reviewId = Number(data.id)
      const comments: PostedReviewComment[] = []
      for (let page = 1; args.comments.length && page <= 30; page++) {
        const res = await octokit.rest.pulls.listCommentsForReview({
          owner: r.owner,
          repo: r.repo,
          pull_number: args.pullNumber,
          review_id: reviewId,
          per_page: 100,
          page,
        })
        for (const c of res.data) comments.push({ id: Number(c.id), body: c.body })
        if (res.data.length < 100) break
      }
      return { id: reviewId, comments }
    },

    async listReviewThreads(r, pullNumber) {
      const out: ReviewThreadInfo[] = []
      let cursor: string | null = null
      for (let page = 0; page < 20; page++) {
        const res: ThreadsPage = await octokit.graphql<ThreadsPage>(THREADS_QUERY, {
          owner: r.owner,
          name: r.repo,
          number: pullNumber,
          cursor,
        })
        const threads = res.repository?.pullRequest?.reviewThreads
        if (!threads) break
        for (const n of threads.nodes)
          out.push({ id: n.id, isResolved: n.isResolved, firstCommentId: n.comments.nodes[0]?.databaseId ?? null })
        if (!threads.pageInfo.hasNextPage) break
        cursor = threads.pageInfo.endCursor
      }
      return out
    },

    async resolveReviewThread(threadId) {
      await octokit.graphql(
        'mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id isResolved } } }',
        { id: threadId },
      )
    },

    async replyToReviewComment(r, args) {
      const { data } = await octokit.rest.pulls.createReplyForReviewComment({
        owner: r.owner,
        repo: r.repo,
        pull_number: args.pullNumber,
        comment_id: args.commentId,
        body: args.body,
      })
      return { id: Number(data.id) }
    },

    async createIssueComment(r, args) {
      const { data } = await octokit.rest.issues.createComment({
        owner: r.owner,
        repo: r.repo,
        issue_number: args.issueNumber,
        body: args.body,
      })
      return { id: Number(data.id) }
    },

    async updateIssueComment(r, args) {
      await octokit.rest.issues.updateComment({
        owner: r.owner,
        repo: r.repo,
        comment_id: args.commentId,
        body: args.body,
      })
    },

    async findBotIssueComment(r, args) {
      for await (const { data } of octokit.paginate.iterator(octokit.rest.issues.listComments, {
        owner: r.owner,
        repo: r.repo,
        issue_number: args.issueNumber,
        per_page: 100,
      })) {
        const hit = data.find((c) => c.user?.type === 'Bot' && c.body?.includes(args.marker))
        if (hit) return { id: Number(hit.id), body: hit.body ?? '' }
      }
      return null
    },

    async getReviewCommentReactions(r, commentId) {
      try {
        const { data } = await octokit.rest.pulls.getReviewComment({
          owner: r.owner,
          repo: r.repo,
          comment_id: commentId,
        })
        return { up: data.reactions?.['+1'] ?? 0, down: data.reactions?.['-1'] ?? 0 }
      } catch (error) {
        if (httpStatus(error) === 404) return null
        throw error
      }
    },

    async addReaction(r, args) {
      if (args.target === 'issue_comment')
        await octokit.rest.reactions.createForIssueComment({
          owner: r.owner,
          repo: r.repo,
          comment_id: args.commentId,
          content: args.content,
        })
      else
        await octokit.rest.reactions.createForPullRequestReviewComment({
          owner: r.owner,
          repo: r.repo,
          comment_id: args.commentId,
          content: args.content,
        })
    },
  }
}
