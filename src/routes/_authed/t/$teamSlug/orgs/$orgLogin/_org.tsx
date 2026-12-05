import { createFileRoute, Outlet } from '@tanstack/react-router'
import { OrgHeader } from '@/components/orgs/org-header'
import { NavTabs, Page } from '@/components/page'

/**
 * Tabbed layout for one GitHub account: Repositories · Settings. Pathless, so it wraps only
 * `_org/*` and not the repository pages next to it. The org itself is loaded by the parent
 * (`$orgLogin/route.tsx` → `context.org`).
 */
export const Route = createFileRoute('/_authed/t/$teamSlug/orgs/$orgLogin/_org')({
  component: OrgLayout,
})

function OrgLayout() {
  const { teamSlug, orgLogin } = Route.useParams()
  const params = { teamSlug, orgLogin }
  return (
    <Page>
      <div className="flex flex-col gap-5">
        <OrgHeader />
        <NavTabs
          label="Organisation"
          items={[
            { label: 'Repositories', to: '/t/$teamSlug/orgs/$orgLogin', params, exact: true },
            { label: 'Settings', to: '/t/$teamSlug/orgs/$orgLogin/settings', params },
          ]}
        />
      </div>
      <Outlet />
    </Page>
  )
}
