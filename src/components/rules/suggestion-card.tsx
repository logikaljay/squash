import { CheckIcon, ExternalLinkIcon, GitPullRequestIcon, MessageSquareIcon, PencilIcon, XIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { SquashMark } from '@/components/brand'
import { InlineCode } from '@/components/inline-code'
import { RelativeTime } from '@/components/relative-time'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useAction } from '@/hooks/use-action'
import { cn } from '@/lib/utils'
import { acceptSuggestion, dismissSuggestion } from '@/server/fns/rules'
import type { RuleView } from '@/server/rules/service'
import { GlobChips, RuleContent, RuleScope } from './rule-bits'
import { DeleteRuleButton, Warnings } from './rule-editor'

const SIGNAL_LABEL: Record<string, string> = {
  dismissed: 'Dismissed',
  fixed: 'Fixed',
  reaction: 'Thumbs down',
  resolved: 'Resolved',
}

const COMMENT_KIND: Record<string, string> = {
  reply_to_squash: 'replying to squash',
  human_review: 'in review',
}

/** An external link that never runs untrusted markup: the text is always a plain string or a node we build. */
function Ext({ href, children, className }: { href?: string; children: ReactNode; className?: string }) {
  const safe = href && /^https?:\/\//i.test(href) ? href : undefined
  if (!safe) return <span className={className}>{children}</span>
  return (
    <a
      href={safe}
      target="_blank"
      rel="noreferrer noopener"
      className={cn('underline-offset-2 hover:underline', className)}
    >
      {children}
    </a>
  )
}

/** Why squash suggested this rule. Every string in here may come from a PR: plain text only. */
export function Evidence({ rule }: { rule: RuleView }) {
  const e = rule.evidence
  if (!e) return null
  const prs = e.pullRequests ?? []
  const findings = e.findings ?? []
  const comments = e.comments ?? []
  if (!e.rationale && !prs.length && !findings.length && !comments.length) return null
  return (
    <div className="flex flex-col gap-3">
      <h4 className="text-xs font-medium text-muted-foreground">Why squash suggests it</h4>
      {e.rationale ? <p className="text-pretty whitespace-pre-line">{e.rationale}</p> : null}
      {prs.length || findings.length ? (
        <ul className="flex flex-col gap-1.5">
          {prs.map((pr) => (
            <li key={pr.url} className="flex min-w-0 items-start gap-2">
              <GitPullRequestIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
              <Ext href={pr.url} className="min-w-0">
                <span className="font-mono text-xs text-muted-foreground">
                  {pr.repoFullName}#{pr.number}
                </span>
                {pr.title ? <span className="ml-1.5">{pr.title}</span> : null}
              </Ext>
            </li>
          ))}
          {findings.map((f) => (
            <li key={f.id} className="flex min-w-0 items-start gap-2">
              <SquashMark className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0">
                <Ext href={f.url}>
                  <InlineCode text={f.title} />
                </Ext>
                <span className="ml-1.5 text-xs text-muted-foreground">
                  {SIGNAL_LABEL[f.signal ?? f.status] ?? f.signal ?? f.status}
                  {f.path ? (
                    <>
                      {' · '}
                      <span className="font-mono">{f.path}</span>
                    </>
                  ) : null}
                </span>
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {comments.length ? (
        <ul className="flex flex-col gap-2">
          {comments.map((c, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: excerpts have no id and never reorder
            <li key={i} className="flex min-w-0 flex-col gap-1 rounded-md bg-muted/50 px-3 py-2">
              <span className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                <MessageSquareIcon aria-hidden className="size-3" />
                <span className="font-mono text-foreground">{c.author}</span>
                {c.kind && COMMENT_KIND[c.kind] ? <span>{COMMENT_KIND[c.kind]}</span> : null}
                {c.url ? (
                  <Ext href={c.url} className="inline-flex items-center gap-0.5">
                    view
                    <ExternalLinkIcon aria-hidden className="size-3" />
                  </Ext>
                ) : null}
              </span>
              <p className="text-pretty whitespace-pre-line [overflow-wrap:anywhere]">{c.body}</p>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/**
 * One learned-rule suggestion in the inbox: the rule, the evidence, warnings right above the
 * actions. Admins accept, edit-then-accept or dismiss; members read.
 */
export function SuggestionCard({
  teamSlug,
  rule,
  canEdit,
  onEdit,
}: {
  teamSlug: string
  rule: RuleView
  canEdit: boolean
  onEdit: (rule: RuleView) => void
}) {
  const accept = useAction(acceptSuggestion, { success: 'Suggestion accepted' })
  const dismiss = useAction(dismissSuggestion, { success: 'Suggestion dismissed' })
  const dismissed = rule.status === 'dismissed'
  const warnings = rule.evidence?.warnings ?? []
  const busy = accept.pending || dismiss.pending
  return (
    <article
      aria-labelledby={`sg-${rule.id}`}
      className={cn('flex flex-col rounded-lg border bg-card shadow-xs', dismissed && 'bg-transparent shadow-none')}
    >
      <div className="flex flex-col gap-3 p-4">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <RuleScope rule={rule} teamSlug={teamSlug} className="text-foreground" />
          <span>
            Suggested <RelativeTime date={rule.createdAt} />
          </span>
          {dismissed ? (
            <Badge variant="outline" className="font-normal">
              Dismissed
            </Badge>
          ) : null}
        </header>
        <h3 id={`sg-${rule.id}`} className="font-medium text-pretty">
          {rule.name}
        </h3>
        <div className="rounded-md border bg-muted/30 px-3 py-2.5">
          <RuleContent content={rule.content} />
        </div>
        {rule.pathGlobs.length ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            Only for <GlobChips globs={rule.pathGlobs} max={10} />
          </div>
        ) : null}
      </div>
      <div className="border-t px-4 py-3.5">
        <Evidence rule={rule} />
      </div>
      {canEdit || warnings.length ? (
        <footer className="flex flex-col gap-3 border-t bg-muted/20 px-4 py-3">
          {warnings.length && !dismissed ? <Warnings warnings={warnings} /> : null}
          {canEdit ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant={warnings.length ? 'outline' : 'default'}
                disabled={busy}
                onClick={() => accept.run({ data: { teamSlug, ruleId: rule.id } })}
              >
                {accept.pending ? <Spinner data-icon="inline-start" /> : <CheckIcon data-icon="inline-start" />}
                {dismissed ? 'Accept anyway' : 'Accept'}
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => onEdit(rule)}>
                <PencilIcon data-icon="inline-start" />
                Edit and accept
              </Button>
              {dismissed ? (
                <DeleteRuleButton teamSlug={teamSlug} rule={rule} label="Forget" />
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-muted-foreground"
                  disabled={busy}
                  onClick={() => dismiss.run({ data: { teamSlug, ruleId: rule.id } })}
                >
                  {dismiss.pending ? <Spinner data-icon="inline-start" /> : <XIcon data-icon="inline-start" />}
                  Dismiss
                </Button>
              )}
            </div>
          ) : null}
        </footer>
      ) : null}
    </article>
  )
}
