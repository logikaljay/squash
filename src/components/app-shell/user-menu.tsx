import { Link } from '@tanstack/react-router'
import { ChevronsUpDownIcon, LogOutIcon, MonitorIcon, MoonIcon, SunIcon } from 'lucide-react'
import { useRef } from 'react'
import { GitHubIcon } from '@/components/brand'
import { GitHubAvatar } from '@/components/identity'
import { type Theme, useTheme } from '@/components/theme-provider'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from '@/components/ui/sidebar'

export interface ShellUser {
  login: string
  name: string | null
  avatarUrl: string | null
  /** Shows the instance-level entries (the GitHub connection). The server checks again. */
  instanceAdmin?: boolean
}

const THEMES: Array<{ value: Theme; label: string; icon: typeof SunIcon }> = [
  { value: 'system', label: 'System', icon: MonitorIcon },
  { value: 'light', label: 'Light', icon: SunIcon },
  { value: 'dark', label: 'Dark', icon: MoonIcon },
]

/** Signed-in-as, theme and sign out. Sign out is a real form POST so it works without JS. */
export function UserMenu({ user }: { user: ShellUser }) {
  const { theme, setTheme } = useTheme()
  const { isMobile } = useSidebar()
  const form = useRef<HTMLFormElement>(null)
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <form ref={form} method="post" action="/api/auth/logout" className="hidden" />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton
              size="lg"
              className="h-11 gap-2.5 data-[state=open]:bg-sidebar-accent"
              aria-label="Account menu"
            >
              <GitHubAvatar login={user.login} src={user.avatarUrl} size="lg" className="size-7" />
              <span className="flex min-w-0 flex-1 flex-col text-left leading-tight">
                <span className="truncate font-medium">{user.login}</span>
                {user.name && user.name !== user.login ? (
                  <span className="truncate text-xs text-muted-foreground">{user.name}</span>
                ) : null}
              </span>
              <ChevronsUpDownIcon className="ml-auto text-muted-foreground" />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="w-(--radix-dropdown-menu-trigger-width) min-w-56"
            side={isMobile ? 'top' : 'right'}
            align="end"
            sideOffset={6}
          >
            <DropdownMenuLabel className="font-normal">
              <span className="block text-xs text-muted-foreground">Signed in as</span>
              <span className="block truncate font-mono font-medium">{user.login}</span>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel className="text-xs text-muted-foreground">Theme</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={theme} onValueChange={(v) => setTheme(v as Theme)}>
                {THEMES.map((t) => (
                  <DropdownMenuRadioItem key={t.value} value={t.value} className="gap-2">
                    <t.icon />
                    {t.label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuGroup>
            {user.instanceAdmin ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuLabel className="text-xs text-muted-foreground">Instance</DropdownMenuLabel>
                  <DropdownMenuItem asChild>
                    <Link to="/instance/github">
                      <GitHubIcon />
                      GitHub connection
                    </Link>
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </>
            ) : null}
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuItem onSelect={() => form.current?.requestSubmit()}>
                <LogOutIcon />
                Sign out
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
