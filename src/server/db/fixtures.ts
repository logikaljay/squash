import { encryptJson } from '../crypto'
import { getDb } from './client'
import { newId } from './ids'
import {
  type NewOrg,
  type NewProvider,
  type NewPullRequest,
  type NewRepo,
  type NewUser,
  type Org,
  orgs,
  type Provider,
  type PullRequest,
  providers,
  pullRequests,
  type Repo,
  repos,
  type Team,
  teamMembers,
  teams,
  type User,
  users,
} from './schema'

// Tiny row factories for tests (and scripts). Every field has a sensible default; override what
// the test cares about. They write through getDb(), i.e. the db installed by setupTestDb().

let seq = 1000
const next = () => ++seq

export function makeUser(overrides: Partial<NewUser> = {}): User {
  const n = next()
  return getDb()
    .insert(users)
    .values({ id: newId('usr'), githubId: n, login: `user${n}`, ...overrides })
    .returning()
    .get()
}

export function makeTeam(
  owner?: User,
  overrides: Partial<typeof teams.$inferInsert> = {},
  role: 'owner' | 'admin' | 'member' = 'owner',
): Team {
  const n = next()
  const team = getDb()
    .insert(teams)
    .values({ id: newId('team'), slug: `team-${n}`, name: `Team ${n}`, createdById: owner?.id ?? null, ...overrides })
    .returning()
    .get()
  if (owner) addMember(team, owner, role)
  return team
}

export function addMember(team: Team, user: User, role: 'owner' | 'admin' | 'member'): void {
  getDb().insert(teamMembers).values({ teamId: team.id, userId: user.id, role }).run()
}

export function makeOrg(team: Team | null, overrides: Partial<NewOrg> = {}): Org {
  const n = next()
  return getDb()
    .insert(orgs)
    .values({
      id: newId('org'),
      teamId: team?.id ?? null,
      installationId: n,
      accountId: n,
      accountLogin: `org${n}`,
      accountType: 'Organization',
      ...overrides,
    })
    .returning()
    .get()
}

export function makeRepo(org: Org, overrides: Partial<NewRepo> = {}): Repo {
  const n = next()
  const name = overrides.name ?? `repo${n}`
  return getDb()
    .insert(repos)
    .values({
      id: newId('repo'),
      orgId: org.id,
      githubId: n,
      name,
      fullName: `${org.accountLogin}/${name}`,
      ...overrides,
    })
    .returning()
    .get()
}

export function makeProvider(team: Team, overrides: Partial<NewProvider> = {}): Provider {
  return getDb()
    .insert(providers)
    .values({
      id: newId('prov'),
      teamId: team.id,
      kind: 'mock',
      label: 'Mock',
      credentialsEnc: encryptJson({}),
      ...overrides,
    })
    .returning()
    .get()
}

export function makePullRequest(repo: Repo, teamId: string, overrides: Partial<NewPullRequest> = {}): PullRequest {
  const n = next()
  return getDb()
    .insert(pullRequests)
    .values({
      id: newId('pr'),
      teamId,
      repoId: repo.id,
      number: n,
      githubId: n,
      title: `PR ${n}`,
      authorLogin: 'octocat',
      baseRef: 'main',
      headRef: `feature-${n}`,
      headSha: 'a'.repeat(40),
      ...overrides,
    })
    .returning()
    .get()
}
