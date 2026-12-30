import {
  CircleArrowRightIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleMinusIcon,
  CircleSlashIcon,
  CircleXIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  LoaderCircleIcon,
  type LucideIcon,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
  FindingStatus,
  PrState,
  ReviewStatus,
  SEVERITY_RANK,
  Severity,
  type FindingStatus as TFindingStatus,
  type PrState as TPrState,
  type ReviewStatus as TReviewStatus,
  type Severity as TSeverity,
} from '@/lib/enums'
import { RISK_LEVEL_LABELS, riskLevel } from '@/lib/risk'
import { ROLE_LABELS, type Role } from '@/lib/roles'
import { cn } from '@/lib/utils'

// Status semantics. Every state has an icon or shape AND a label, never colour alone, so they
// read the same for colour-blind users and in both themes. Labels come from src/lib/enums.ts.

const SEVERITY_COLOR: Record<TSeverity, string> = {
  critical: 'bg-severity-critical',
  high: 'bg-severity-high',
  medium: 'bg-severity-medium',
  low: 'bg-severity-low',
}

/** Background utility for a severity (charts, legends, bars). */
export function severityBg(severity: TSeverity): string {
  return SEVERITY_COLOR[severity]
}

/** Four pips, filled from the left: critical ▮▮▮▮, high ▮▮▮▯, medium ▮▮▯▯, low ▮▯▯▯. */
export function SeverityPips({ severity, className }: { severity: TSeverity; className?: string }) {
  const filled = 4 - SEVERITY_RANK[severity]
  return (
    <span aria-hidden className={cn('inline-flex items-center gap-[2px]', className)}>
      {[0, 1, 2, 3].map((i) => (
        <span
          key={i}
          className={cn('h-2.5 w-[3px] rounded-full', i < filled ? SEVERITY_COLOR[severity] : 'bg-foreground/15')}
        />
      ))}
    </span>
  )
}

/** Severity of a finding. `compact` shows pips only (label in a tooltip and for screen readers). */
export function SeverityBadge({
  severity,
  compact = false,
  className,
}: {
  severity: TSeverity
  compact?: boolean
  className?: string
}) {
  const label = Severity.label(severity)
  if (compact) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className={cn('inline-flex h-5 items-center', className)}>
            <SeverityPips severity={severity} />
            <span className="sr-only">{label}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    )
  }
  return (
    <Badge variant="outline" className={cn('gap-1.5 pl-1.5 font-medium', className)} data-severity={severity}>
      <SeverityPips severity={severity} />
      {label}
    </Badge>
  )
}

interface StatusStyle {
  icon: LucideIcon
  className: string
  spin?: boolean
}

function StatusBadge({ style, label, className }: { style: StatusStyle; label: string; className?: string }) {
  const Icon = style.icon
  return (
    <Badge variant="outline" className={cn('gap-1 pl-1.5 font-normal', className)}>
      <Icon data-icon="inline-start" className={cn(style.className, style.spin && 'animate-spin')} />
      {label}
    </Badge>
  )
}

const REVIEW_STATUS_STYLE: Record<TReviewStatus, StatusStyle> = {
  queued: { icon: CircleDashedIcon, className: 'text-muted-foreground' },
  running: { icon: LoaderCircleIcon, className: 'text-info', spin: true },
  completed: { icon: CircleCheckIcon, className: 'text-success' },
  failed: { icon: CircleXIcon, className: 'text-destructive' },
  skipped: { icon: CircleMinusIcon, className: 'text-muted-foreground' },
  superseded: { icon: CircleArrowRightIcon, className: 'text-muted-foreground' },
}

export function ReviewStatusBadge({ status, className }: { status: TReviewStatus; className?: string }) {
  return <StatusBadge style={REVIEW_STATUS_STYLE[status]} label={ReviewStatus.label(status)} className={className} />
}

const FINDING_STATUS_STYLE: Record<TFindingStatus, StatusStyle> = {
  open: { icon: CircleDotIcon, className: 'text-warning' },
  resolved: { icon: CircleCheckIcon, className: 'text-success' },
  dismissed: { icon: CircleSlashIcon, className: 'text-muted-foreground' },
}

export function FindingStatusBadge({ status, className }: { status: TFindingStatus; className?: string }) {
  return <StatusBadge style={FINDING_STATUS_STYLE[status]} label={FindingStatus.label(status)} className={className} />
}

const PR_STATE_STYLE: Record<TPrState | 'draft', StatusStyle> = {
  open: { icon: GitPullRequestIcon, className: 'text-success' },
  draft: { icon: GitPullRequestDraftIcon, className: 'text-muted-foreground' },
  merged: { icon: GitMergeIcon, className: 'text-merged' },
  closed: { icon: GitPullRequestClosedIcon, className: 'text-destructive' },
}

/** GitHub-style PR state. Pass `draft` for open drafts. */
export function PrStateBadge({ state, draft, className }: { state: TPrState; draft?: boolean; className?: string }) {
  const key = state === 'open' && draft ? 'draft' : state
  return (
    <StatusBadge
      style={PR_STATE_STYLE[key]}
      label={key === 'draft' ? 'Draft' : PrState.label(state)}
      className={className}
    />
  )
}

/** Just the PR state icon, e.g. in front of a PR title in a table. */
export function PrStateIcon({ state, draft, className }: { state: TPrState; draft?: boolean; className?: string }) {
  const key = state === 'open' && draft ? 'draft' : state
  const style = PR_STATE_STYLE[key]
  const Icon = style.icon
  return (
    <Icon
      role="img"
      aria-label={key === 'draft' ? 'Draft' : PrState.label(state)}
      className={cn('size-4 shrink-0', style.className, className)}
    />
  )
}

/** Risk score bucket (1–10) as a severity, for colouring. */
export function riskSeverity(score: number): TSeverity {
  if (score >= 9) return 'critical'
  if (score >= 7) return 'high'
  if (score >= 4) return 'medium'
  return 'low'
}

/** "7/10" with a ten-step meter. */
export function RiskScore({ score, className }: { score: number | null | undefined; className?: string }) {
  if (score == null) return <span className={cn('text-muted-foreground', className)}>—</span>
  const s = Math.max(1, Math.min(10, Math.round(score)))
  const sev = riskSeverity(s)
  return (
    <span
      className={cn('inline-flex items-center gap-2', className)}
      title={`${RISK_LEVEL_LABELS[riskLevel(s)]}: ${s} of 10`}
    >
      <span aria-hidden className="flex h-1.5 w-12 overflow-hidden rounded-full bg-foreground/10">
        <span className={cn('h-full rounded-full', SEVERITY_COLOR[sev])} style={{ width: `${s * 10}%` }} />
      </span>
      <span className="num font-mono text-xs">
        {s}
        <span className="text-muted-foreground">/10</span>
      </span>
    </span>
  )
}

export function RoleBadge({ role, className }: { role: Role; className?: string }) {
  return (
    <Badge variant={role === 'member' ? 'outline' : 'secondary'} className={cn('font-normal', className)}>
      {ROLE_LABELS[role].label}
    </Badge>
  )
}
