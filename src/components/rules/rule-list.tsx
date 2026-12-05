import { ChevronRightIcon } from 'lucide-react'
import { useState } from 'react'
import { InlineCode } from '@/components/inline-code'
import { Switch } from '@/components/ui/switch'
import { useAction } from '@/hooks/use-action'
import { cn } from '@/lib/utils'
import { setRuleEnabled } from '@/server/fns/rules'
import type { RuleView } from '@/server/rules/service'
import { GlobChips, RuleOrigin, RulePerformance, RuleScope } from './rule-bits'

const GRID = 'md:grid md:grid-cols-[2.75rem_minmax(0,1fr)_10.5rem_8rem_10rem_1rem] md:items-center md:gap-x-4'

/** Column labels for a RuleList (desktop only). */
export function RuleListHeader({ showScope = true }: { showScope?: boolean }) {
  return (
    <div
      aria-hidden
      className={cn(
        'hidden h-9 border-b px-4 text-xs font-medium text-muted-foreground md:grid',
        GRID,
        !showScope && 'md:grid-cols-[2.75rem_minmax(0,1fr)_8rem_10rem_1rem]',
      )}
    >
      <span>On</span>
      <span>Rule</span>
      {showScope ? <span>Applies to</span> : null}
      <span>Origin</span>
      <span>Findings</span>
      <span />
    </div>
  )
}

/**
 * Rules as a framed list: on/off, name + first line + globs, scope, origin, performance. A row
 * opens the rule. Admins toggle in place; members see the state.
 */
export function RuleList({
  rules,
  teamSlug,
  canEdit,
  onOpen,
  showScope = true,
  header = true,
  className,
}: {
  rules: RuleView[]
  teamSlug: string
  canEdit: boolean
  onOpen: (rule: RuleView) => void
  showScope?: boolean
  header?: boolean
  className?: string
}) {
  return (
    <div className={cn('overflow-hidden rounded-lg border bg-card', className)}>
      {header ? <RuleListHeader showScope={showScope} /> : null}
      <ul className="divide-y">
        {rules.map((r) => (
          <RuleRow key={r.id} rule={r} teamSlug={teamSlug} canEdit={canEdit} onOpen={onOpen} showScope={showScope} />
        ))}
      </ul>
    </div>
  )
}

function firstLine(content: string): string {
  return (
    content
      .split('\n')
      .map((l) => l.replace(/^#+\s*|^[-*]\s+/, '').trim())
      .find((l) => l.length > 0) ?? ''
  )
}

function RuleRow({
  rule,
  teamSlug,
  canEdit,
  onOpen,
  showScope,
}: {
  rule: RuleView
  teamSlug: string
  canEdit: boolean
  onOpen: (rule: RuleView) => void
  showScope: boolean
}) {
  const toggle = useAction(setRuleEnabled, {
    success: (r) => (r.status === 'active' ? `“${r.name}” turned on` : `“${r.name}” turned off`),
  })
  const [optimistic, setOptimistic] = useState<boolean | null>(null)
  const on = optimistic ?? rule.status === 'active'
  const off = !on
  return (
    <li
      className={cn(
        'group relative flex flex-col gap-2 px-4 py-3 transition-colors hover:bg-muted/40',
        GRID,
        !showScope && 'md:grid-cols-[2.75rem_minmax(0,1fr)_8rem_10rem_1rem]',
      )}
    >
      <div className="order-last flex items-center gap-2 md:order-none">
        {canEdit ? (
          <Switch
            size="sm"
            checked={on}
            disabled={toggle.pending}
            aria-label={`${on ? 'Turn off' : 'Turn on'} “${rule.name}”`}
            className="relative z-10"
            onCheckedChange={async (v) => {
              setOptimistic(v)
              await toggle.run({ data: { teamSlug, ruleId: rule.id, enabled: v } })
              setOptimistic(null)
            }}
          />
        ) : (
          <span
            aria-hidden
            className={cn('size-2 rounded-full', on ? 'bg-success' : 'border border-muted-foreground')}
          />
        )}
        <span className={cn('text-xs text-muted-foreground', canEdit && 'md:hidden')}>{on ? 'On' : 'Off'}</span>
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <button
          type="button"
          onClick={() => onOpen(rule)}
          className="min-w-0 text-left font-medium text-pretty outline-none after:absolute after:inset-0 focus-visible:after:rounded-sm focus-visible:after:ring-2 focus-visible:after:ring-ring/50"
        >
          <span className={cn(off && 'text-muted-foreground')}>{rule.name}</span>
        </button>
        <p className={cn('truncate text-muted-foreground', off && 'opacity-70')}>
          <InlineCode text={firstLine(rule.content)} />
        </p>
        {rule.pathGlobs.length ? <GlobChips globs={rule.pathGlobs} className="mt-0.5" /> : null}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs md:contents">
        {showScope ? <RuleScope rule={rule} teamSlug={teamSlug} className="relative z-10 text-sm md:text-sm" /> : null}
        <RuleOrigin rule={rule} className="text-muted-foreground md:text-foreground" />
        <RulePerformance stats={rule.stats} />
      </div>
      <ChevronRightIcon
        aria-hidden
        className="hidden size-4 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 md:block"
      />
    </li>
  )
}
