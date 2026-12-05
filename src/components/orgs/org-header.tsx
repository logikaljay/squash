import { useNavigate } from '@tanstack/react-router'
import { EllipsisIcon, RefreshCwIcon, Settings2Icon, UnplugIcon } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { GitHubIcon } from '@/components/brand'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { OrgIdentity } from '@/components/identity'
import { PageHeader } from '@/components/page'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useAction } from '@/hooks/use-action'
import { useTeam } from '@/hooks/use-team'
import { formatNumber, pluralize } from '@/lib/format'
import { disconnectOrg, resyncOrg } from '@/server/fns/orgs'
import { OrgStatusAlert, OrgStatusBadge } from './org-status'
import { useOrg } from './route-context'

export function installHref(teamSlug: string): string {
  return `/api/github/install?team=${encodeURIComponent(teamSlug)}`
}

/** Header of the org pages: identity, status, watched count, GitHub link and admin actions. */
export function OrgHeader() {
  const org = useOrg()
  const { team, can } = useTeam()
  const admin = can('admin')
  return (
    <>
      <PageHeader
        eyebrow={org.accountType === 'User' ? 'Personal GitHub account' : 'GitHub organisation'}
        title={
          <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <OrgIdentity
              wrap
              login={org.login}
              avatarUrl={org.avatarUrl}
              accountType={org.accountType}
              size="lg"
              className="max-w-full gap-3"
            />
            {org.status !== 'active' ? <OrgStatusBadge status={org.status} /> : null}
          </span>
        }
        description={
          org.status === 'removed' || org.repoCount === 0 ? null : (
            <>
              <span className="num">{formatNumber(org.watchedCount)}</span> of{' '}
              <span className="num">{pluralize(org.repoCount, 'repository', 'repositories')}</span> watched
            </>
          )
        }
        actions={
          <>
            <Button variant="outline" asChild>
              <a href={org.githubUrl} target="_blank" rel="noreferrer">
                <GitHubIcon data-icon="inline-start" />
                View on GitHub
              </a>
            </Button>
            {admin ? <OrgActions /> : null}
          </>
        }
      />
      <OrgStatusAlert org={org} installHref={admin ? installHref(team.slug) : null} />
    </>
  )
}

function OrgActions() {
  const org = useOrg()
  const { team } = useTeam()
  const navigate = useNavigate()
  const [confirming, setConfirming] = useState(false)
  const resync = useAction(resyncOrg, { success: 'Repository sync started' })
  const disconnect = useAction(disconnectOrg, { invalidate: false })
  const removed = org.status === 'removed'

  async function onDisconnect() {
    const result = await disconnect.run({ data: { teamSlug: team.slug, orgLogin: org.login } })
    if (!result) return
    await navigate({ to: '/t/$teamSlug/orgs', params: { teamSlug: team.slug } })
    toast.success(`${org.login} disconnected`, {
      description: 'The squash App is still installed on GitHub.',
      action: { label: 'Uninstall on GitHub', onClick: () => window.open(result.uninstallUrl, '_blank', 'noreferrer') },
      duration: 10_000,
    })
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="icon" aria-label="More actions">
            <EllipsisIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          <DropdownMenuGroup>
            <DropdownMenuItem
              disabled={removed || resync.pending}
              onSelect={() => resync.run({ data: { teamSlug: team.slug, orgLogin: org.login } })}
            >
              <RefreshCwIcon />
              Sync repositories from GitHub
            </DropdownMenuItem>
            {removed ? null : (
              <DropdownMenuItem asChild>
                <a href={org.installationUrl} target="_blank" rel="noreferrer">
                  <Settings2Icon />
                  Change repository access
                </a>
              </DropdownMenuItem>
            )}
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => setConfirming(true)}>
            <UnplugIcon />
            Disconnect…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Disconnect ${org.login}?`}
        description={
          <span className="flex flex-col gap-2">
            <span>
              squash stops reviewing pull requests in {org.login}
              {org.watchedCount > 0
                ? ` and unwatches its ${pluralize(org.watchedCount, 'watched repository', 'watched repositories')}. If you connect it again, you’ll choose them again.`
                : '.'}
            </span>
            <span>
              Settings, rules and review history are kept. The squash App stays installed on GitHub; an owner of{' '}
              {org.login} can uninstall it there.
            </span>
          </span>
        }
        confirmLabel="Disconnect"
        confirmText={org.watchedCount > 0 ? org.login : undefined}
        onConfirm={onDisconnect}
      />
    </>
  )
}
