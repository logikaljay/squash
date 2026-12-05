import { useCallback, useState } from 'react'
import { useAction } from '@/hooks/use-action'
import { useTeam } from '@/hooks/use-team'
import { setRepoWatched } from '@/server/fns/orgs'

/**
 * Watch toggles that flip at once. The switch shows the new value immediately; the request runs,
 * loaders refresh (org counts, last review…), and the optimistic value is dropped once fresh data
 * is in. A failure toasts the server's message and the switch flips back.
 */
export function useWatchToggle() {
  const { team } = useTeam()
  const [overrides, setOverrides] = useState<Record<string, boolean>>({})
  const action = useAction(setRepoWatched)

  const set = useCallback(
    async (repoId: string, watched: boolean) => {
      setOverrides((o) => ({ ...o, [repoId]: watched }))
      await action.run({ data: { teamSlug: team.slug, repoId, watched } })
      setOverrides((o) => {
        const { [repoId]: _, ...rest } = o
        return rest
      })
    },
    [action.run, team.slug],
  )

  /** The value to show: the optimistic one while a change is in flight. */
  const watched = useCallback(
    (repo: { id: string; watched: boolean }) => overrides[repo.id] ?? repo.watched,
    [overrides],
  )
  const pending = useCallback((repoId: string) => repoId in overrides, [overrides])

  return { watched, set, pending }
}
