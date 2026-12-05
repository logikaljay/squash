import { ChevronLeftIcon, ChevronRightIcon, SearchIcon, XIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { formatNumber } from '@/lib/format'
import { cn } from '@/lib/utils'

// Data-table conventions (see AGENTS.md "UI conventions → Tables"):
//   <DataTableToolbar search={…}> <FilterSelect …/> </DataTableToolbar>
//   <DataTableFrame> <Table>…</Table> </DataTableFrame>
//   <DataTablePagination page={…} pageSize={…} total={…} onPageChange={…} />
// Keep search/filter/page in the URL (route `validateSearch`) so views are linkable.

/** Search box + filters on the left, actions on the right. Wraps on phones. */
export function DataTableToolbar({
  search,
  children,
  actions,
  className,
}: {
  search?: { value: string; onChange: (value: string) => void; placeholder?: string; label?: string }
  /** Filters (FilterSelect, ToggleGroup, …). */
  children?: ReactNode
  actions?: ReactNode
  className?: string
}) {
  return (
    <div className={cn('flex flex-wrap items-center gap-2', className)}>
      {search ? (
        <InputGroup className="w-full sm:w-64">
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            value={search.value}
            onChange={(e) => search.onChange(e.target.value)}
            placeholder={search.placeholder ?? 'Search'}
            aria-label={search.label ?? search.placeholder ?? 'Search'}
            className="[&::-webkit-search-cancel-button]:hidden"
          />
          {search.value ? (
            <InputGroupAddon align="inline-end">
              <InputGroupButton size="icon-xs" aria-label="Clear search" onClick={() => search.onChange('')}>
                <XIcon />
              </InputGroupButton>
            </InputGroupAddon>
          ) : null}
        </InputGroup>
      ) : null}
      {children}
      {actions ? <div className="ml-auto flex items-center gap-2">{actions}</div> : null}
    </div>
  )
}

export interface FilterOption<T extends string = string> {
  value: T
  label: ReactNode
}

/** A single-choice filter. `value === 'all'` (the default option) means "no filter". */
export function FilterSelect<T extends string>({
  label,
  value,
  onChange,
  options,
  allLabel,
  className,
}: {
  /** Accessible name, e.g. "Severity". */
  label: string
  value: T | 'all'
  onChange: (value: T | 'all') => void
  options: FilterOption<T>[]
  /** Text for the no-filter option, e.g. "All severities". */
  allLabel: string
  className?: string
}) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as T | 'all')}>
      <SelectTrigger
        aria-label={label}
        className={cn('min-w-36', value !== 'all' && 'border-foreground/30', className)}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          <SelectItem value="all">{allLabel}</SelectItem>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  )
}

/** The bordered frame tables sit in. Scrolls sideways on narrow screens instead of squashing. */
export function DataTableFrame({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        'overflow-hidden rounded-lg border bg-card [&_[data-slot=table-container]]:overflow-x-auto',
        '[&_thead_th]:h-9 [&_thead_th]:text-xs [&_thead_th]:font-medium [&_thead_th]:text-muted-foreground',
        '[&_td:first-child]:pl-4 [&_th:first-child]:pl-4 [&_td:last-child]:pr-4 [&_th:last-child]:pr-4',
        className,
      )}
    >
      {children}
    </div>
  )
}

/** "21–40 of 137" with previous/next. `page` is 1-based. Renders nothing when everything fits. */
export function DataTablePagination({
  page,
  pageSize,
  total,
  onPageChange,
  className,
}: {
  page: number
  pageSize: number
  total: number
  onPageChange: (page: number) => void
  className?: string
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize))
  if (total <= pageSize && page === 1) return null
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1
  const to = Math.min(total, page * pageSize)
  return (
    <div className={cn('flex items-center justify-between gap-4 text-muted-foreground', className)}>
      <p className="num text-xs" aria-live="polite">
        {formatNumber(from)}–{formatNumber(to)} of {formatNumber(total)}
      </p>
      <div className="flex items-center gap-1">
        <Button
          variant="outline"
          size="sm"
          onClick={() => onPageChange(page - 1)}
          disabled={page <= 1}
          aria-label="Previous page"
        >
          <ChevronLeftIcon data-icon="inline-start" />
          Previous
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => onPageChange(page + 1)}
          disabled={page >= pages}
          aria-label="Next page"
        >
          Next
          <ChevronRightIcon data-icon="inline-end" />
        </Button>
      </div>
    </div>
  )
}

/** Loading rows for a table whose columns you already know. */
export function TableSkeleton({
  columns,
  rows = 6,
  header = true,
}: {
  /** Header labels, or a count when there is no header. */
  columns: string[] | number
  rows?: number
  header?: boolean
}) {
  const cols = typeof columns === 'number' ? Array.from({ length: columns }, () => '') : columns
  return (
    <Table aria-busy>
      {header && typeof columns !== 'number' ? (
        <TableHeader>
          <TableRow>
            {cols.map((c, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: static skeleton
              <TableHead key={i}>{c}</TableHead>
            ))}
          </TableRow>
        </TableHeader>
      ) : null}
      <TableBody>
        {Array.from({ length: rows }, (_, r) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: static skeleton
          <TableRow key={r}>
            {cols.map((_, c) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: static skeleton
              <TableCell key={c}>
                <Skeleton className={cn('h-4', c === 0 ? 'w-48' : 'w-16')} />
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

/** A full-width row for "no results" inside a table body. */
export function TableEmptyRow({ colSpan, children }: { colSpan: number; children: ReactNode }) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell colSpan={colSpan} className="h-32 text-center whitespace-normal text-muted-foreground">
        {children}
      </TableCell>
    </TableRow>
  )
}
