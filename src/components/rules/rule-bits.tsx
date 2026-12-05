import { Link } from '@tanstack/react-router'
import {
  AtSignIcon,
  Building2Icon,
  FolderGit2Icon,
  LightbulbIcon,
  PencilLineIcon,
  TriangleAlertIcon,
  UsersIcon,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { InlineCode } from '@/components/inline-code'
import { formatNumber, pluralize } from '@/lib/format'
import { cn } from '@/lib/utils'
import type { RuleStats, RuleView } from '@/server/rules/service'

// Small, quiet pieces shared by the rules pages: where a rule applies, where it came from, how it
// performs. Colour only where it means something (resolved vs dismissed).

export const SCOPE_ICON = { team: UsersIcon, org: Building2Icon, repo: FolderGit2Icon } as const

/** Where the rule applies: "Team", an org login, or `owner/repo` (mono, linked to the repo's rules tab). */
export function RuleScope({
  rule,
  teamSlug,
  link = true,
  className,
}: {
  rule: Pick<RuleView, 'scope' | 'scopeLabel' | 'scopeRef'>
  teamSlug: string
  link?: boolean
  className?: string
}) {
  const Icon = SCOPE_ICON[rule.scope]
  const label =
    rule.scope === 'team' ? (
      <span>Whole team</span>
    ) : (
      <span className="min-w-0 truncate font-mono text-xs">{rule.scopeLabel}</span>
    )
  const body = (
    <>
      <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      {label}
    </>
  )
  const cls = cn('inline-flex min-w-0 items-center gap-1.5', className)
  if (link && rule.scope === 'repo' && rule.scopeRef.orgLogin && rule.scopeRef.repoName) {
    return (
      <Link
        to="/t/$teamSlug/orgs/$orgLogin/$repoName/rules"
        params={{ teamSlug, orgLogin: rule.scopeRef.orgLogin, repoName: rule.scopeRef.repoName }}
        className={cn(cls, 'hover:underline')}
        onClick={(e) => e.stopPropagation()}
      >
        {body}
      </Link>
    )
  }
  return (
    <span className={cls} title={rule.scope === 'org' ? `Organisation ${rule.scopeLabel}` : undefined}>
      {body}
    </span>
  )
}

/** Path globs as small mono chips. */
export function GlobChips({ globs, max = 3, className }: { globs: string[]; max?: number; className?: string }) {
  if (globs.length === 0) return null
  const shown = globs.slice(0, max)
  return (
    <span className={cn('inline-flex min-w-0 flex-wrap items-center gap-1', className)}>
      {shown.map((g) => (
        <code
          key={g}
          className="max-w-full truncate rounded-sm border bg-muted/50 px-1 py-px text-[0.6875rem] leading-4"
        >
          {g}
        </code>
      ))}
      {globs.length > max ? <span className="text-xs text-muted-foreground">+{globs.length - max}</span> : null}
    </span>
  )
}

const ORIGIN = {
  manual: { icon: PencilLineIcon, label: 'Written here' },
  learned: { icon: LightbulbIcon, label: 'Learned' },
  remember: { icon: AtSignIcon, label: 'Remembered' },
} as const

/** Where a rule came from: written in squash, learned from PRs, or `@squash remember`. */
export function RuleOrigin({
  rule,
  detailed = false,
  className,
}: {
  rule: Pick<RuleView, 'source' | 'createdBy' | 'evidence'>
  /** Add who/where: "by alice-chen", "from a PR comment". */
  detailed?: boolean
  className?: string
}) {
  const o = ORIGIN[rule.source]
  let detail: ReactNode = null
  if (detailed) {
    if (rule.source === 'remember') {
      const who = rule.evidence?.authorLogin
      const url = rule.evidence?.sourceUrl
      detail = (
        <>
          {' '}
          with <code className="text-xs">@squash remember</code>
          {who ? (
            <>
              {' '}
              by <span className="font-mono text-xs">{who}</span>
            </>
          ) : null}
          {url ? (
            <>
              {' '}
              ·{' '}
              <a href={url} target="_blank" rel="noreferrer noopener" className="underline underline-offset-2">
                view comment
              </a>
            </>
          ) : null}
        </>
      )
    } else if (rule.createdBy) {
      detail = (
        <>
          {rule.source === 'learned' ? ', accepted by ' : ' by '}
          <span className="font-mono text-xs">{rule.createdBy.login}</span>
        </>
      )
    }
  }
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-1.5', className)}>
      <o.icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0">
        {o.label}
        {detail}
      </span>
    </span>
  )
}

/** A rule whose closed findings are mostly dismissed is probably wrong or too vague. */
export function isNoisy(stats: RuleStats): boolean {
  const closed = stats.resolved + stats.dismissed
  return closed >= 3 && stats.dismissed / closed >= 0.5
}

/**
 * Findings attributed to a rule: a tiny resolved/open/dismissed bar and the numbers. A noisy rule
 * (mostly dismissed) gets a warning so it stands out without a dashboard.
 */
export function RulePerformance({
  stats,
  compact = false,
  className,
}: {
  stats: RuleStats
  compact?: boolean
  className?: string
}) {
  if (stats.findings === 0) {
    return <span className={cn('text-xs text-muted-foreground', className)}>No findings yet</span>
  }
  const noisy = isNoisy(stats)
  const pct = (n: number) => `${(n / stats.findings) * 100}%`
  const summary = `${pluralize(stats.findings, 'finding')}: ${formatNumber(stats.resolved)} resolved, ${formatNumber(stats.open)} open, ${formatNumber(stats.dismissed)} dismissed`
  return (
    <span className={cn('inline-flex min-w-0 flex-col gap-1', className)} title={summary}>
      <span className="sr-only">{summary}</span>
      <span aria-hidden className="flex items-center gap-2">
        <span className="flex h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-foreground/10">
          <span className="h-full bg-success" style={{ width: pct(stats.resolved) }} />
          <span className="h-full bg-foreground/25" style={{ width: pct(stats.open) }} />
          <span className="h-full bg-destructive" style={{ width: pct(stats.dismissed) }} />
        </span>
        <span className="num font-mono text-xs">{formatNumber(stats.findings)}</span>
      </span>
      {compact && !noisy ? null : (
        <span aria-hidden className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
          {noisy ? (
            <span className="inline-flex items-center gap-1 font-medium text-foreground">
              <TriangleAlertIcon className="size-3 text-warning" />
              Mostly dismissed
            </span>
          ) : null}
          {compact ? null : (
            <span className="num">
              {formatNumber(stats.resolved)} resolved · {formatNumber(stats.dismissed)} dismissed
            </span>
          )}
        </span>
      )}
    </span>
  )
}

/**
 * The rule text as written, line breaks kept. Rules are instructions in prose, so they read in the
 * body face like other prose; `backtick spans` render as code. Never interpreted as HTML.
 */
export function RuleContent({ content, clamp, className }: { content: string; clamp?: boolean; className?: string }) {
  return (
    <p
      className={cn(
        'text-pretty whitespace-pre-wrap text-foreground/90 [overflow-wrap:anywhere]',
        clamp && 'line-clamp-2',
        className,
      )}
    >
      <InlineCode text={content} />
    </p>
  )
}
