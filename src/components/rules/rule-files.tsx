import { FileTextIcon } from 'lucide-react'
import { CodeBlock, CopyField } from '@/components/code'
import { cn } from '@/lib/utils'

export const STARTER_RULES_MD = `# Review rules

Rules for squash. Keep each one specific (what to flag),
checkable (visible in a diff) and say why.

## Money is integer cents
Amounts are integers in minor units. Flag float maths on
prices, totals or balances: rounding errors reach invoices.

## Tenant data is filtered by team
Every query on tenant tables filters by \`team_id\` from the
session, never from the request. A missing filter leaks one
customer's data to another.

## Outbound HTTP has a timeout
Calls to other services set an explicit timeout, so one slow
dependency can't stall the whole service.
`

/** How squash reads rules from the repository, with a copyable starter file. */
export function RuleFilesExplainer({ className }: { className?: string }) {
  return (
    <div className={cn('grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]', className)}>
      <div className="flex flex-col gap-4">
        <ul className="flex flex-col divide-y rounded-lg border bg-card">
          <li className="flex gap-3 p-3.5">
            <FileTextIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div className="flex min-w-0 flex-col gap-1">
              <code className="w-fit font-mono text-sm">.squash/rules.md</code>
              <p className="text-pretty text-muted-foreground">
                At the root, it applies to every pull request. In any directory, it applies to changes beneath that
                directory, after the root file, so deeper files can be more specific.
              </p>
            </div>
          </li>
          <li className="flex gap-3 p-3.5">
            <FileTextIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div className="flex min-w-0 flex-col gap-1">
              <code className="w-fit font-mono text-sm">.cursor/BUGBOT.md</code>
              <p className="text-pretty text-muted-foreground">
                Read the same way, so coming from Bugbot costs nothing: keep your files where they are. Where both
                exist, <code>.squash/rules.md</code> goes first.
              </p>
            </div>
          </li>
        </ul>
        <p className="text-pretty text-muted-foreground">
          Files are plain Markdown, read from the pull request’s branch. For pull requests from forks, squash reads them
          from the base branch instead, so a contributor can’t rewrite the rules their change is judged by. Rules
          written here come before rule files when space runs short.
        </p>
      </div>
      <CodeBlock path=".squash/rules.md" code={STARTER_RULES_MD} />
    </div>
  )
}

/** `@squash remember <fact>`: adding a repository rule from a pull request. */
export function RememberHint({ className }: { className?: string }) {
  return (
    <div className={cn('flex flex-col gap-2', className)}>
      <p className="text-pretty text-muted-foreground">
        Owners, members and collaborators can teach squash from a pull request: comment like this and squash replies
        with the rule it saved. It applies from the next review.
      </p>
      <CopyField value="@squash remember Webhook handlers must tolerate duplicate deliveries." className="max-w-xl" />
    </div>
  )
}
