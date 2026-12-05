import { Link, useNavigate } from '@tanstack/react-router'
import { CheckIcon, ChevronsUpDownIcon, PlusIcon } from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from '@/components/ui/sidebar'
import { ROLE_LABELS, type Role } from '@/lib/roles'
import { cn } from '@/lib/utils'

export interface TeamOption {
  slug: string
  name: string
  role: Role
}

/** Square monogram for a team (teams have no avatar). */
export function TeamAvatar({ name, className }: { name: string; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex size-6 shrink-0 items-center justify-center rounded-md bg-primary font-mono text-xs font-semibold text-primary-foreground uppercase',
        className,
      )}
    >
      {name.trim().slice(0, 1) || '?'}
    </span>
  )
}

export function TeamSwitcher({ teams, current }: { teams: TeamOption[]; current: TeamOption }) {
  const navigate = useNavigate()
  const { isMobile, setOpenMobile } = useSidebar()
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton
              size="lg"
              className="h-11 gap-2.5 data-[state=open]:bg-sidebar-accent"
              aria-label={`Team: ${current.name}. Switch team`}
            >
              <TeamAvatar name={current.name} className="size-7" />
              <span className="flex min-w-0 flex-1 flex-col text-left leading-tight">
                <span className="truncate font-medium">{current.name}</span>
                <span className="truncate text-xs text-muted-foreground">{ROLE_LABELS[current.role].label}</span>
              </span>
              <ChevronsUpDownIcon className="ml-auto text-muted-foreground" />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="w-(--radix-dropdown-menu-trigger-width) min-w-60"
            side={isMobile ? 'bottom' : 'right'}
            align="start"
            sideOffset={6}
          >
            <DropdownMenuGroup>
              <DropdownMenuLabel className="text-xs text-muted-foreground">Teams</DropdownMenuLabel>
              {teams.map((t) => (
                <DropdownMenuItem
                  key={t.slug}
                  onSelect={() => {
                    setOpenMobile(false)
                    void navigate({ to: '/t/$teamSlug', params: { teamSlug: t.slug } })
                  }}
                  className="gap-2"
                >
                  <TeamAvatar name={t.name} className="size-5 text-[10px]" />
                  <span className="min-w-0 flex-1 truncate">{t.name}</span>
                  {t.slug === current.slug ? <CheckIcon aria-label="Current team" /> : null}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuItem asChild className="gap-2">
                <Link to="/teams/new" onClick={() => setOpenMobile(false)}>
                  <span className="flex size-5 items-center justify-center rounded-md border border-dashed">
                    <PlusIcon className="size-3" />
                  </span>
                  New team
                </Link>
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
