import { getRouteApi } from '@tanstack/react-router'
import { type Role, roleAtLeast } from '@/lib/roles'

const teamRoute = getRouteApi('/_authed/t/$teamSlug')

/**
 * The current team, the viewer's role in it, and the signed-in user. Only usable under
 * `/t/$teamSlug/*` (the team layout puts these in route context).
 *
 *   const { team, role, can } = useTeam()
 *   {can('admin') ? <Button>Edit</Button> : null}
 *
 * In loaders/beforeLoad use the context argument instead: `loader: ({ context }) => context.team`.
 */
export function useTeam() {
  const { team, role, me } = teamRoute.useRouteContext()
  return {
    team,
    role,
    user: me.user,
    /** True when the viewer's role is at least `min` (member < admin < owner). */
    can: (min: Role) => roleAtLeast(role, min),
  }
}
