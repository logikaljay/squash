import { createFileRoute, notFound } from '@tanstack/react-router'
import { ChevronDownIcon } from 'lucide-react'
import { useState } from 'react'
import { Section, SectionCount } from '@/components/page'
import { LearningEmptyState, LearningExplainer } from '@/components/rules/learning'
import { useRuleSheet } from '@/components/rules/rule-sheet-provider'
import { SuggestionCard } from '@/components/rules/suggestion-card'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { useTeam } from '@/hooks/use-team'
import { isAppError } from '@/lib/errors'
import { pageTitle, pluralize } from '@/lib/format'
import { learningStatus, listRules } from '@/server/fns/rules'

export const Route = createFileRoute('/_authed/t/$teamSlug/rules/suggestions')({
  loader: async ({ params }) => {
    const teamSlug = params.teamSlug
    try {
      const [suggested, dismissed, learning] = await Promise.all([
        listRules({ data: { teamSlug, status: 'suggested' } }),
        listRules({ data: { teamSlug, status: 'dismissed' } }),
        learningStatus({ data: { teamSlug } }),
      ])
      return { suggested, dismissed, learning }
    } catch (e) {
      if (isAppError(e, 'NOT_FOUND')) throw notFound()
      throw e
    }
  },
  head: ({ params }) => ({ meta: [{ title: pageTitle('Rule suggestions', params.teamSlug) }] }),
  component: SuggestionsPage,
})

function SuggestionsPage() {
  const { suggested, dismissed, learning } = Route.useLoaderData()
  const { team, can } = useTeam()
  const sheet = useRuleSheet()
  const [showDismissed, setShowDismissed] = useState(false)
  const canEdit = can('admin')
  const edit = (rule: (typeof suggested)[number]) => sheet.open({ mode: 'accept', rule })

  return (
    <>
      {suggested.length || learning.team || learning.enabledIn.length ? (
        <LearningExplainer status={learning} teamSlug={team.slug} />
      ) : null}
      <Section
        title={suggested.length ? 'Waiting for review' : undefined}
        count={suggested.length || undefined}
        description={
          suggested.length
            ? canEdit
              ? 'Accept what holds up, edit what is nearly right, dismiss the rest. Dismissed suggestions are never suggested again.'
              : 'Only team admins can accept or dismiss suggestions.'
            : undefined
        }
      >
        {suggested.length ? (
          <div className="flex flex-col gap-4">
            {suggested.map((r) => (
              <SuggestionCard key={r.id} teamSlug={team.slug} rule={r} canEdit={canEdit} onEdit={edit} />
            ))}
          </div>
        ) : (
          <LearningEmptyState status={learning} teamSlug={team.slug} canEdit={canEdit} />
        )}
      </Section>
      {dismissed.length ? (
        <Collapsible open={showDismissed} onOpenChange={setShowDismissed}>
          <Section
            title={
              <CollapsibleTrigger asChild>
                <Button variant="ghost" className="-ml-2.5 h-8 px-2.5 text-heading">
                  Dismissed
                  <SectionCount n={dismissed.length} />
                  <ChevronDownIcon
                    data-icon="inline-end"
                    className={showDismissed ? 'rotate-180 transition-transform' : 'transition-transform'}
                  />
                </Button>
              </CollapsibleTrigger>
            }
            description={`squash remembers ${pluralize(dismissed.length, 'dismissed suggestion')} so it won’t suggest ${dismissed.length === 1 ? 'it' : 'them'} again.${canEdit ? ' Forget one to let learning bring it back.' : ''}`}
          >
            <CollapsibleContent className="flex flex-col gap-4">
              {dismissed.map((r) => (
                <SuggestionCard key={r.id} teamSlug={team.slug} rule={r} canEdit={canEdit} onEdit={edit} />
              ))}
            </CollapsibleContent>
          </Section>
        </Collapsible>
      ) : null}
    </>
  )
}
