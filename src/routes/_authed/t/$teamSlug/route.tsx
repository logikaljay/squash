import { createFileRoute, notFound, Outlet } from '@tanstack/react-router'
import { ModelNotice } from '@/components/analytics/model-notice'
import { AppShell } from '@/components/app-shell/app-shell'
import { NotFound } from '@/components/boundaries'
import { roleAtLeast } from '@/lib/roles'
import { getTeamReadiness } from '@/server/fns/analytics'
import { pendingSuggestionCount } from '@/server/fns/rules'

/**
 * Team layout: resolves the team from the viewer's memberships (unknown slug → 404, never
 * revealing whether the team exists) and renders the app shell around every team page.
 *
 * Child routes get `context.team` and `context.role` (plus `context.me`). In components use
 * `useTeam()` from '@/hooks/use-team'.
 */
export const Route = createFileRoute('/_authed/t/$teamSlug')({
  beforeLoad: ({ context, params }) => {
    const team = context.me.teams.find((t) => t.slug === params.teamSlug)
    if (!team) throw notFound()
    return { team, role: team.role }
  },
  // Runs on every navigation inside the team (and on `router.invalidate()` after a mutation), so
  // the shell's numbers are server-rendered and current without a client fetch that pops in later.
  loader: async ({ context }) => {
    const teamSlug = context.team.slug
    const [readiness, suggestions] = await Promise.all([
      // Drives the "no model" notice. Best effort: a failure here must never break every team page.
      getTeamReadiness({ data: { teamSlug } }).catch(() => null),
      // The Rules nav badge: work waiting for an admin, so only admins see it. Best effort too.
      roleAtLeast(context.role, 'admin')
        ? pendingSuggestionCount({ data: { teamSlug } })
            .then((r) => r.count)
            .catch(() => 0)
        : 0,
    ])
    return { teamName: context.team.name, readiness, suggestions }
  },
  staticData: { crumb: { label: ({ loaderData }) => (loaderData as { teamName: string }).teamName } },
  component: TeamLayout,
  // An unknown address inside a team (`/t/acme/nope`) renders inside the shell, not on a blank page.
  notFoundComponent: NotFound,
})

function TeamLayout() {
  const { me, team, role } = Route.useRouteContext()
  const { readiness, suggestions } = Route.useLoaderData()
  return (
    <AppShell
      user={{ ...me.user, instanceAdmin: me.instanceAdmin }}
      teams={me.teams}
      team={team}
      suggestions={suggestions}
    >
      <ModelNotice readiness={readiness} teamSlug={team.slug} role={role} />
      <Outlet />
    </AppShell>
  )
}
