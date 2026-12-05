import { createFileRoute, notFound, Outlet } from '@tanstack/react-router'
import { PlusIcon } from 'lucide-react'
import { NavTabs, Page, PageHeader } from '@/components/page'
import { RuleSheetProvider, useRuleSheet } from '@/components/rules/rule-sheet-provider'
import { Button } from '@/components/ui/button'
import { useTeam } from '@/hooks/use-team'
import { isAppError } from '@/lib/errors'
import { formatNumber } from '@/lib/format'
import { pendingSuggestionCount } from '@/server/fns/rules'

/** Rules layout: header, "New rule", and tabs Rules · Suggestions (with the waiting count). */
export const Route = createFileRoute('/_authed/t/$teamSlug/rules')({
  staticData: { crumb: { label: 'Rules' } },
  loader: async ({ params }) => {
    try {
      return await pendingSuggestionCount({ data: { teamSlug: params.teamSlug } })
    } catch (e) {
      if (isAppError(e, 'NOT_FOUND')) throw notFound()
      throw e
    }
  },
  component: RulesLayout,
})

function RulesLayout() {
  const { team, can } = useTeam()
  return (
    <RuleSheetProvider teamSlug={team.slug} canEdit={can('admin')}>
      <RulesLayoutInner />
    </RuleSheetProvider>
  )
}

function RulesLayoutInner() {
  const { teamSlug } = Route.useParams()
  const { count } = Route.useLoaderData()
  const { can } = useTeam()
  const sheet = useRuleSheet()
  const params = { teamSlug }
  return (
    <Page>
      <div className="flex flex-col gap-5">
        <PageHeader
          title="Rules"
          description="What squash should look for in your code, beyond bugs: written here, kept in the repository, or learned from your reviews."
          actions={
            can('admin') ? (
              <Button onClick={() => sheet.open({ mode: 'create' })}>
                <PlusIcon data-icon="inline-start" />
                New rule
              </Button>
            ) : null
          }
        />
        <NavTabs
          label="Rules"
          items={[
            { label: 'Rules', to: '/t/$teamSlug/rules', params, exact: true },
            {
              label: (
                <span className="inline-flex items-center gap-1.5">
                  Suggestions
                  {count > 0 ? (
                    <span className="num inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-foreground px-1 font-mono text-[0.6875rem] font-medium text-background">
                      {formatNumber(count)}
                      <span className="sr-only"> waiting</span>
                    </span>
                  ) : null}
                </span>
              ),
              to: '/t/$teamSlug/rules/suggestions',
              params,
            },
          ]}
        />
      </div>
      <Outlet />
    </Page>
  )
}
