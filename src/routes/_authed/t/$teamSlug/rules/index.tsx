import { createFileRoute, Link, notFound, useNavigate } from '@tanstack/react-router'
import { BookTextIcon, PlusIcon } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { z } from 'zod'
import { DataTableToolbar, FilterSelect } from '@/components/data-table'
import { EmptyState } from '@/components/empty-state'
import { Section } from '@/components/page'
import { RuleContent } from '@/components/rules/rule-bits'
import { EXAMPLE_RULE } from '@/components/rules/rule-editor'
import { RuleList } from '@/components/rules/rule-list'
import { useRuleSheet } from '@/components/rules/rule-sheet-provider'
import { Button } from '@/components/ui/button'
import { ViewOnlyNote } from '@/components/view-only'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { useTeam } from '@/hooks/use-team'
import { RULE_SOURCES, SCOPES } from '@/lib/enums'
import { isAppError } from '@/lib/errors'
import { pageTitle, pluralize } from '@/lib/format'
import { listRules } from '@/server/fns/rules'

const search = z.object({
  q: z.string().max(100).optional().catch(undefined),
  scope: z.enum(SCOPES).optional().catch(undefined),
  status: z.enum(['active', 'disabled']).optional().catch(undefined),
  source: z.enum(RULE_SOURCES).optional().catch(undefined),
})

export const Route = createFileRoute('/_authed/t/$teamSlug/rules/')({
  validateSearch: search,
  loader: async ({ params }) => {
    try {
      // Every rule: small per team, and filtering in the browser keeps "no rules yet" and "no matches" apart.
      return await listRules({ data: { teamSlug: params.teamSlug } })
    } catch (e) {
      if (isAppError(e, 'NOT_FOUND')) throw notFound()
      throw e
    }
  },
  head: ({ params }) => ({ meta: [{ title: pageTitle('Rules', params.teamSlug) }] }),
  component: RulesPage,
})

const SCOPE_OPTIONS = [
  { value: 'team' as const, label: 'Whole team' },
  { value: 'org' as const, label: 'Organisations' },
  { value: 'repo' as const, label: 'Repositories' },
]
const STATUS_OPTIONS = [
  { value: 'active' as const, label: 'On' },
  { value: 'disabled' as const, label: 'Off' },
]
const SOURCE_OPTIONS = [
  { value: 'manual' as const, label: 'Written here' },
  { value: 'learned' as const, label: 'Learned' },
  { value: 'remember' as const, label: 'Remembered' },
]

