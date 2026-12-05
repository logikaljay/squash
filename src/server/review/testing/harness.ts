import { eq } from 'drizzle-orm'
import { getDb } from '../../db/client'
import { orgs, repos } from '../../db/schema'
import type { RepoContext } from '../../github/context'
import type { AgentRequest, InferenceEngine } from '../../inference/index'
import type { AppliedRule } from '../../rules/index'
import { type ReviewDeps, setReviewDeps } from '../deps'
import { FakeGitHub } from './fake-github'

// Wires the review pipeline to fakes: a recording GitHub, a `mock`-style engine that returns the
// request's mockOutput, DB-backed repo context, and in-memory rules.

export function dbRepoContext(where: { id?: string; githubId?: number }): RepoContext | null {
  const row = getDb()
    .select({ repo: repos, org: orgs })
    .from(repos)
    .innerJoin(orgs, eq(orgs.id, repos.orgId))
    .where(where.id ? eq(repos.id, where.id) : eq(repos.githubId, where.githubId as number))
    .get()
  if (!row) return null
  return {
    repo: row.repo,
    org: row.org,
    teamId: row.org.teamId,
    installationId: row.org.installationId,
    owner: row.org.accountLogin,
    name: row.repo.name,
  }
}

export interface Harness {
  gh: FakeGitHub
  requests: AgentRequest<unknown>[]
  rules: AppliedRule[]
  remembered: Array<{ repoId: string; text: string; authorLogin: string; sourceUrl: string }>
  learned: string[]
  /** Replace to make the engine fail or answer differently. */
  engineRun: ((req: AgentRequest<unknown>) => Promise<unknown>) | null
  remoteUrl: string
  restore(): void
}

/**
 * `real` keeps the production implementation of those dependencies (they are all implemented now),
 * e.g. `['engine', 'loadRules', 'repoContext', 'repoContextByGithubId']` for an integration test.
 */
export function installHarness(overrides: Partial<ReviewDeps> = {}, real: Array<keyof ReviewDeps> = []): Harness {
  const h: Harness = {
    gh: new FakeGitHub(),
    requests: [],
    rules: [],
    remembered: [],
    learned: [],
    engineRun: null,
    remoteUrl: 'file:///nonexistent',
    restore: () => setReviewDeps(undefined),
  }
  const engine: InferenceEngine = {
    kind: 'mock',
    listModels: async () => [{ id: 'mock-1', name: 'Mock 1' }],
    test: async () => ({ ok: true }),
    async run<T>(req: AgentRequest<T>) {
      h.requests.push(req as AgentRequest<unknown>)
      const raw = h.engineRun ? await h.engineRun(req as AgentRequest<unknown>) : await req.mockOutput?.()
      return {
        output: req.schema.parse(raw),
        usage: { inputTokens: Math.ceil(req.prompt.length / 4), outputTokens: 321 },
        steps: 1,
        durationMs: 5,
      }
    },
  }
  const fakes: Partial<ReviewDeps> = {
    github: async () => h.gh,
    gitToken: async () => null,
    remoteUrl: () => h.remoteUrl,
    engine: async () => engine,
    loadRules: async () => h.rules,
    rememberRule: async (args) => {
      h.remembered.push(args)
      return { id: 'rule_x', name: args.text.slice(0, 40) }
    },
    enqueueLearning: async (id) => {
      h.learned.push(id)
    },
    repoContext: (id) => dbRepoContext({ id }),
    repoContextByGithubId: (githubId) => dbRepoContext({ githubId }),
    appSlug: async () => 'squash-dev',
    ...overrides,
  }
  for (const key of real) delete fakes[key]
  setReviewDeps(fakes)
  return h
}
