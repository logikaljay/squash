import { useNavigate } from '@tanstack/react-router'
import { EllipsisIcon, LogOutIcon, UserMinusIcon } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DataTableFrame, TableEmptyRow } from '@/components/data-table'
import { GitHubAvatar } from '@/components/identity'
import { RelativeTime } from '@/components/relative-time'
import { RoleBadge } from '@/components/status'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useAction } from '@/hooks/use-action'
import { ROLE_LABELS, ROLES, type Role } from '@/lib/roles'
import { changeMemberRole, leaveTeam, removeMember } from '@/server/fns/members'
import { explainMemberError } from './explain'

export interface MemberRow {
  userId: string
  login: string
  name: string | null
  avatarUrl: string | null
  role: Role
  joinedAt: Date
  isYou: boolean
}

type Pending =
  | { kind: 'remove'; member: MemberRow }
  | { kind: 'leave' }
  | { kind: 'step-down'; member: MemberRow; role: Role }
  | null

/**
 * Everyone on the team. Each control appears only for viewers allowed to use it:
 * owners change roles; admins remove members, owners remove anyone; everyone can leave —
 * except the last owner, which the UI explains instead of offering.
 */
export function MemberList({
  members,
  viewerRole,
  teamSlug,
  teamName,
  ownerCount,
  filtered = false,
}: {
  members: MemberRow[]
  /** Owners on the whole team (not just the rows shown): the last one can't be demoted or removed. */
  ownerCount: number
  viewerRole: Role
  teamSlug: string
  teamName: string
  /** The list is a search result (changes the empty row). */
  filtered?: boolean
}) {
  const navigate = useNavigate()
  const [pending, setPending] = useState<Pending>(null)
  const soleOwner = (m: MemberRow) => m.role === 'owner' && ownerCount <= 1

  const changeRole = useAction(changeMemberRole, {
    success: 'Role changed',
    onError: (e) => toast.error(explainMemberError(e, 'role')),
  })
  const remove = useAction(removeMember, {
    success: 'Member removed',
    onError: (e) => toast.error(explainMemberError(e, 'remove')),
  })
  const leave = useAction(leaveTeam, {
    success: `You left ${teamName}`,
    invalidate: false,
    onSuccess: () => navigate({ to: '/' }),
    onError: (e) => toast.error(explainMemberError(e, 'leave')),
  })

  function onRoleChange(member: MemberRow, role: Role) {
    if (role === member.role) return
    if (member.isYou && member.role === 'owner') return setPending({ kind: 'step-down', member, role })
    void changeRole.run({ data: { teamSlug, userId: member.userId, role } })
  }

  return (
    <>
      <DataTableFrame>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Person</TableHead>
              <TableHead className="w-28 sm:w-36">Role</TableHead>
              <TableHead className="hidden w-36 sm:table-cell">Joined</TableHead>
              <TableHead className="w-12">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {members.length === 0 ? (
              <TableEmptyRow colSpan={4}>
                {filtered ? 'Nobody here by that name. Clear the search.' : 'No members.'}
              </TableEmptyRow>
            ) : (
              members.map((m) => {
                const canRemove =
                  !m.isYou && (viewerRole === 'owner' ? !soleOwner(m) : viewerRole === 'admin' && m.role === 'member')
                return (
                  <TableRow key={m.userId}>
                    <TableCell className="max-w-0">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <GitHubAvatar login={m.login} src={m.avatarUrl} size="lg" />
                        <div className="flex min-w-0 flex-col">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate font-medium">{m.login}</span>
                            {m.isYou ? (
                              <Badge variant="outline" className="shrink-0 font-normal text-muted-foreground">
                                you
                              </Badge>
                            ) : null}
                          </span>
                          {m.name ? <span className="truncate text-xs text-muted-foreground">{m.name}</span> : null}
                        </div>
                      </div>
                    </TableCell>
                    <TableCell>
                      {viewerRole === 'owner' ? (
                        soleOwner(m) ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <button
                                type="button"
                                className="inline-flex cursor-default rounded-sm"
                                aria-label="Owner (the only one)"
                              >
                                <RoleBadge role={m.role} />
                              </button>
                            </TooltipTrigger>
                            <TooltipContent>
                              The only owner. Make someone else an owner before changing this role.
                            </TooltipContent>
                          </Tooltip>
                        ) : (
                          <Select
                            value={m.role}
                            onValueChange={(v) => onRoleChange(m, v as Role)}
                            disabled={changeRole.pending}
                          >
                            <SelectTrigger size="sm" aria-label={`Role of ${m.login}`} className="w-28">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectGroup>
                                {ROLES.map((r) => (
                                  <SelectItem key={r} value={r}>
                                    {ROLE_LABELS[r].label}
                                  </SelectItem>
                                ))}
                              </SelectGroup>
                            </SelectContent>
                          </Select>
                        )
                      ) : (
                        <RoleBadge role={m.role} />
                      )}
                    </TableCell>
                    <TableCell className="hidden text-muted-foreground sm:table-cell">
                      <RelativeTime date={m.joinedAt} />
                    </TableCell>
                    <TableCell className="text-right">
                      {m.isYou || canRemove ? (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              className="text-muted-foreground"
                              aria-label={`Actions for ${m.login}`}
                            >
                              <EllipsisIcon />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-64">
                            {m.isYou ? (
                              soleOwner(m) ? (
                                <>
                                  <DropdownMenuItem disabled>
                                    <LogOutIcon />
                                    Leave team
                                  </DropdownMenuItem>
                                  <DropdownMenuLabel className="font-normal text-muted-foreground">
                                    You’re the only owner. Make someone else an owner first, or delete the team.
                                  </DropdownMenuLabel>
                                </>
                              ) : (
                                <DropdownMenuItem variant="destructive" onSelect={() => setPending({ kind: 'leave' })}>
                                  <LogOutIcon />
                                  Leave team
                                </DropdownMenuItem>
                              )
                            ) : (
                              <DropdownMenuItem
                                variant="destructive"
                                onSelect={() => setPending({ kind: 'remove', member: m })}
                              >
                                <UserMinusIcon />
                                Remove from team
                              </DropdownMenuItem>
                            )}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ) : null}
                    </TableCell>
                  </TableRow>
                )
              })
            )}
          </TableBody>
        </Table>
      </DataTableFrame>

      <ConfirmDialog
        open={pending?.kind === 'remove'}
        onOpenChange={(open) => !open && setPending(null)}
        title={pending?.kind === 'remove' ? `Remove ${pending.member.login} from ${teamName}?` : ''}
        description="They lose access to this team straight away. Their past reviews and rules stay. You can invite them again later."
        confirmLabel="Remove from team"
        onConfirm={async () => {
          if (pending?.kind !== 'remove') return
          await remove.run({ data: { teamSlug, userId: pending.member.userId } })
        }}
      />
      <ConfirmDialog
        open={pending?.kind === 'leave'}
        onOpenChange={(open) => !open && setPending(null)}
        title={`Leave ${teamName}?`}
        description="You lose access straight away. To come back, an admin has to invite you again."
        confirmLabel="Leave team"
        onConfirm={() => leave.run({ data: { teamSlug } })}
      />
      <ConfirmDialog
        open={pending?.kind === 'step-down'}
        onOpenChange={(open) => !open && setPending(null)}
        title={pending?.kind === 'step-down' ? `Make yourself ${ROLE_LABELS[pending.role].label.toLowerCase()}?` : ''}
        description="You’ll no longer be able to change roles or delete the team. Another owner can make you an owner again."
        confirmLabel="Change my role"
        onConfirm={async () => {
          if (pending?.kind !== 'step-down') return
          await changeRole.run({ data: { teamSlug, userId: pending.member.userId, role: pending.role } })
        }}
      />
    </>
  )
}
