import { createServerFn } from '@tanstack/react-start'
import { type DevAuthInfo, devAuthInfo } from '../auth/dev-login'
import { getSessionUser } from '../auth/session'
import { getGitHubAppConfig } from '../github/config'
import { isInstanceAdmin } from '../instance/admins'
import { listTeamsForUser, type TeamSummary } from '../teams/service'

export interface Me {
  user: { id: string; login: string; name: string | null; avatarUrl: string | null } | null
  teams: TeamSummary[]
  githubConfigured: boolean
  /** May manage instance-level things (the GitHub connection). Enforced again by every such function. */
  instanceAdmin: boolean
  /** The dev-only sign-in bypass (SQUASH_DEV_AUTH=1). Always disabled in production. */
  devAuth: DevAuthInfo
}

/** Who is signed in, their teams, and whether the instance has a GitHub App yet. Public. */
export const getMe = createServerFn({ method: 'GET' }).handler(async (): Promise<Me> => {
  const githubConfigured = (await getGitHubAppConfig()) !== null
  const user = getSessionUser()
  if (!user) return { user: null, teams: [], githubConfigured, instanceAdmin: false, devAuth: devAuthInfo() }
  return {
    user: { id: user.id, login: user.login, name: user.name, avatarUrl: user.avatarUrl },
    teams: listTeamsForUser(user.id),
    githubConfigured,
    instanceAdmin: isInstanceAdmin(user),
    // Signed-in users have no use for it; don't list other logins to them.
    devAuth: { enabled: false, logins: [] },
  }
})
