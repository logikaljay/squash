import { ArchiveIcon, CircleXIcon, GitBranchIcon } from 'lucide-react'
import { useId } from 'react'
import { GitHubIcon } from '@/components/brand'
import { RepoIdentity } from '@/components/identity'
import { PageHeader } from '@/components/page'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { useTeam } from '@/hooks/use-team'
import { installHref } from './org-header'
import { OrgStatusAlert, OrgStatusBadge } from './org-status'
import { WatchSwitch } from './repo-table'
import { useOrg, useRepo } from './route-context'
import { useWatchToggle } from './use-watch'

/** Why the viewer can't flip this repo's Watch switch, or null when they can. */
export function watchBlockedReason(args: {
  canEdit: boolean
  watched: boolean
  orgLogin: string
  orgRemoved: boolean
  repoRemoved: boolean
}): string | null {
  if (!args.canEdit) return 'Only team admins can change which repositories are watched.'
  if (args.watched) return null
  if (args.orgRemoved) return `The squash App was uninstalled from ${args.orgLogin}.`
  if (args.repoRemoved) return 'squash no longer has access to this repository on GitHub.'
  return null
}

/** Header of the repository pages: identity, state badges, the Watch switch and a GitHub link. */
export function RepoHeader() {
  const org = useOrg()
  const repo = useRepo()
  const { can, team } = useTeam()
  const watch = useWatchToggle()
  const switchId = useId()
  const on = watch.watched(repo)
  const reason = watchBlockedReason({
    canEdit: can('admin'),
    watched: on,
    orgLogin: org.login,
    orgRemoved: org.status === 'removed',
    repoRemoved: !!repo.removedAt,
  })

  return (
    <>
      <PageHeader
        eyebrow="Repository"
        title={
          <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <RepoIdentity
              wrap
              owner={org.login}
              name={repo.name}
              avatarUrl={org.avatarUrl}
              accountType={org.accountType}
              isPrivate={repo.private}
              size="lg"
              className="max-w-full gap-3"
            />
            {org.status !== 'active' ? <OrgStatusBadge status={org.status} /> : null}
            {repo.archived ? (
              <Badge variant="outline" className="gap-1 pl-1.5 font-normal text-muted-foreground">
                <ArchiveIcon data-icon="inline-start" />
                Archived
              </Badge>
            ) : null}
            {repo.removedAt ? (
              <Badge variant="outline" className="gap-1 pl-1.5 font-normal">
                <CircleXIcon data-icon="inline-start" className="text-destructive" />
                No access
              </Badge>
            ) : null}
          </span>
        }
        description={
          <span className="inline-flex items-center gap-1.5 text-sm">
            <GitBranchIcon aria-hidden className="size-3.5" />
            <span className="font-mono">{repo.defaultBranch}</span>
          </span>
        }
        actions={
          <>
            <div className="flex h-8 items-center gap-2 rounded-lg border bg-card px-2.5">
              <WatchSwitch
                id={switchId}
                label={`Watch ${repo.fullName}`}
                checked={on}
                onChange={(v) => watch.set(repo.id, v)}
                disabledReason={reason}
              />
              <Label htmlFor={switchId} className="font-normal">
                {on ? 'Watched' : 'Not watched'}
              </Label>
            </div>
            <Button variant="outline" asChild>
              <a href={repo.githubUrl} target="_blank" rel="noreferrer">
                <GitHubIcon data-icon="inline-start" />
                View on GitHub
              </a>
            </Button>
          </>
        }
      />
      {/* A suspended or uninstalled account stops every repository in it: say so here too, or the
        Overview below promises a review that will never come. */}
      <OrgStatusAlert org={org} installHref={can('admin') ? installHref(team.slug) : null} />
    </>
  )
}
