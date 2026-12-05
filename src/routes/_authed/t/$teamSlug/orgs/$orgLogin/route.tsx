import { createFileRoute, notFound } from '@tanstack/react-router'
import { isAppError } from '@/lib/errors'
import { getOrg } from '@/server/fns/orgs'

/**
 * One connected GitHub account. Loads it for everything below — the tabbed org pages in `_org/`
 * (Repositories · Settings) and the repository pages in `$repoName/` — and 404s, inside the shell,
 * when the account isn't connected to this team.
 *
 * Child routes get `context.org` (`OrgSummary`: id, login, accountType, avatarUrl, status,
 * repoCount, watchedCount, installationId, repositorySelection, githubUrl, installationUrl, …).
 * In components: `useOrg()` from '@/components/orgs/route-context'.
 */
export const Route = createFileRoute('/_authed/t/$teamSlug/orgs/$orgLogin')({
  beforeLoad: async ({ params }) => {
    try {
      return { org: await getOrg({ data: { teamSlug: params.teamSlug, orgLogin: params.orgLogin } }) }
    } catch (e) {
      if (isAppError(e, 'NOT_FOUND')) throw notFound()
      throw e
    }
  },
  staticData: { crumb: { label: ({ params }) => params.orgLogin ?? '', mono: true } },
})
