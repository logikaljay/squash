import { installationOctokit, installationToken } from '../github/client'
import { getGitHubAppConfig, githubUrls } from '../github/config'
import type { RepoContext } from '../github/context'
import * as context from '../github/context'
import { getEngine, type InferenceEngine } from '../inference/index'
import { type AppliedRule, enqueueLearning, loadRulesForReview, rememberRule } from '../rules/index'
import { octokitReviewGitHub, type ReviewGitHub } from './github'

// Everything the review pipeline needs from other areas, behind one seam; tests replace any subset
// with `setReviewDeps({...})`. The real modules are imported statically, never with `import()` at
// call time: a review can run for an hour, and in dev a lazy import made after the Vite server
// restarted fails ("Vite module runner has been closed"), which would throw the whole review away
// at its last step. With static imports a running review finishes on the code it started with.

export interface ReviewDeps {
  github(installationId: number): Promise<ReviewGitHub>
  /** Installation token for git over HTTPS; null for unauthenticated remotes (tests). */
  gitToken(installationId: number): Promise<string | null>
  /** Clone URL for a repo. Injectable so tests can point at a local bare repo. */
  remoteUrl(ctx: RepoContext): string
  engine(providerId: string): Promise<InferenceEngine>
  loadRules(args: {
    repoId: string
    changedPaths: string[]
    workspaceDir: string
    baseDir?: string
  }): Promise<AppliedRule[]>
  rememberRule(args: {
    repoId: string
    text: string
    authorLogin: string
    sourceUrl: string
  }): Promise<{ id: string; name: string }>
  enqueueLearning(pullRequestId: string): Promise<void>
  repoContext(repoId: string): RepoContext | null
  repoContextByGithubId(githubRepoId: number): RepoContext | null
  /** The GitHub App's slug, accepted as a command handle (`@<slug> review`). */
  appSlug(): Promise<string | null>
}

const realDeps: ReviewDeps = {
  async github(installationId) {
    return octokitReviewGitHub(await installationOctokit(installationId))
  },
  async gitToken(installationId) {
    return installationToken(installationId)
  },
  remoteUrl(ctx) {
    return `${githubUrls().web}/${ctx.owner}/${ctx.name}.git`
  },
  async engine(providerId) {
    return getEngine(providerId)
  },
  async loadRules(args) {
    return loadRulesForReview(args)
  },
  async rememberRule(args) {
    return rememberRule(args)
  },
  async enqueueLearning(pullRequestId) {
    return enqueueLearning(pullRequestId)
  },
  repoContext(repoId) {
    return context.repoContext(repoId)
  },
  repoContextByGithubId(githubRepoId) {
    return context.repoContextByGithubId(githubRepoId)
  },
  async appSlug() {
    return (await getGitHubAppConfig())?.slug ?? null
  },
}

const KEY = Symbol.for('squash.review.deps')
type DepsGlobal = { [KEY]?: Partial<ReviewDeps> }

export function deps(): ReviewDeps {
  const override = (globalThis as DepsGlobal)[KEY]
  return override ? { ...realDeps, ...override } : realDeps
}

/** Tests: replace some dependencies. Pass `undefined` to restore the real ones. */
export function setReviewDeps(override: Partial<ReviewDeps> | undefined): void {
  ;(globalThis as DepsGlobal)[KEY] = override
}
