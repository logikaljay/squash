import { Link } from '@tanstack/react-router'
import { ArrowRightIcon, InboxIcon, LightbulbIcon } from 'lucide-react'
import { EmptyState } from '@/components/empty-state'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { LearningStatus } from '@/server/rules/service'

// Learned rules: how learning works, whether it is on, and what to do about it.

function where(status: LearningStatus): string {
  const labels = status.enabledIn.map((s) => s.label)
  if (labels.length <= 2) return labels.join(' and ')
  return `${labels.slice(0, 2).join(', ')} and ${labels.length - 2} more`
}

function isOn(status: LearningStatus): boolean {
  return status.team || status.enabledIn.length > 0
}

/** One sentence on where learning is on. */
export function learningSummary(status: LearningStatus): string {
  if (status.team) return 'Suggestions are on for the team.'
  if (status.enabledIn.length) return `Suggestions are off for the team, but on for ${where(status)}.`
  return 'Suggestions are off.'
}

function SettingsLink({ teamSlug, children }: { teamSlug: string; children: React.ReactNode }) {
  return (
    <Link to="/t/$teamSlug/settings" params={{ teamSlug }} className="font-medium underline underline-offset-2">
      {children}
    </Link>
  )
}

/** "How learning works", once, above the suggestions inbox. */
export function LearningExplainer({
  status,
  teamSlug,
  className,
}: {
  status: LearningStatus
  teamSlug: string
  className?: string
}) {
  const on = isOn(status)
  return (
    <aside
      aria-label="How learning works"
      className={cn('flex flex-col gap-2 rounded-lg border bg-muted/30 p-4 sm:flex-row sm:gap-3', className)}
    >
      <LightbulbIcon aria-hidden className="size-4 shrink-0 text-muted-foreground sm:mt-0.5" />
      <div className="flex min-w-0 flex-col gap-1.5">
        <p className="text-pretty">
          When a pull request closes, squash looks at what happened to its findings (fixed, or dismissed as wrong) and
          at what reviewers asked for, and may suggest a rule.{' '}
          <strong className="font-medium">Suggestions do nothing until an admin accepts them.</strong>
        </p>
        <p className="flex flex-wrap items-center gap-x-1.5 text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden
              className={cn('size-1.5 rounded-full', on ? 'bg-success' : 'border border-muted-foreground')}
            />
            {learningSummary(status)}
          </span>
          {status.team && !status.teamHasModel ? <span>It needs a model to run.</span> : null}
          <span>
            Controlled by <SettingsLink teamSlug={teamSlug}>Suggest rules</SettingsLink> in review settings.
          </span>
        </p>
      </div>
    </aside>
  )
}

/** The inbox is empty: say why, and how to get suggestions if learning is off. */
export function LearningEmptyState({
  status,
  teamSlug,
  canEdit,
}: {
  status: LearningStatus
  teamSlug: string
  canEdit: boolean
}) {
  if (!isOn(status)) {
    return (
      <EmptyState
        icon={LightbulbIcon}
        title="Suggestions are off"
        description={
          canEdit
            ? 'When a pull request closes, squash can suggest rules from what your reviewers fix, dismiss and ask for. Nothing counts until an admin accepts it. Turn on “Suggest rules” in the review settings to start.'
            : 'When a pull request closes, squash can suggest rules from what your reviewers fix, dismiss and ask for. An admin can turn on “Suggest rules” in the review settings.'
        }
        action={
          canEdit ? (
            <Button asChild variant="outline">
              <Link to="/t/$teamSlug/settings" params={{ teamSlug }}>
                Open review settings
                <ArrowRightIcon data-icon="inline-end" />
              </Link>
            </Button>
          ) : null
        }
      />
    )
  }
  return (
    <EmptyState
      icon={InboxIcon}
      title="Nothing waiting"
      description="No suggestions right now. squash looks for patterns each time a pull request closes; quiet means your rules are keeping up."
    />
  )
}
