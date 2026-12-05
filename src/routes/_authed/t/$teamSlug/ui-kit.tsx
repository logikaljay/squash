import { createFileRoute, notFound } from '@tanstack/react-router'
import { InboxIcon, PlusIcon } from 'lucide-react'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { CodeBlock, CopyField, DiffBlock } from '@/components/code'
import { ConfirmDialog } from '@/components/confirm-dialog'
import {
  DataTableFrame,
  DataTablePagination,
  DataTableToolbar,
  FilterSelect,
  TableEmptyRow,
  TableSkeleton,
} from '@/components/data-table'
import { EmptyState } from '@/components/empty-state'
import { FindingCard } from '@/components/finding-card'
import { OrgIdentity, RepoIdentity, UserIdentity } from '@/components/identity'
import { Page, PageHeader, Section } from '@/components/page'
import { RelativeTime } from '@/components/relative-time'
import { SettingRow, SettingsList } from '@/components/setting-row'
import { StatGrid, StatTile } from '@/components/stat-tile'
import {
  FindingStatusBadge,
  PrStateBadge,
  PrStateIcon,
  ReviewStatusBadge,
  RiskScore,
  RoleBadge,
  SeverityBadge,
} from '@/components/status'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useTeam } from '@/hooks/use-team'
import { FINDING_STATUSES, REVIEW_STATUSES, type ReviewStatus, SEVERITIES, type Severity } from '@/lib/enums'
import { formatNumber, formatPercent, formatUsd, pageTitle } from '@/lib/format'
import { ROLES } from '@/lib/roles'
import { SETTING_LABELS, TRIGGER_MODE_LABELS, TRIGGER_MODES, type TriggerMode } from '@/lib/settings'

/**
 * Development-only reference of the shared building blocks, rendered inside the real shell.
 * Not linked from the nav; open /t/<team>/ui-kit. 404s in production builds.
 */
export const Route = createFileRoute('/_authed/t/$teamSlug/ui-kit')({
  beforeLoad: () => {
    if (import.meta.env.PROD) throw notFound()
  },
  head: () => ({ meta: [{ title: pageTitle('UI kit') }] }),
  staticData: { crumb: { label: 'UI kit' } },
  component: UiKit,
})

const NOW = Date.now()
const MIN = 60_000

const SAMPLE: Array<{
  id: string
  pr: number
  title: string
  repo: string
  state: 'open' | 'merged' | 'closed'
  draft?: boolean
  status: ReviewStatus
  findings: Partial<Record<Severity, number>>
  risk: number | null
  cost: number | null
  at: number
}> = [
  {
    id: 'rev_8fK2',
    pr: 1287,
    title: 'Retry webhook deliveries with jitter',
    repo: 'api',
    state: 'open',
    status: 'running',
    findings: {},
    risk: null,
    cost: null,
    at: NOW - 2 * MIN,
  },
  {
    id: 'rev_7aQ1',
    pr: 1284,
    title: 'Apply coupons before tax',
    repo: 'checkout',
    state: 'open',
    status: 'completed',
    findings: { high: 1, medium: 2 },
    risk: 7,
    cost: 0.214,
    at: NOW - 38 * MIN,
  },
  {
    id: 'rev_6zP9',
    pr: 412,
    title: 'Drop the legacy session table',
    repo: 'auth',
    state: 'merged',
    status: 'completed',
    findings: { critical: 1 },
    risk: 9,
    cost: 0.391,
    at: NOW - 3 * 60 * MIN,
  },
  {
    id: 'rev_5yN3',
    pr: 1279,
    title: 'Bump eslint to 10',
    repo: 'web',
    state: 'open',
    draft: true,
    status: 'skipped',
    findings: {},
    risk: null,
    cost: null,
    at: NOW - 5 * 60 * MIN,
  },
  {
    id: 'rev_4xM8',
    pr: 88,
    title: 'Typo in README',
    repo: 'docs',
    state: 'closed',
    status: 'superseded',
    findings: {},
    risk: 1,
    cost: 0.004,
    at: NOW - 26 * 60 * MIN,
  },
  {
    id: 'rev_3wL0',
    pr: 1270,
    title: 'Stream large exports to S3',
    repo: 'api',
    state: 'merged',
    status: 'failed',
    findings: {},
    risk: null,
    cost: 0.02,
    at: NOW - 50 * 60 * MIN,
  },
]

const DIFF = `@@ -12,6 +12,8 @@ export function sessionCookie(token: string, url: URL) {
   const parts = [\`squash_session=\${token}\`, 'Path=/', 'HttpOnly', 'SameSite=Lax']
-  if (url.protocol === 'https:') parts.push('Secure')
+  if (url.protocol === 'https') parts.push('Secure')
+  parts.push(\`Max-Age=\${30 * 24 * 3600}\`)
   return parts.join('; ')
 }`

