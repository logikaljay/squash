import { useServerFn } from '@tanstack/react-start'
import { CheckIcon, ChevronsUpDownIcon, LockIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { accountAvatarShape, GitHubAvatar } from '@/components/identity'
import { Button } from '@/components/ui/button'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Spinner } from '@/components/ui/spinner'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import type { Scope } from '@/lib/enums'
import { cn } from '@/lib/utils'
import { ruleScopeOptions } from '@/server/fns/rules'
import type { RuleScopeOptions } from '@/server/rules/service'
import { SCOPE_ICON } from './rule-bits'

export interface ScopeValue {
  scope: Scope
  /** null for the team. */
  scopeId: string | null
  /** "Whole team", the org login or `owner/repo`. */
  label: string
}

export const TEAM_SCOPE: ScopeValue = { scope: 'team', scopeId: null, label: 'Whole team' }

/** "Applies to": the whole team, one organisation, or one repository (searchable). */
export function ScopePicker({
  teamSlug,
  value,
  onChange,
  id,
  disabled,
  invalid,
}: {
  teamSlug: string
  value: ScopeValue
  onChange: (value: ScopeValue) => void
  id?: string
  disabled?: boolean
  invalid?: boolean
}) {
  const fetchOptions = useServerFn(ruleScopeOptions)
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const debounced = useDebouncedValue(q, 200)
  const [options, setOptions] = useState<RuleScopeOptions | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    fetchOptions({ data: { teamSlug, q: debounced || undefined } })
      .then((o) => {
        if (!cancelled) setOptions(o)
      })
      .catch(() => {
        if (!cancelled) setOptions(null)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, debounced, teamSlug, fetchOptions])

  const needle = q.trim().toLowerCase()
  const showTeam =
    !needle || 'whole team'.includes(needle) || (options?.team.name.toLowerCase().includes(needle) ?? false)
  const orgs = (options?.orgs ?? []).filter((o) => !needle || o.login.toLowerCase().includes(needle))
  const Icon = SCOPE_ICON[value.scope]

  function pick(v: ScopeValue) {
    onChange(v)
    setOpen(false)
    setQ('')
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-invalid={invalid || undefined}
          disabled={disabled}
          className="w-full justify-between font-normal sm:w-80"
        >
          <span className="flex min-w-0 items-center gap-2">
            <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <span className={cn('truncate', value.scope !== 'team' && 'font-mono text-xs')}>{value.label}</span>
          </span>
          <ChevronsUpDownIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-(--radix-popover-trigger-width) min-w-72 p-0" align="start">
        <Command shouldFilter={false}>
          <CommandInput value={q} onValueChange={setQ} placeholder="Search organisations and repositories" />
          <CommandList>
            {loading && !options ? (
              <div className="flex items-center justify-center py-6 text-muted-foreground">
                <Spinner />
              </div>
            ) : (
              <CommandEmpty>Nothing matches “{q}”.</CommandEmpty>
            )}
            {options ? (
              <>
                {showTeam ? (
                  <CommandGroup>
                    <CommandItem value="team" onSelect={() => pick(TEAM_SCOPE)}>
                      <SCOPE_ICON.team className="text-muted-foreground" />
                      <span className="flex-1">Whole team</span>
                      <span className="text-xs text-muted-foreground">every repository</span>
                      <CheckIcon className={cn('size-4', value.scope === 'team' ? 'opacity-100' : 'opacity-0')} />
                    </CommandItem>
                  </CommandGroup>
                ) : null}
                {orgs.length ? (
                  <CommandGroup heading="Organisation">
                    {orgs.map((o) => (
                      <CommandItem
                        key={o.id}
                        value={`org:${o.id}`}
                        onSelect={() => pick({ scope: 'org', scopeId: o.id, label: o.login })}
                      >
                        <GitHubAvatar
                          login={o.login}
                          src={o.avatarUrl}
                          size="xs"
                          shape={accountAvatarShape(o.accountType)}
                        />
                        <span className="flex-1 truncate font-mono text-xs">{o.login}</span>
                        <CheckIcon
                          className={cn(
                            'size-4',
                            value.scope === 'org' && value.scopeId === o.id ? 'opacity-100' : 'opacity-0',
                          )}
                        />
                      </CommandItem>
                    ))}
                  </CommandGroup>
                ) : null}
                {options.repos.length ? (
                  <CommandGroup heading="Repository">
                    {options.repos.map((r) => (
                      <CommandItem
                        key={r.id}
                        value={`repo:${r.id}`}
                        onSelect={() => pick({ scope: 'repo', scopeId: r.id, label: r.fullName })}
                      >
                        <SCOPE_ICON.repo className="text-muted-foreground" />
                        <span className="flex-1 truncate font-mono text-xs">
                          <span className="text-muted-foreground">{r.orgLogin}/</span>
                          {r.name}
                        </span>
                        {r.private ? <LockIcon aria-label="Private" className="size-3 text-muted-foreground" /> : null}
                        <CheckIcon
                          className={cn(
                            'size-4',
                            value.scope === 'repo' && value.scopeId === r.id ? 'opacity-100' : 'opacity-0',
                          )}
                        />
                      </CommandItem>
                    ))}
                    {options.moreRepos ? (
                      <p className="px-2 py-1.5 text-xs text-muted-foreground">Type to find more repositories.</p>
                    ) : null}
                  </CommandGroup>
                ) : null}
              </>
            ) : null}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
