import { Link, type LinkProps, useMatchRoute, useRouterState } from '@tanstack/react-router'
import {
  BookTextIcon,
  Building2Icon,
  GaugeIcon,
  type LucideIcon,
  ScanSearchIcon,
  SlidersHorizontalIcon,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { Wordmark } from '@/components/brand'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  useSidebar,
} from '@/components/ui/sidebar'
import { cn } from '@/lib/utils'
import { Breadcrumbs } from './breadcrumbs'
import { type TeamOption, TeamSwitcher } from './team-switcher'
import { type ShellUser, UserMenu } from './user-menu'

interface NavItem {
  label: string
  to: LinkProps['to']
  icon: LucideIcon
  exact?: boolean
}

const NAV: NavItem[] = [
  { label: 'Overview', to: '/t/$teamSlug', icon: GaugeIcon, exact: true },
  { label: 'Reviews', to: '/t/$teamSlug/reviews', icon: ScanSearchIcon },
  { label: 'Organisations', to: '/t/$teamSlug/orgs', icon: Building2Icon },
  { label: 'Rules', to: '/t/$teamSlug/rules', icon: BookTextIcon },
  { label: 'Settings', to: '/t/$teamSlug/settings', icon: SlidersHorizontalIcon },
]

function TeamNav({ teamSlug, suggestions }: { teamSlug: string; suggestions: number }) {
  const matchRoute = useMatchRoute()
  const { setOpenMobile } = useSidebar()
  return (
    <SidebarMenu className="gap-0.5">
      {NAV.map((item) => {
        const active = Boolean(
          matchRoute({ to: item.to, params: { teamSlug } as never, fuzzy: !item.exact, includeSearch: false }),
        )
        return (
          <SidebarMenuItem key={item.label}>
            <SidebarMenuButton asChild isActive={active} className="h-8">
              <Link
                to={item.to}
                params={{ teamSlug } as never}
                onClick={() => setOpenMobile(false)}
                aria-current={active ? 'page' : undefined}
              >
                <item.icon className={cn(!active && 'text-muted-foreground')} />
                <span>{item.label}</span>
                {item.label === 'Rules' && suggestions > 0 ? (
                  <span
                    className="num ml-auto inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-foreground px-1 font-mono text-[0.6875rem] font-medium text-background"
                    title={`${suggestions} rule ${suggestions === 1 ? 'suggestion' : 'suggestions'} waiting`}
                  >
                    {suggestions}
                    <span className="sr-only"> {suggestions === 1 ? 'suggestion' : 'suggestions'} waiting</span>
                  </span>
                ) : null}
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        )
      })}
    </SidebarMenu>
  )
}

/** A thin bar under the top bar while the router is loading the next page. */
function NavigationProgress() {
  const loading = useRouterState({ select: (s) => s.isLoading || s.status === 'pending' })
  return (
    <div aria-hidden className="pointer-events-none absolute inset-x-0 -bottom-px h-px overflow-hidden">
      {loading ? <div className="squash-progress h-full w-1/3 bg-foreground/70" /> : null}
    </div>
  )
}

/**
 * The frame of every page under `/t/$teamSlug`: sidebar (team switcher, nav, account) and a top
 * bar with breadcrumbs. Pages render inside it with <Page>.
 */
export function AppShell({
  user,
  teams,
  team,
  suggestions = 0,
  children,
}: {
  user: ShellUser
  teams: TeamOption[]
  team: TeamOption
  /** Rule suggestions waiting for an admin (the Rules badge), from the team layout's loader. */
  suggestions?: number
  children: ReactNode
}) {
  return (
    <SidebarProvider>
      <a
        href="#content"
        className="sr-only z-50 rounded-md bg-background px-3 py-2 focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:ring-2 focus:ring-ring"
      >
        Skip to content
      </a>
      <Sidebar>
        <SidebarHeader className="gap-3 px-3 pt-4">
          <div className="flex h-6 items-center px-1">
            <Wordmark asLink />
          </div>
          <TeamSwitcher teams={teams} current={team} />
        </SidebarHeader>
        <SidebarContent>
          <SidebarGroup className="px-3">
            <SidebarGroupContent>
              <nav aria-label="Team">
                <TeamNav teamSlug={team.slug} suggestions={suggestions} />
              </nav>
            </SidebarGroupContent>
          </SidebarGroup>
        </SidebarContent>
        <SidebarFooter className="px-3 pb-3">
          <UserMenu user={user} />
        </SidebarFooter>
        <SidebarRail />
      </Sidebar>
      <SidebarInset className="min-w-0">
        <header className="sticky top-0 z-20 flex h-12 shrink-0 items-center gap-2 border-b bg-background/90 px-3 backdrop-blur-sm supports-[backdrop-filter]:bg-background/75 md:px-4">
          <SidebarTrigger className="-ml-1 text-muted-foreground" />
          <span aria-hidden className="mr-1 h-4 w-px shrink-0 bg-border" />
          <Breadcrumbs />
          <NavigationProgress />
        </header>
        <div id="content" tabIndex={-1} className="flex min-w-0 flex-1 flex-col outline-none">
          {children}
        </div>
      </SidebarInset>
    </SidebarProvider>
  )
}
