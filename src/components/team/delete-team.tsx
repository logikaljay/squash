import { useNavigate } from '@tanstack/react-router'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { OrgIdentity } from '@/components/identity'
import { Button } from '@/components/ui/button'
import { useAction } from '@/hooks/use-action'
import { formatNumber } from '@/lib/format'
import { deleteTeam, type TeamFootprint } from '@/server/fns/teams'
import { explainMemberError } from './explain'

function plural(n: number, one: string, many = `${one}s`) {
  return `${formatNumber(n)} ${n === 1 ? one : many}`
}

/** What deleting the team removes, and what it leaves alone. Shared by the panel and the dialog. */
function Consequences({ footprint }: { footprint: TeamFootprint }) {
  const f = footprint
  const deleted = [
    f.overrides > 0
      ? `Review settings, including ${plural(f.overrides, 'organisation or repository override')}`
      : 'Review settings',
    `${plural(f.providers, 'model provider')} and their stored credentials`,
    plural(f.rules, 'rule'),
    `Review history: ${plural(f.reviews, 'review')} on ${plural(f.pullRequests, 'pull request')}, with their findings`,
    `${plural(f.members, 'membership')} and ${plural(f.pendingInvites, 'pending invite')} (people keep their squash accounts)`,
  ]
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <div className="flex flex-col gap-1.5">
        <h3 className="font-medium">Deleted</h3>
        <ul className="flex list-disc flex-col gap-1 pl-4 text-muted-foreground marker:text-border">
          {deleted.map((d) => (
            <li key={d} className="text-pretty">
              {d}
            </li>
          ))}
        </ul>
      </div>
      <div className="flex flex-col gap-1.5">
        <h3 className="font-medium">Kept</h3>
        <ul className="flex list-disc flex-col gap-1 pl-4 text-muted-foreground marker:text-border">
          <li className="text-pretty">
            {f.orgs.length === 0
              ? 'No GitHub accounts are connected, so nothing changes on GitHub.'
              : 'The squash GitHub App stays installed on GitHub. These accounts are detached and can be connected to another team:'}
          </li>
          {f.orgs.length > 0 ? (
            <li className="flex list-none flex-wrap gap-x-3 gap-y-1.5 py-0.5">
              {f.orgs.map((o) => (
                <OrgIdentity
                  key={o.login}
                  login={o.login}
                  avatarUrl={o.avatarUrl}
                  accountType={o.accountType}
                  size="sm"
                />
              ))}
            </li>
          ) : null}
          {f.orgs.length > 0 ? (
            <li className="text-pretty">To stop squash entirely, uninstall the App from each account on GitHub.</li>
          ) : null}
          <li className="text-pretty">Comments squash already posted on pull requests.</li>
        </ul>
      </div>
    </div>
  )
}

/** Danger zone: owners delete the team after typing its slug. */
export function DeleteTeam({
  teamSlug,
  teamName,
  footprint,
  canDelete,
}: {
  teamSlug: string
  teamName: string
  footprint: TeamFootprint
  canDelete: boolean
}) {
  const navigate = useNavigate()
  const remove = useAction(deleteTeam, {
    success: `${teamName} deleted`,
    invalidate: false,
    onSuccess: () => navigate({ to: '/' }),
    onError: (e) => toast.error(explainMemberError(e, 'delete')),
  })

  if (!canDelete) {
    return (
      <p className="text-muted-foreground">
        Only owners can delete the team. Deleting it removes its settings, providers, rules and review history.
      </p>
    )
  }

  return (
    <div className="flex flex-col gap-5 rounded-lg border border-destructive/40 p-4 sm:p-5">
      <div className="flex flex-col gap-1">
        <h3 className="font-medium">Delete this team</h3>
        <p className="text-pretty text-muted-foreground">
          Permanent, and there is no undo. squash stops reviewing this team’s repositories at once.
        </p>
      </div>
      <Consequences footprint={footprint} />
      <div className="flex flex-wrap items-center gap-3 border-t pt-4">
        <ConfirmDialog
          trigger={<Button variant="destructive">Delete team</Button>}
          title={`Delete ${teamName}?`}
          description="Everything listed under Deleted goes for good. Connected GitHub accounts are detached, not uninstalled. There is no undo."
          confirmText={teamSlug}
          confirmLabel="Delete team"
          onConfirm={() => remove.run({ data: { teamSlug, confirmSlug: teamSlug } })}
        />
      </div>
    </div>
  )
}
