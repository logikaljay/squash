import { createFileRoute, Link, notFound } from '@tanstack/react-router'
import { PlusIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { Section } from '@/components/page'
import { RememberHint, RuleFilesExplainer } from '@/components/rules/rule-files'
import { RuleList } from '@/components/rules/rule-list'
import { RuleSheetProvider, useRuleSheet } from '@/components/rules/rule-sheet-provider'
import { SuggestionCard } from '@/components/rules/suggestion-card'
import { Button } from '@/components/ui/button'
import { useTeam } from '@/hooks/use-team'
import { isAppError } from '@/lib/errors'
import { pageTitle, pluralize } from '@/lib/format'
import { cn } from '@/lib/utils'
import { repoRulesByName } from '@/server/fns/rules'
import type { RuleView } from '@/server/rules/service'

export const Route = createFileRoute('/_authed/t/$teamSlug/orgs/$orgLogin/$repoName/rules')({
  staticData: { crumb: { label: 'Rules' } },
  loader: async ({ params }) => {
    try {
      return await repoRulesByName({
        data: { teamSlug: params.teamSlug, orgLogin: params.orgLogin, repoName: params.repoName },
      })
    } catch (e) {
      if (isAppError(e, 'NOT_FOUND')) throw notFound()
      throw e
    }
  },
  head: ({ params }) => ({ meta: [{ title: pageTitle('Rules', `${params.orgLogin}/${params.repoName}`) }] }),
  component: RepoRulesTab,
})

function RepoRulesTab() {
  const { team, can } = useTeam()
  return (
    <RuleSheetProvider teamSlug={team.slug} canEdit={can('admin')}>
      <RepoRulesPage />
    </RuleSheetProvider>
  )
}

function RepoRulesPage() {
  const data = Route.useLoaderData()
  const { team, can } = useTeam()
  const sheet = useRuleSheet()
  const canEdit = can('admin')
  const { repo } = data
  const fullName = `${repo.orgLogin}/${repo.name}`
  const groups = {
    team: data.rules.filter((r) => r.scope === 'team'),
    org: data.rules.filter((r) => r.scope === 'org'),
    repo: data.rules.filter((r) => r.scope === 'repo'),
  }
  const addRule = () =>
    sheet.open({ mode: 'create', scope: { scope: 'repo', scopeId: repo.id, label: fullName }, lockScope: false })

  return (
    <>
      <Section
        title="What applies here"
        description={`The order squash reads them in when it reviews ${fullName}. Later rules are more specific.`}
        actions={
          canEdit && !repo.removed ? (
            <Button onClick={addRule}>
              <PlusIcon data-icon="inline-start" />
              Add repository rule
            </Button>
          ) : null
        }
      >
        <ol className="flex flex-col">
          <Stage
            n={1}
            title="Team rules"
            meta={groups.team.length ? pluralize(groups.team.length, 'rule') : undefined}
            note={
              <>
                Apply to every repository.{' '}
                <Link to="/t/$teamSlug/rules" params={{ teamSlug: team.slug }} className="underline underline-offset-2">
                  Manage team rules
                </Link>
              </>
            }
          >
            <Rules rules={groups.team} empty="No team rules." />
          </Stage>
          <Stage
            n={2}
            title={
              <>
                Organisation rules{' '}
                <span className="font-mono text-xs font-normal text-muted-foreground">{repo.orgLogin}</span>
              </>
            }
            meta={groups.org.length ? pluralize(groups.org.length, 'rule') : undefined}
            note={`Apply to every repository in ${repo.orgLogin}.`}
          >
            <Rules rules={groups.org} empty={`No rules for ${repo.orgLogin}.`} />
          </Stage>
          <Stage
            n={3}
            title="Repository rules"
            meta={groups.repo.length ? pluralize(groups.repo.length, 'rule') : undefined}
            note={
              <>
                Written here or saved with <code className="text-xs">@squash remember</code> on a pull request.
              </>
            }
          >
            <Rules
              rules={groups.repo}
              empty={
                canEdit ? (
                  <>
                    None yet.{' '}
                    <button type="button" onClick={addRule} className="underline underline-offset-2">
                      Add one
                    </button>{' '}
                    for what only this repository needs.
                  </>
                ) : (
                  'None yet.'
                )
              }
            />
          </Stage>
          <Stage
            n={4}
            title="Rule files in the repository"
            note={
              <>
                <code className="text-xs">.squash/rules.md</code> and <code className="text-xs">.cursor/BUGBOT.md</code>
                , from the root down to the directories a pull request touches.{' '}
                <a href="#rule-files" className="underline underline-offset-2">
                  How rule files work
                </a>
              </>
            }
            last
          />
        </ol>
        <p className="text-xs text-muted-foreground">
          Rules with paths apply only when a pull request touches a matching file. Rules that are off are not listed.
        </p>
      </Section>

      {data.suggested.length ? (
        <Section
          title="Suggestions that would apply here"
          count={data.suggested.length}
          description={
            <>
              Learned from closed pull requests. They do nothing until an admin accepts them.{' '}
              <Link
                to="/t/$teamSlug/rules/suggestions"
                params={{ teamSlug: team.slug }}
                className="underline underline-offset-2"
              >
                All suggestions
              </Link>
            </>
          }
        >
          <div className="flex flex-col gap-4">
            {data.suggested.map((r) => (
              <SuggestionCard
                key={r.id}
                teamSlug={team.slug}
                rule={r}
                canEdit={canEdit}
                onEdit={(rule) => sheet.open({ mode: 'accept', rule })}
              />
            ))}
          </div>
        </Section>
      ) : null}

      <Section
        id="rule-files"
        title="Rule files"
        description="squash also reads rules kept in the repository, next to the code they describe. Copy this to start one."
      >
        <RuleFilesExplainer />
      </Section>

      <Section title="Add a rule from a pull request">
        <RememberHint />
      </Section>
    </>
  )
}

function Rules({ rules, empty }: { rules: RuleView[]; empty: ReactNode }) {
  const { team, can } = useTeam()
  const sheet = useRuleSheet()
  if (rules.length === 0) return <p className="text-muted-foreground">{empty}</p>
  return (
    <RuleList
      rules={rules}
      teamSlug={team.slug}
      canEdit={can('admin')}
      onOpen={sheet.openRule}
      showScope={false}
      header={false}
    />
  )
}

function Stage({
  n,
  title,
  meta,
  note,
  children,
  last,
}: {
  n: number
  title: ReactNode
  meta?: string
  note?: ReactNode
  children?: ReactNode
  last?: boolean
}) {
  return (
    <li className="relative flex gap-3 sm:gap-4">
      <div className="flex flex-col items-center">
        <span
          aria-hidden
          className="num flex size-6 shrink-0 items-center justify-center rounded-full border bg-background font-mono text-xs"
        >
          {n}
        </span>
        {last ? null : <span aria-hidden className="w-px flex-1 bg-border" />}
      </div>
      <div className={cn('flex min-w-0 flex-1 flex-col gap-2.5', last ? 'pb-0' : 'pb-7')}>
        <div className="flex min-h-6 flex-col gap-0.5">
          <h3 className="flex flex-wrap items-baseline gap-x-2 font-medium">
            {title}
            {meta ? <span className="num text-xs font-normal text-muted-foreground">{meta}</span> : null}
          </h3>
          {note ? <p className="text-pretty text-muted-foreground">{note}</p> : null}
        </div>
        {children}
      </div>
    </li>
  )
}
