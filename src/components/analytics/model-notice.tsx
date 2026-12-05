import { Link, useLocation } from '@tanstack/react-router'
import { TriangleAlertIcon } from 'lucide-react'
import { pluralize } from '@/lib/format'
import type { Role } from '@/lib/roles'
import { roleAtLeast } from '@/lib/roles'
import type { TeamReadiness } from '@/server/analytics/readiness'

/**
 * Slim, team-wide notice: watched repositories that have no model can't be reviewed. Rendered by the
 * team layout above every page (except the models page itself, where the fix is).
 */
export function ModelNotice({
  readiness,
  teamSlug,
  role,
}: {
  readiness: TeamReadiness | null
  teamSlug: string
  role: Role
}) {
  const { pathname } = useLocation()
  if (!readiness || readiness.watchedWithoutModel === 0) return null
  if (pathname.endsWith('/settings/models')) return null
  const n = readiness.watchedWithoutModel
  const all = n === readiness.watchedRepos
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b bg-warning/10 px-4 py-2 text-sm md:px-8"
    >
      <TriangleAlertIcon aria-hidden className="size-4 shrink-0 text-warning" />
      <span className="min-w-0 flex-1 text-pretty">
        {all
          ? `Reviews are paused: no model is selected, so squash can’t review ${n === 1 ? 'your watched repository' : `your ${pluralize(n, 'watched repository', 'watched repositories')}`}.`
          : `${pluralize(n, 'watched repository', 'watched repositories')} ${n === 1 ? 'has' : 'have'} no model, so squash can’t review ${n === 1 ? 'it' : 'them'}.`}
        {roleAtLeast(role, 'admin') ? null : ' Ask an admin to pick one.'}
      </span>
      <Link
        to="/t/$teamSlug/settings/models"
        params={{ teamSlug }}
        className="shrink-0 font-medium underline underline-offset-4 hover:no-underline"
      >
        {roleAtLeast(role, 'admin') ? 'Pick a model' : 'View models'}
      </Link>
    </div>
  )
}
