import { createFileRoute, Outlet } from '@tanstack/react-router'
import { NavTabs, PAGE_WIDTHS, Page, PageHeader } from '@/components/page'
import { cn } from '@/lib/utils'

/** Tabbed layout for team settings: Review defaults · Models · Members · Team. */
export const Route = createFileRoute('/_authed/t/$teamSlug/settings')({
  staticData: { crumb: { label: 'Settings' } },
  component: SettingsLayout,
})

function SettingsLayout() {
  const { teamSlug } = Route.useParams()
  const params = { teamSlug }
  return (
    <Page>
      <div className="flex flex-col gap-5">
        <PageHeader
          title="Settings"
          description="Team-wide defaults. Organisations and repositories can override review settings and the model."
        />
        <NavTabs
          label="Settings"
          items={[
            { label: 'Review defaults', to: '/t/$teamSlug/settings', params, exact: true },
            { label: 'Models', to: '/t/$teamSlug/settings/models', params },
            { label: 'Members', to: '/t/$teamSlug/settings/members', params },
            { label: 'Team', to: '/t/$teamSlug/settings/team', params },
          ]}
        />
      </div>
      <div className={cn('flex flex-col gap-8', PAGE_WIDTHS.narrow)}>
        <Outlet />
      </div>
    </Page>
  )
}