function RulesPage() {
  const all = Route.useLoaderData()
  const filters = Route.useSearch()
  const navigate = useNavigate({ from: Route.fullPath })
  const { team, can } = useTeam()
  const sheet = useRuleSheet()
  const [q, setQ] = useState(filters.q ?? '')
  const debouncedQ = useDebouncedValue(q, 200)

  useEffect(() => {
    if ((debouncedQ || undefined) !== filters.q) {
      navigate({ search: (s) => ({ ...s, q: debouncedQ || undefined }), replace: true })
    }
  }, [debouncedQ, filters.q, navigate])

  const rules = useMemo(() => all.filter((r) => r.status === 'active' || r.status === 'disabled'), [all])
  const shown = useMemo(() => {
    const needle = filters.q?.trim().toLowerCase()
    return rules.filter(
      (r) =>
        (!filters.scope || r.scope === filters.scope) &&
        (!filters.status || r.status === filters.status) &&
        (!filters.source || r.source === filters.source) &&
        (!needle ||
          `${r.name}\n${r.content}\n${r.scopeLabel}\n${r.pathGlobs.join(' ')}`.toLowerCase().includes(needle)),
    )
  }, [rules, filters])

  if (rules.length === 0) return <FirstRun canEdit={can('admin')} onCreate={() => sheet.open({ mode: 'create' })} />

  const filtered = !!(filters.q || filters.scope || filters.status || filters.source)
  const set = (patch: Partial<z.infer<typeof search>>) =>
    navigate({ search: (s) => ({ ...s, ...patch }), replace: true })
  const on = rules.filter((r) => r.status === 'active').length

  return (
    <Section>
      {can('admin') ? null : <ViewOnlyNote>Only team admins can write, change or turn off rules.</ViewOnlyNote>}
      <DataTableToolbar
        search={{ value: q, onChange: setQ, placeholder: 'Search rules', label: 'Search rules' }}
        actions={
          <p className="num text-xs text-muted-foreground" aria-live="polite">
            {filtered
              ? `${shown.length} of ${pluralize(rules.length, 'rule')}`
              : `${pluralize(rules.length, 'rule')} · ${on} on`}
          </p>
        }
      >
        <FilterSelect
          label="Applies to"
          value={filters.scope ?? 'all'}
          onChange={(v) => set({ scope: v === 'all' ? undefined : v })}
          options={SCOPE_OPTIONS}
          allLabel="Any scope"
        />
        <FilterSelect
          label="Status"
          value={filters.status ?? 'all'}
          onChange={(v) => set({ status: v === 'all' ? undefined : v })}
          options={STATUS_OPTIONS}
          allLabel="On and off"
          className="min-w-28"
        />
        <FilterSelect
          label="Origin"
          value={filters.source ?? 'all'}
          onChange={(v) => set({ source: v === 'all' ? undefined : v })}
          options={SOURCE_OPTIONS}
          allLabel="Any origin"
        />
      </DataTableToolbar>
      {shown.length ? (
        <RuleList rules={shown} teamSlug={team.slug} canEdit={can('admin')} onOpen={sheet.openRule} />
      ) : (
        <EmptyState
          title="No rules match"
          description="Try another search, or clear the filters."
          action={
            <Button
              variant="outline"
              onClick={() => {
                setQ('')
                navigate({ search: {}, replace: true })
              }}
            >
              Clear filters
            </Button>
          }
        />
      )}
      <p className="text-xs text-pretty text-muted-foreground">
        Rule files in repositories (<code>.squash/rules.md</code>, <code>.cursor/BUGBOT.md</code>) apply too; open a
        repository’s Rules tab to see everything that applies there.
      </p>
    </Section>
  )
}

function FirstRun({ canEdit, onCreate }: { canEdit: boolean; onCreate: () => void }) {
  const { team } = useTeam()
  return (
    <Section>
      <EmptyState
        icon={BookTextIcon}
        title="Teach squash your house rules"
        description={
          canEdit
            ? 'The things a new hire learns the hard way: how you handle money, which client to call, what never goes in a log. Write one down and squash checks every pull request against it.'
            : 'The things a new hire learns the hard way: how you handle money, which client to call, what never goes in a log. Admins write rules here; ask one to add the first.'
        }
        action={
          <div className="flex w-full max-w-lg flex-col items-center gap-5">
            {canEdit ? (
              <Button onClick={onCreate}>
                <PlusIcon data-icon="inline-start" />
                Write your first rule
              </Button>
            ) : null}
            <figure className="w-full rounded-lg border bg-card p-3 text-left shadow-xs">
              <figcaption className="mb-1.5 text-xs text-muted-foreground">For example</figcaption>
              <p className="mb-1 font-medium">{EXAMPLE_RULE.name}</p>
              <RuleContent content={EXAMPLE_RULE.content} className="text-muted-foreground" />
            </figure>
            <p className="text-xs text-pretty text-muted-foreground">
              Already have a <code>.squash/rules.md</code> or <code>.cursor/BUGBOT.md</code>? squash reads those from
              each repository as it is. See a repository’s Rules tab under{' '}
              <Link to="/t/$teamSlug/orgs" params={{ teamSlug: team.slug }} className="underline underline-offset-2">
                Organisations
              </Link>
              .
            </p>
          </div>
        }
      />
    </Section>
  )
}
