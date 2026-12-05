import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { cn } from '@/lib/utils'
import type { ScopeValue } from './format'

export interface ScopeOptions {
  orgs: Array<{ login: string }>
  repos: Array<{ fullName: string; orgLogin: string; name: string }>
}

/**
 * One select for "where": every organisation and repository, grouped by organisation. Shared by the
 * Overview and the review list so a filter reads the same everywhere.
 */
export function ScopeSelect({
  value,
  onChange,
  options,
  className,
}: {
  value: ScopeValue
  onChange: (value: ScopeValue) => void
  options: ScopeOptions
  className?: string
}) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as ScopeValue)}>
      <SelectTrigger
        aria-label="Organisation or repository"
        className={cn('w-full min-w-44 sm:w-auto sm:max-w-64', value !== 'all' && 'border-foreground/30', className)}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          <SelectItem value="all">All repositories</SelectItem>
        </SelectGroup>
        {options.orgs.map((org) => {
          const repos = options.repos.filter((r) => r.orgLogin === org.login)
          return (
            <SelectGroup key={org.login}>
              <SelectSeparator />
              <SelectLabel className="font-mono">{org.login}</SelectLabel>
              <SelectItem value={`org:${org.login}`}>
                <span className="font-mono">{org.login}</span>
                <span className="text-muted-foreground">all repositories</span>
              </SelectItem>
              {repos.map((r) => (
                <SelectItem key={r.fullName} value={`repo:${r.fullName}`}>
                  <span className="font-mono">
                    <span className="text-muted-foreground">{r.orgLogin}/</span>
                    {r.name}
                  </span>
                </SelectItem>
              ))}
            </SelectGroup>
          )
        })}
      </SelectContent>
    </Select>
  )
}
