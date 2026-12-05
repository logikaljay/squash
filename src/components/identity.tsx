import { LockIcon } from 'lucide-react'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { cn } from '@/lib/utils'

// Who/what something is: GitHub accounts, repositories and people. Wrap in a <Link> yourself
// when it should navigate; these render no links so they nest anywhere.

const AVATAR_SIZES = { xs: 'size-4', sm: 'size-5', md: 'size-6', lg: 'size-8', xl: 'size-10' } as const
type AvatarSize = keyof typeof AVATAR_SIZES

/**
 * Avatar for a GitHub user or account. Organisations get rounded squares (as on GitHub),
 * people get circles. Falls back to the first letter when there is no image.
 */
export function GitHubAvatar({
  login,
  src,
  size = 'md',
  shape = 'circle',
  className,
}: {
  login: string
  src?: string | null
  size?: AvatarSize
  shape?: 'circle' | 'square'
  className?: string
}) {
  const square = shape === 'square'
  return (
    <Avatar className={cn(AVATAR_SIZES[size], square && 'rounded-md after:rounded-md', className)}>
      {src ? <AvatarImage src={src} alt="" className={cn(square && 'rounded-md')} /> : null}
      <AvatarFallback
        className={cn(
          'font-mono text-[0.65em] font-medium uppercase',
          square && 'rounded-md',
          size === 'xl' || size === 'lg' ? 'text-sm' : 'text-[10px]',
        )}
      >
        {login.slice(0, 1)}
      </AvatarFallback>
    </Avatar>
  )
}

export type GitHubAccountType = 'Organization' | 'User'

/** GitHub draws organisations as rounded squares and people (personal accounts) as circles. */
export function accountAvatarShape(accountType: GitHubAccountType): 'square' | 'circle' {
  return accountType === 'Organization' ? 'square' : 'circle'
}

/** An organisation or personal GitHub account: avatar + login. */
export function OrgIdentity({
  login,
  avatarUrl,
  accountType = 'Organization',
  size = 'md',
  wrap = false,
  className,
}: {
  login: string
  avatarUrl?: string | null
  accountType?: GitHubAccountType
  size?: AvatarSize
  /** Break a long login over lines instead of truncating it (page titles, where it is the point). */
  wrap?: boolean
  className?: string
}) {
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-2', className)}>
      <GitHubAvatar login={login} src={avatarUrl} size={size} shape={accountAvatarShape(accountType)} />
      <span className={cn('font-mono font-medium', wrap ? 'min-w-0 [overflow-wrap:anywhere]' : 'truncate')}>
        {login}
      </span>
    </span>
  )
}

/**
 * `owner/name`, with the owner muted. Shows a lock for private repos. Pass `avatarUrl` (even
 * `null`) to show the owner's avatar, and the owner's `accountType` so a personal account gets a
 * circle rather than an organisation's square.
 */
export function RepoIdentity({
  owner,
  name,
  avatarUrl,
  accountType = 'Organization',
  isPrivate,
  showOwner = true,
  size = 'sm',
  wrap = false,
  className,
}: {
  owner: string
  name: string
  avatarUrl?: string | null
  /** The owner's GitHub account type (`OrgSummary.accountType`). */
  accountType?: GitHubAccountType
  isPrivate?: boolean
  showOwner?: boolean
  size?: AvatarSize
  /** Break a long name over lines instead of truncating it (page titles). */
  wrap?: boolean
  className?: string
}) {
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-2', className)}>
      {avatarUrl !== undefined ? (
        <GitHubAvatar login={owner} src={avatarUrl} size={size} shape={accountAvatarShape(accountType)} />
      ) : null}
      <span className={cn('min-w-0 font-mono', wrap ? '[overflow-wrap:anywhere]' : 'truncate')}>
        {showOwner ? <span className="text-muted-foreground">{owner}/</span> : null}
        <span className="font-medium">{name}</span>
      </span>
      {isPrivate ? <LockIcon aria-label="Private" className="size-3 shrink-0 text-muted-foreground" /> : null}
    </span>
  )
}

/** A person: avatar + login (+ name, muted). */
export function UserIdentity({
  login,
  name,
  avatarUrl,
  size = 'sm',
  className,
}: {
  login: string
  name?: string | null
  avatarUrl?: string | null
  size?: AvatarSize
  className?: string
}) {
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-2', className)}>
      <GitHubAvatar login={login} src={avatarUrl} size={size} />
      <span className="min-w-0 truncate">
        <span className="font-medium">{login}</span>
        {name ? <span className="text-muted-foreground"> · {name}</span> : null}
      </span>
    </span>
  )
}
