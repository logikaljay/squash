import { installationOctokit } from '../github/client'
import { repoContext } from '../github/context'

// The narrow slice of GitHub that learning needs, behind an interface so tests use a fake.

export interface GhUser {
  login: string
  /** `User` | `Bot` | `Organization` */
  type: string
  /** The comment's `author_association` (OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE, …). */
  association?: string | null
}

export interface GhReviewComment {
  id: number
  inReplyToId: number | null
  user: GhUser | null
  body: string
  path: string
  line: number | null
  htmlUrl: string
}

export interface GhReview {
  id: number
  user: GhUser | null
  body: string
  /** APPROVED | CHANGES_REQUESTED | COMMENTED | DISMISSED | PENDING */
  state: string
  htmlUrl: string
}

export interface PrCommentSource {
  /** Inline review comments on the PR (including replies), oldest first. */
  reviewComments(): Promise<GhReviewComment[]>
  /** Submitted reviews (their summary bodies). */
  reviews(): Promise<GhReview[]>
}

/** Upper bound on items fetched per list, so a huge PR cannot blow up a learning run. */
const MAX_ITEMS = 500

/** The production source: the repo's installation client, paginated and capped. */
export async function githubPrCommentSource(repoId: string, prNumber: number): Promise<PrCommentSource> {
  const ctx = repoContext(repoId)
  if (!ctx) throw new Error(`repo ${repoId} has no GitHub context`)
  const octokit = await installationOctokit(ctx.installationId)
  const base = { owner: ctx.owner, repo: ctx.name, pull_number: prNumber, per_page: 100 }
  const user = (u: { login: string; type?: string } | null | undefined, association: string): GhUser | null =>
    u ? { login: u.login, type: u.type ?? 'User', association } : null

  return {
    async reviewComments() {
      const out: GhReviewComment[] = []
      for await (const page of octokit.paginate.iterator(octokit.rest.pulls.listReviewComments, base)) {
        for (const c of page.data) {
          out.push({
            id: Number(c.id),
            inReplyToId: c.in_reply_to_id ?? null,
            user: user(c.user, c.author_association),
            body: c.body ?? '',
            path: c.path,
            line: c.line ?? c.original_line ?? null,
            htmlUrl: c.html_url,
          })
        }
        if (out.length >= MAX_ITEMS) break
      }
      return out.slice(0, MAX_ITEMS)
    },
    async reviews() {
      const out: GhReview[] = []
      for await (const page of octokit.paginate.iterator(octokit.rest.pulls.listReviews, base)) {
        for (const r of page.data) {
          out.push({
            id: Number(r.id),
            user: user(r.user, r.author_association),
            body: r.body ?? '',
            state: r.state,
            htmlUrl: r.html_url,
          })
        }
        if (out.length >= MAX_ITEMS) break
      }
      return out.slice(0, MAX_ITEMS)
    },
  }
}
