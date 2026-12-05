import { Link, useNavigate } from '@tanstack/react-router'
import { useServerFn } from '@tanstack/react-start'
import {
  BookLockIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  ClockIcon,
  GitPullRequestIcon,
  ListChecksIcon,
  MessageSquareIcon,
  PlusIcon,
  XIcon,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { accountAvatarShape, GitHubAvatar } from '@/components/identity'
import { Section } from '@/components/page'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from '@/components/ui/item'
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useAction } from '@/hooks/use-action'
import { useTeam } from '@/hooks/use-team'
import { linkInstallation, listUnlinkedInstallations, type UnlinkedInstallation } from '@/server/fns/orgs'
import { installHref } from './org-header'
import { accountTypeLabel } from './org-status'

// Connecting GitHub accounts: the Connect button, what the App can access, the outcomes the
// install flow redirects back with, and installations nobody has linked yet.

/** "Connect organisation": a plain link into the install flow (admins); disabled with the reason for members. */
export function ConnectOrgButton({ variant = 'default' }: { variant?: 'default' | 'outline' }) {
  const { team, can } = useTeam()
  if (!can('admin')) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          {/* biome-ignore lint/a11y/noNoninteractiveTabindex: lets keyboard users reach the reason */}
          <span tabIndex={0} className="inline-flex rounded-lg">
            <Button variant={variant} disabled>
              <PlusIcon data-icon="inline-start" />
              Connect organisation
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent>Only team admins can connect organisations.</TooltipContent>
      </Tooltip>
    )
  }
  return (
    <Button variant={variant} asChild>
      <a href={installHref(team.slug)}>
        <PlusIcon data-icon="inline-start" />
        Connect organisation
      </a>
    </Button>
  )
}

const PERMISSIONS: Array<{ icon: typeof GitPullRequestIcon; title: string; why: string }> = [
  {
    icon: BookLockIcon,
    title: 'Read code and metadata',
    why: 'To read each pull request’s diff and the files around it.',
  },
  { icon: GitPullRequestIcon, title: 'Write pull requests', why: 'To post its review, summary and inline comments.' },
  { icon: ListChecksIcon, title: 'Write checks', why: 'To show a review’s progress as a check on the pull request.' },
  { icon: MessageSquareIcon, title: 'Write issues', why: 'To answer @squash commands in the conversation.' },
]