function UiKit() {
  const { team, role, can } = useTeam()
  const [q, setQ] = useState('')
  const [status, setStatus] = useState<ReviewStatus | 'all'>('all')
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(false)
  const [drafts, setDrafts] = useState(true)
  const [trigger, setTrigger] = useState<TriggerMode>('every_push')

  const rows = useMemo(
    () =>
      SAMPLE.filter(
        (r) =>
          (status === 'all' || r.status === status) &&
          (!q || `${r.title} ${r.repo} #${r.pr}`.toLowerCase().includes(q.toLowerCase())),
      ),
    [q, status],
  )

  return (
    <Page>
      <PageHeader
        eyebrow="dev only"
        title="UI kit"
        description={`The shared building blocks, in the real shell. You are ${role} of ${team.name}.`}
        actions={
          <>
            <Button variant="outline">Secondary</Button>
            <Button disabled={!can('admin')}>
              <PlusIcon data-icon="inline-start" />
              Primary
            </Button>
          </>
        }
      />

      <Section title="Stat tiles" description="StatGrid + StatTile. Format numbers with src/lib/format.ts.">
        <StatGrid>
          <StatTile
            label="PRs reviewed"
            value={formatNumber(1284)}
            delta="+12%"
            tone="good"
            hint="vs previous 30 days"
          />
          <StatTile label="Findings" value={formatNumber(312)} hint="23 critical · 61 high" />
          <StatTile
            label="Resolution rate"
            value={formatPercent(0.64)}
            delta="−3 pts"
            tone="bad"
            hint="vs previous 30 days"
          />
          <StatTile label="Spend" value={formatUsd(48.3)} loading={loading} hint="Tokens: 41.2M in · 3.1M out" />
        </StatGrid>
      </Section>

      <Section title="Severity and status" description="Icon or pips plus a label: never colour alone.">
        <div className="flex flex-col gap-4 rounded-lg border bg-card p-4">
          <div className="flex flex-wrap items-center gap-2">
            {SEVERITIES.map((s) => (
              <SeverityBadge key={s} severity={s} />
            ))}
            <span className="mx-2 h-4 w-px bg-border" />
            {SEVERITIES.map((s) => (
              <SeverityBadge key={s} severity={s} compact />
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {REVIEW_STATUSES.map((s) => (
              <ReviewStatusBadge key={s} status={s} />
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {FINDING_STATUSES.map((s) => (
              <FindingStatusBadge key={s} status={s} />
            ))}
            <span className="mx-2 h-4 w-px bg-border" />
            <PrStateBadge state="open" />
            <PrStateBadge state="open" draft />
            <PrStateBadge state="merged" />
            <PrStateBadge state="closed" />
            <span className="mx-2 h-4 w-px bg-border" />
            {ROLES.map((r) => (
              <RoleBadge key={r} role={r} />
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-6">
            {[2, 5, 7, 10].map((n) => (
              <RiskScore key={n} score={n} />
            ))}
            <RiskScore score={null} />
          </div>
        </div>
      </Section>

      <Section title="Identity and time">
        <div className="flex flex-wrap items-center gap-x-8 gap-y-3 rounded-lg border bg-card p-4">
          <OrgIdentity login="acme-corp" />
          <OrgIdentity login="jdoe" accountType="User" />
          <RepoIdentity owner="acme-corp" name="checkout" avatarUrl={null} isPrivate />
          <RepoIdentity owner="acme-corp" name="api" />
          <RepoIdentity owner="marcus-o" name="dotfiles" avatarUrl={null} accountType="User" />
          <UserIdentity login="alice-chen" name="Alice Chen" />
          <RelativeTime date={NOW - 38 * MIN} className="text-muted-foreground" />
        </div>
      </Section>

      <Section
        title="Data table"
        description="Toolbar (search + filters), frame, rows, pagination, skeleton and empty row."
        actions={
          <Button variant="outline" size="sm" onClick={() => setLoading((v) => !v)}>
            {loading ? 'Show rows' : 'Show skeleton'}
          </Button>
        }
      >
        <DataTableToolbar search={{ value: q, onChange: setQ, placeholder: 'Search PRs and repositories' }}>
          <FilterSelect
            label="Status"
            value={status}
            onChange={setStatus}
            allLabel="All statuses"
            options={REVIEW_STATUSES.map((s) => ({ value: s, label: s[0]?.toUpperCase() + s.slice(1) }))}
          />
        </DataTableToolbar>
        <DataTableFrame>
          {loading ? (
            <TableSkeleton columns={['Pull request', 'Status', 'Findings', 'Risk', 'Cost', 'When']} />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Pull request</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Findings</TableHead>
                  <TableHead>Risk</TableHead>
                  <TableHead className="text-right">Cost</TableHead>
                  <TableHead className="text-right">When</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.length === 0 ? (
                  <TableEmptyRow colSpan={6}>No reviews match. Clear the search or the status filter.</TableEmptyRow>
                ) : (
                  rows.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="max-w-[22rem]">
                        <div className="flex min-w-0 items-start gap-2.5">
                          <PrStateIcon state={r.state} draft={r.draft} className="mt-0.5" />
                          <div className="flex min-w-0 flex-col">
                            <span className="truncate font-medium">{r.title}</span>
                            <span className="truncate font-mono text-xs text-muted-foreground">
                              {r.repo} #{r.pr}
                            </span>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell>
                        <ReviewStatusBadge status={r.status} />
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-3">
                          {SEVERITIES.filter((s) => r.findings[s]).map((s) => (
                            <span key={s} className="inline-flex items-center gap-1.5">
                              <SeverityBadge severity={s} compact />
                              <span className="num font-mono text-xs">{r.findings[s]}</span>
                            </span>
                          ))}
                          {Object.keys(r.findings).length === 0 ? (
                            <span className="text-muted-foreground">—</span>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell>
                        <RiskScore score={r.risk} />
                      </TableCell>
                      <TableCell className="num text-right font-mono text-xs">{formatUsd(r.cost)}</TableCell>
                      <TableCell className="text-right text-muted-foreground">
                        <RelativeTime date={r.at} />
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          )}
        </DataTableFrame>
        <DataTablePagination page={page} pageSize={6} total={137} onPageChange={setPage} />
      </Section>

      <Section
        title="Inherited settings"
        description="SettingRow at repo scope: one value set here (with reset and a Saved confirmation), one inherited from the organisation, one from the team, one at the squash default."
      >
        <SettingsList>
          <SettingRow
            label="Trigger"
            description={TRIGGER_MODE_LABELS[trigger].description}
            htmlFor="kit-trigger"
            scope="repo"
            source="repo"
            resetTo="Every push (acme-labs)"
            onReset={() => toast.success('Override removed')}
            saved
          >
            <Select value={trigger} onValueChange={(v) => setTrigger(v as TriggerMode)}>
              <SelectTrigger id="kit-trigger" className="w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {TRIGGER_MODES.map((m) => (
                    <SelectItem key={m} value={m}>
                      {TRIGGER_MODE_LABELS[m].label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </SettingRow>
          <SettingRow
            label="Review draft PRs"
            description="Automatically review draft pull requests."
            htmlFor="kit-drafts"
            scope="repo"
            source="org"
            sourceName="acme-labs"
            layout="inline"
          >
            <Switch id="kit-drafts" checked={drafts} onCheckedChange={setDrafts} />
          </SettingRow>
          <SettingRow
            label="Suggest rules"
            description="Suggest new rules from feedback when pull requests close. Suggestions need approval."
            htmlFor="kit-learn"
            scope="repo"
            source="default"
            layout="inline"
            disabled
          >
            <Switch id="kit-learn" checked={false} disabled />
          </SettingRow>
          <SettingRow
            label="PR summary"
            description={SETTING_LABELS.prSummary.description}
            htmlFor="kit-summary"
            scope="repo"
            source="team"
            sourceName={team.name}
            layout="inline"
          >
            <Switch id="kit-summary" checked disabled />
          </SettingRow>
        </SettingsList>
      </Section>

      <Section
        title="Code and diffs"
        description="DiffBlock with a FindingCard annotation; CodeBlock with highlighted lines; CopyField."
      >
        <DiffBlock
          path="src/server/auth/cookies.ts"
          meta="+2 −1"
          diff={DIFF}
          annotations={{
            R13: (
              <FindingCard
                severity="critical"
                category="security"
                title="Secure flag is never set"
                body={
                  'URL.protocol includes the trailing colon ("https:"), so this comparison is always false and the session cookie is sent over plain HTTP.'
                }
                suggestion={"  if (url.protocol === 'https:') parts.push('Secure')"}
                status="open"
              />
            ),
          }}
        />
        <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <CodeBlock
            path=".squash/rules.md"
            startLine={1}
            highlight={[3]}
            code={
              '# Review rules\n\n- Money is integer cents. Flag any float arithmetic on prices.\n- Every query on tenant data filters by team_id.\n'
            }
          />
          <div className="flex flex-col gap-2">
            <span className="text-xs text-muted-foreground">Webhook URL</span>
            <CopyField value="https://squash.example.com/api/webhooks/github" />
          </div>
        </div>
      </Section>

      <Section title="Empty state">
        <EmptyState
          icon={InboxIcon}
          title="No reviews yet"
          description="squash hasn’t been asked to review anything. Watch a repository and open a pull request; we’ll be there before your coffee cools."
          action={<Button variant="outline">Watch a repository</Button>}
        />
      </Section>

      <Section title="Confirm and toast">
        <div className="flex flex-wrap gap-2">
          <ConfirmDialog
            trigger={<Button variant="destructive">Delete team</Button>}
            title={`Delete ${team.name}?`}
            description="Its settings, providers, rules and review history go with it. Connected GitHub organisations are detached, not uninstalled."
            confirmLabel="Delete team"
            confirmText={team.slug}
            onConfirm={() =>
              new Promise((r) => setTimeout(r, 600)).then(() => toast.success('Team deleted (not really)'))
            }
          />
          <Button variant="outline" onClick={() => toast.success('Settings saved')}>
            Success toast
          </Button>
          <Button variant="outline" onClick={() => toast.error('Provider test failed: 401 invalid x-api-key')}>
            Error toast
          </Button>
        </div>
      </Section>
    </Page>
  )
}
