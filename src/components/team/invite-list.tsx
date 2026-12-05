import { ClockIcon } from 'lucide-react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DataTableFrame } from '@/components/data-table'
import { GitHubAvatar } from '@/components/identity'
import { RelativeTime, useMounted, useNow } from '@/components/relative-time'
import { RoleBadge } from '@/components/status'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useAction } from '@/hooks/use-action'
import type { Role } from '@/lib/roles'
import { revokeInvite } from '@/server/fns/members'
import { explainMemberError } from './explain'

export interface InviteRow {
  id: string
  githubLogin: string
  role: Role
  invitedBy: string | null
  createdAt: Date
}

/** After this long without a sign-in, say so: the link probably never reached them. */
const STALE_MS = 7 * 24 * 60 * 60 * 1000

/** Invites waiting for a first sign-in. Admins can revoke them. */
export function InviteList({
  invites,
  teamSlug,
  canManage,
}: {
  invites: InviteRow[]
  teamSlug: string
  canManage: boolean
}) {
  const revoke = useAction(revokeInvite, {
    success: 'Invite revoked',
    onError: (e) => toast.error(explainMemberError(e, 'revoke')),
  })
  // "Stale" changes the markup, so decide it only once mounted (server and browser agree on "not stale").
  const now = useNow()
  const mounted = useMounted()

  return (
    <DataTableFrame>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>GitHub username</TableHead>
            <TableHead className="w-28 sm:w-36">Role</TableHead>
            <TableHead className="hidden w-48 sm:table-cell">Invited</TableHead>
            {canManage ? (
              <TableHead className="w-24">
                <span className="sr-only">Actions</span>
              </TableHead>
            ) : null}
          </TableRow>
        </TableHeader>
        <TableBody>
          {invites.map((inv) => {
            const stale = mounted && now - new Date(inv.createdAt).getTime() > STALE_MS
            return (
              <TableRow key={inv.id}>
                <TableCell className="max-w-0">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <GitHubAvatar login={inv.githubLogin} size="lg" className="opacity-60" />
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate font-medium">{inv.githubLogin}</span>
                      <span className="truncate text-xs text-muted-foreground">
                        {stale ? <ClockIcon aria-hidden className="mr-1 inline size-3 align-[-2px]" /> : null}
                        {stale ? 'Hasn’t signed in yet' : 'Joins at first sign-in'}
                      </span>
                    </div>
                  </div>
                </TableCell>
                <TableCell>
                  <RoleBadge role={inv.role} />
                </TableCell>
                <TableCell className="hidden text-muted-foreground sm:table-cell">
                  <RelativeTime date={inv.createdAt} />
                  {inv.invitedBy ? (
                    <>
                      {' by '}
                      <span className="font-mono">{inv.invitedBy}</span>
                    </>
                  ) : null}
                </TableCell>
                {canManage ? (
                  <TableCell className="text-right">
                    <ConfirmDialog
                      trigger={
                        <Button variant="ghost" size="sm" className="text-muted-foreground">
                          Revoke
                        </Button>
                      }
                      title={`Revoke the invite for ${inv.githubLogin}?`}
                      description="If they sign in later they won’t join this team. You can invite them again any time."
                      confirmLabel="Revoke invite"
                      onConfirm={() => revoke.run({ data: { teamSlug, inviteId: inv.id } })}
                    />
                  </TableCell>
                ) : null}
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </DataTableFrame>
  )
}