/** What the GitHub App asks for, and why. */
export function AppPermissions() {
  return (
    <div className="flex flex-col gap-3 rounded-lg border bg-card p-4">
      <div className="flex flex-col gap-0.5">
        <h3 className="font-medium">What squash can access</h3>
        <p className="text-muted-foreground">
          On GitHub you choose all repositories or only some. squash reads code but can’t push it.
        </p>
      </div>
      <ul className="grid gap-3 sm:grid-cols-2">
        {PERMISSIONS.map((p) => (
          <li key={p.title} className="flex gap-3">
            <p.icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div className="flex min-w-0 flex-col">
              <span>{p.title}</span>
              <span className="text-pretty text-muted-foreground">{p.why}</span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}

// ── install flow outcomes ──────────────────────────────────────────────────────────────────────

export const INSTALL_ERRORS = [
  'forbidden',
  'missing_installation',
  'installation_not_visible',
  'installation_linked_elsewhere',
  'github_reauth_required',
  'github_unavailable',
] as const
export type InstallError = (typeof INSTALL_ERRORS)[number]

export type InstallOutcome =
  | { kind: 'connected'; login: string }
  | { kind: 'pending' }
  | { kind: 'error'; error: InstallError | 'unknown' }

const ERROR_TEXT: Record<InstallError | 'unknown', { title: string; body: string }> = {
  forbidden: {
    title: 'Only team admins can connect organisations',
    body: 'Ask an admin of this team to connect it, or to make you an admin.',
  },
  missing_installation: {
    title: 'GitHub didn’t say what was installed',
    body: 'Nothing was connected. Start again with Connect organisation.',
  },
  installation_not_visible: {
    title: 'Your GitHub account can’t see that installation',
    body: 'Sign in to squash with the GitHub account that installed the App, or ask an owner of the organisation to connect it.',
  },
  installation_linked_elsewhere: {
    title: 'That account is already connected to another team',
    body: 'A GitHub account can belong to one squash team at a time. Disconnect it from the other team first, then connect it here.',
  },
  github_reauth_required: {
    title: 'Sign in with GitHub again',
    body: 'Your GitHub sign-in has expired, so squash couldn’t check the installation. Sign in again, then connect again.',
  },
  github_unavailable: {
    title: 'GitHub isn’t responding',
    body: 'Nothing was connected. Try again in a minute.',
  },
  unknown: {
    title: 'That didn’t connect',
    body: 'Something went wrong on the way back from GitHub. Start again with Connect organisation.',
  },
}

export function signInAgainHref(redirect: string): string {
  return `/api/auth/github?redirect=${encodeURIComponent(redirect)}`
}

/** The banner for `?connected=` / `?pending=request` / `?error=`. Dismissable. */
export function InstallOutcomeAlert({ outcome, onDismiss }: { outcome: InstallOutcome; onDismiss: () => void }) {
  const { team } = useTeam()
  const dismiss = (
    <AlertAction>
      <Button variant="ghost" size="icon-xs" aria-label="Dismiss" onClick={onDismiss}>
        <XIcon />
      </Button>
    </AlertAction>
  )
  if (outcome.kind === 'connected') {
    return (
      <Alert>
        <CircleCheckIcon className="text-success" />
        <AlertTitle>{outcome.login} is connected</AlertTitle>
        <AlertDescription>
          <p>squash is fetching its repositories now. Nothing is reviewed until you watch a repository.</p>
          <Button size="sm" asChild className="no-underline!">
            <Link to="/t/$teamSlug/orgs/$orgLogin" params={{ teamSlug: team.slug, orgLogin: outcome.login }}>
              Choose repositories
            </Link>
          </Button>
        </AlertDescription>
        {dismiss}
      </Alert>
    )
  }
  if (outcome.kind === 'pending') {
    return (
      <Alert>
        <ClockIcon />
        <AlertTitle>Waiting for an organisation owner</AlertTitle>
        <AlertDescription>
          <p>
            Only owners can install GitHub Apps on an organisation, so GitHub has sent them your request. Once one
            approves it, come back here: it shows up under “Ready to connect”.
          </p>
        </AlertDescription>
        {dismiss}
      </Alert>
    )
  }
  const text = ERROR_TEXT[outcome.error]
  const action =
    outcome.error === 'github_reauth_required' ? (
      <Button size="sm" variant="outline" asChild className="no-underline!">
        <a href={signInAgainHref(`/t/${team.slug}/orgs`)}>Sign in with GitHub</a>
      </Button>
    ) : outcome.error === 'missing_installation' ||
      outcome.error === 'github_unavailable' ||
      outcome.error === 'unknown' ? (
      <Button size="sm" variant="outline" asChild className="no-underline!">
        <a href={installHref(team.slug)}>Connect organisation</a>
      </Button>
    ) : null
  return (
    <Alert>
      <CircleAlertIcon className="text-destructive" />
      <AlertTitle>{text.title}</AlertTitle>
      <AlertDescription>
        <p>{text.body}</p>
        {action}
      </AlertDescription>
      {dismiss}
    </Alert>
  )
}

// ── installations nobody has linked ────────────────────────────────────────────────────────────

export type UnlinkedState =
  | { status: 'loading' }
  | { status: 'ok'; installations: UnlinkedInstallation[] }
  | { status: 'reauth' }
  | { status: 'unavailable' }

/** Admins only: asks GitHub (via the server) which installations this user could connect. */
export function useUnlinkedInstallations(enabled: boolean) {
  const { team } = useTeam()
  const fetchList = useServerFn(listUnlinkedInstallations)
  const [state, setState] = useState<UnlinkedState>({ status: enabled ? 'loading' : 'unavailable' })
  const load = useCallback(async () => {
    if (!enabled) return
    try {
      setState(await fetchList({ data: { teamSlug: team.slug } }))
    } catch {
      setState({ status: 'unavailable' })
    }
  }, [enabled, fetchList, team.slug])
  useEffect(() => {
    void load()
  }, [load])
  return { state, reload: load }
}

function useLink(onLinked: () => void) {
  const { team } = useTeam()
  const navigate = useNavigate()
  const action = useAction(linkInstallation)
  const [linking, setLinking] = useState<number | null>(null)
  const [reauth, setReauth] = useState(false)
  async function link(installationId: number) {
    setLinking(installationId)
    const result = await action.run({ data: { teamSlug: team.slug, installationId } })
    setLinking(null)
    if (!result) return
    if (!result.ok) {
      setReauth(true)
      return
    }
    onLinked()
    toast.success(`${result.accountLogin} connected`)
    await navigate({
      to: '/t/$teamSlug/orgs/$orgLogin',
      params: { teamSlug: team.slug, orgLogin: result.accountLogin },
    })
  }
  return { link, linking, reauth }
}

function InstallationItem({
  inst,
  action,
}: {
  inst: Pick<UnlinkedInstallation, 'accountLogin' | 'accountType' | 'avatarUrl' | 'repositorySelection' | 'suspended'>
  action: ReactNode
}) {
  return (
    <Item variant="outline" className="bg-card">
      <ItemMedia>
        <GitHubAvatar
          login={inst.accountLogin}
          src={inst.avatarUrl}
          size="lg"
          shape={accountAvatarShape(inst.accountType)}
        />
      </ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle className="max-w-full">
          <span className="truncate font-mono">{inst.accountLogin}</span>
          {inst.suspended ? (
            <Badge variant="outline" className="font-normal">
              Suspended
            </Badge>
          ) : null}
        </ItemTitle>
        <ItemDescription>
          {accountTypeLabel(inst.accountType)} ·{' '}
          {inst.repositorySelection === 'all' ? 'all repositories' : 'selected repositories'}
        </ItemDescription>
      </ItemContent>
      <ItemActions>{action}</ItemActions>
    </Item>
  )
}

/**
 * `?claim=<installationId>`: the user installed the App on github.com and has several teams, so
 * squash asks which one gets it. Offers to connect it here.
 */
export function ClaimInstallationCard({
  installationId,
  unlinked,
  onDone,
  onLinked,
}: {
  installationId: number
  unlinked: UnlinkedState
  onDone: () => void
  onLinked: () => void
}) {
  const { team, can } = useTeam()
  const { link, linking, reauth } = useLink(onLinked)
  const inst =
    unlinked.status === 'ok' ? unlinked.installations.find((i) => i.installationId === installationId) : undefined
  const signIn = signInAgainHref(`/t/${team.slug}/orgs?claim=${installationId}`)
  const dismiss = (
    <AlertAction>
      <Button variant="ghost" size="icon-xs" aria-label="Dismiss" onClick={onDone}>
        <XIcon />
      </Button>
    </AlertAction>
  )

  let body: ReactNode
  if (!can('admin')) {
    body = <p>Only team admins can connect organisations. Ask an admin of {team.name} to connect it.</p>
  } else if (unlinked.status === 'loading') {
    body = (
      <p className="flex items-center gap-2">
        <Spinner /> Checking with GitHub…
      </p>
    )
  } else if (unlinked.status === 'reauth' || reauth) {
    body = (
      <>
        <p>squash needs to check with GitHub that you can see this installation. Sign in with GitHub again first.</p>
        <Button size="sm" variant="outline" asChild className="no-underline!">
          <a href={signIn}>Sign in with GitHub</a>
        </Button>
      </>
    )
  } else if (unlinked.status === 'unavailable') {
    body = (
      <>
        <p>GitHub isn’t responding, so squash can’t check this installation yet.</p>
        <Button
          size="sm"
          variant="outline"
          className=""
          disabled={linking !== null}
          onClick={() => link(installationId)}
        >
          Try connecting anyway
        </Button>
      </>
    )
  } else if (!inst) {
    body = (
      <p>
        That installation isn’t available to connect. It may already be connected to a team, or your GitHub account
        can’t see it.
      </p>
    )
  } else {
    body = (
      <div className="mt-2">
        <InstallationItem
          inst={inst}
          action={
            <Button size="sm" disabled={linking !== null} onClick={() => link(installationId)}>
              {linking === installationId ? <Spinner data-icon="inline-start" /> : null}
              Connect to {team.name}
            </Button>
          }
        />
      </div>
    )
  }

  return (
    <Alert>
      <PlusIcon />
      <AlertTitle>Connect the account you just installed squash on?</AlertTitle>
      <AlertDescription className="text-pretty">{body}</AlertDescription>
      {dismiss}
    </Alert>
  )
}

/** Installations the user can see that no team has connected, each with a one-click Connect. */
export function UnlinkedInstallations({
  unlinked,
  exclude,
  onLinked,
}: {
  unlinked: UnlinkedState
  /** An installation shown elsewhere (the claim card); also hides the sign-in hint, which that card covers. */
  exclude?: number
  onLinked: () => void
}) {
  const { team } = useTeam()
  const { link, linking, reauth } = useLink(onLinked)
  if (unlinked.status === 'reauth' || reauth) {
    if (exclude !== undefined) return null
    return (
      <p className="text-xs text-muted-foreground">
        Installed squash on GitHub and don’t see it here?{' '}
        <a
          href={signInAgainHref(`/t/${team.slug}/orgs`)}
          className="underline underline-offset-4 hover:text-foreground"
        >
          Sign in with GitHub again
        </a>{' '}
        to find it.
      </p>
    )
  }
  if (unlinked.status !== 'ok') return null
  const list = unlinked.installations.filter((i) => i.installationId !== exclude)
  if (list.length === 0) return null
  return (
    <Section
      title="Ready to connect"
      description="The squash App is installed on these accounts, but no team has connected them yet."
    >
      <ItemGroup className="gap-2">
        {list.map((inst) => (
          <InstallationItem
            key={inst.installationId}
            inst={inst}
            action={
              <Button size="sm" variant="outline" disabled={linking !== null} onClick={() => link(inst.installationId)}>
                {linking === inst.installationId ? <Spinner data-icon="inline-start" /> : null}
                Connect
              </Button>
            }
          />
        ))}
      </ItemGroup>
    </Section>
  )
}
