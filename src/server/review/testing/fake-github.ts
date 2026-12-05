import type {
  CheckRunOutput,
  PullRequestInfo,
  RepoRef,
  ReviewCommentInput,
  ReviewGitHub,
  ReviewThreadInfo,
} from '../github'

// A stateful, recording fake of the GitHub slice the review pipeline uses. Every call is appended
// to `calls`; state (check runs, reviews, comments, threads, reactions) behaves like GitHub's for the
// operations squash performs.

export interface FakeCall {
  method: keyof ReviewGitHub
  args: unknown[]
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export interface FakeCheckRun {
  id: number
  headSha: string
  detailsUrl: string | null
  status: 'in_progress' | 'completed'
  conclusion: string | null
  output: CheckRunOutput
  history: Array<{ status: string; conclusion?: string; title: string }>
}

export interface FakeReviewComment extends ReviewCommentInput {
  id: number
  reviewId: number | null
  inReplyTo: number | null
  commitId: string
}

export class FakeGitHub implements ReviewGitHub {
  calls: FakeCall[] = []
  private seq = 1000
  checkRuns = new Map<number, FakeCheckRun>()
  reviews: Array<{ id: number; commitId: string | null; body: string; comments: number[] }> = []
  reviewComments = new Map<number, FakeReviewComment>()
  threads = new Map<string, { id: string; firstCommentId: number; isResolved: boolean }>()
  issueComments = new Map<number, { id: number; issueNumber: number; body: string; bot: boolean }>()
  reactions = new Map<number, { up: number; down: number }>()
  addedReactions: Array<{ target: string; commentId: number; content: string }> = []
  pulls = new Map<number, PullRequestInfo>()
  /** Return true to reject the createReview call with a 422 (as GitHub does for a bad anchor). */
  rejectReview: ((comments: ReviewCommentInput[], commitId: string | null) => boolean) | null = null
  /**
   * Commits that are part of each PR, when a test cares: a review whose `commit_id` is not among them
   * is rejected with 422, as GitHub does for a commit that was force-pushed away.
   */
  prCommits = new Map<number, Set<string>>()
  /** Fail the next call of these methods with the given status. */
  failNext = new Map<keyof ReviewGitHub, number>()

  private record(method: keyof ReviewGitHub, ...args: unknown[]) {
    this.calls.push({ method, args })
    const status = this.failNext.get(method)
    if (status) {
      this.failNext.delete(method)
      throw new HttpError(status, `fake ${method} failed with ${status}`)
    }
  }

  callsTo(method: keyof ReviewGitHub): FakeCall[] {
    return this.calls.filter((c) => c.method === method)
  }

  async getPullRequest(r: RepoRef, number: number): Promise<PullRequestInfo> {
    this.record('getPullRequest', r, number)
    const pr = this.pulls.get(number)
    if (!pr) throw new HttpError(404, 'Not Found')
    return pr
  }

  async createCheckRun(
    r: RepoRef,
    args: { headSha: string; detailsUrl: string | null; externalId: string; output: CheckRunOutput },
  ) {
    this.record('createCheckRun', r, args)
    const id = ++this.seq
    this.checkRuns.set(id, {
      id,
      headSha: args.headSha,
      detailsUrl: args.detailsUrl,
      status: 'in_progress',
      conclusion: null,
      output: args.output,
      history: [{ status: 'in_progress', title: args.output.title }],
    })
    return { id }
  }

  async updateCheckRun(
    r: RepoRef,
    id: number,
    args: {
      status: 'in_progress' | 'completed'
      conclusion?: string
      output: CheckRunOutput
      detailsUrl?: string | null
    },
  ) {
    this.record('updateCheckRun', r, id, args)
    const run = this.checkRuns.get(id)
    if (!run) throw new HttpError(404, 'Not Found')
    if (args.detailsUrl) run.detailsUrl = args.detailsUrl
    run.status = args.status
    run.conclusion = args.conclusion ?? null
    run.output = args.output
    run.history.push({ status: args.status, conclusion: args.conclusion, title: args.output.title })
  }

  async createReview(
    r: RepoRef,
    args: { pullNumber: number; commitId: string | null; body: string; comments: ReviewCommentInput[] },
  ) {
    this.record('createReview', r, args)
    if (this.rejectReview?.(args.comments, args.commitId))
      throw new HttpError(422, 'Unprocessable Entity: Line could not be resolved')
    const known = this.prCommits.get(args.pullNumber)
    if (known && args.commitId && !known.has(args.commitId))
      throw new HttpError(422, 'Unprocessable Entity: commit_id is not part of the pull request')
    const id = ++this.seq
    const posted: Array<{ id: number; body: string }> = []
    for (const c of args.comments) {
      const cid = ++this.seq
      this.reviewComments.set(cid, { ...c, id: cid, reviewId: id, inReplyTo: null, commitId: args.commitId ?? '' })
      const threadId = `PRRT_${cid}`
      this.threads.set(threadId, { id: threadId, firstCommentId: cid, isResolved: false })
      posted.push({ id: cid, body: c.body })
    }
    this.reviews.push({ id, commitId: args.commitId, body: args.body, comments: posted.map((p) => p.id) })
    return { id, comments: posted }
  }

  async listReviewThreads(r: RepoRef, pullNumber: number): Promise<ReviewThreadInfo[]> {
    this.record('listReviewThreads', r, pullNumber)
    return [...this.threads.values()].map((t) => ({ ...t }))
  }

  async resolveReviewThread(threadId: string) {
    this.record('resolveReviewThread', threadId)
    const t = this.threads.get(threadId)
    if (!t) throw new HttpError(404, 'Not Found')
    t.isResolved = true
  }

  async replyToReviewComment(r: RepoRef, args: { pullNumber: number; commentId: number; body: string }) {
    this.record('replyToReviewComment', r, args)
    const parent = this.reviewComments.get(args.commentId)
    if (!parent) throw new HttpError(404, 'Not Found')
    const id = ++this.seq
    this.reviewComments.set(id, { ...parent, id, body: args.body, reviewId: null, inReplyTo: args.commentId })
    return { id }
  }

  async createIssueComment(r: RepoRef, args: { issueNumber: number; body: string }) {
    this.record('createIssueComment', r, args)
    const id = ++this.seq
    this.issueComments.set(id, { id, issueNumber: args.issueNumber, body: args.body, bot: true })
    return { id }
  }

  async updateIssueComment(r: RepoRef, args: { commentId: number; body: string }) {
    this.record('updateIssueComment', r, args)
    const c = this.issueComments.get(args.commentId)
    if (!c) throw new HttpError(404, 'Not Found')
    c.body = args.body
  }

  async findBotIssueComment(r: RepoRef, args: { issueNumber: number; marker: string }) {
    this.record('findBotIssueComment', r, args)
    for (const c of this.issueComments.values())
      if (c.bot && c.issueNumber === args.issueNumber && c.body.includes(args.marker)) return { id: c.id, body: c.body }
    return null
  }

  async getReviewCommentReactions(r: RepoRef, commentId: number) {
    this.record('getReviewCommentReactions', r, commentId)
    if (!this.reviewComments.has(commentId)) return null
    return this.reactions.get(commentId) ?? { up: 0, down: 0 }
  }

  async addReaction(
    r: RepoRef,
    args: {
      target: 'issue_comment' | 'review_comment'
      commentId: number
      content: 'eyes' | '+1' | 'confused' | 'rocket'
    },
  ) {
    this.record('addReaction', r, args)
    this.addedReactions.push(args)
  }
}
