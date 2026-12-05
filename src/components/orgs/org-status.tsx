import { CircleCheckIcon, CirclePauseIcon, CircleXIcon, ExternalLinkIcon, type LucideIcon } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { OrgStatus, OrgSummary } from '@/server/orgs/service'

// Status of a connected GitHub account (its App installation). Icon + label, like the other
// status badges in components/status.tsx.

const STYLE: Record<OrgStatus, { icon: LucideIcon; className: string; label: string }> = {
  active: { icon: CircleCheckIcon, className: 'text-success', label: 'Active' },
  suspended: { icon: CirclePauseIcon, className: 'text-warning', label: 'Suspended' },
  removed: { icon: CircleXIcon, className: 'text-destructive', label: 'Uninstalled' },
}

export function OrgStatusBadge({ status, className }: { status: OrgStatus; className?: string }) {
  const s = STYLE[status]
  const Icon = s.icon
  return (
    <Badge variant="outline" className={cn('gap-1 pl-1.5 font-normal', className)}>
      <Icon data-icon="inline-start" className={s.className} />
      {s.label}
    </Badge>
  )
}

export function accountTypeLabel(type: OrgSummary['accountType']): string {
  return type === 'User' ? 'Personal account' : 'Organisation'
}

/** Why nothing is reviewed in a suspended or uninstalled account, and what to do. Nothing when active. */
export function OrgStatusAlert({ org, installHref }: { org: OrgSummary; installHref: string | null }) {
  if (org.status === 'active') return null
  const Icon = STYLE[org.status].icon
  if (org.status === 'suspended') {
    return (
      <Alert>
        <Icon className="text-warning" />
        <AlertTitle>The squash App is suspended on {org.login}</AlertTitle>
        <AlertDescription>
          <p>
            squash can’t read or comment on pull requests here, so nothing is reviewed, watched or not. An owner of{' '}
            {org.login} can unsuspend it in the App’s settings on GitHub.
          </p>
          <Button variant="outline" size="sm" asChild className="no-underline!">
            <a href={org.installationUrl} target="_blank" rel="noreferrer">
              Open App settings on GitHub
              <ExternalLinkIcon data-icon="inline-end" />
            </a>
          </Button>
        </AlertDescription>
      </Alert>
    )
  }
  return (
    <Alert>
      <Icon className="text-destructive" />
      <AlertTitle>The squash App was uninstalled from {org.login}</AlertTitle>
      <AlertDescription>
        <p>
          Nothing here is reviewed any more. Its settings, rules and review history are kept.
          {installHref ? ' Install the App again to resume reviews.' : ' Ask a team admin to reinstall it.'}
        </p>
        {installHref ? (
          <Button variant="outline" size="sm" asChild className="no-underline!">
            <a href={installHref}>Install again</a>
          </Button>
        ) : null}
      </AlertDescription>
    </Alert>
  )
}
