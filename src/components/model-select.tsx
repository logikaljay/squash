import { LayersIcon } from 'lucide-react'
import { type ReactNode, type Ref, useMemo, useRef, useState } from 'react'
import { companyLabel, ProviderLogo } from '@/components/provider-logo'
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  useComboboxAnchor,
} from '@/components/ui/combobox'
import { InputGroupAddon } from '@/components/ui/input-group'
import { Spinner } from '@/components/ui/spinner'
import { technicalInputProps } from '@/lib/input-props'
import { formatPricePer1M, modelCompany, type PricedModel } from '@/lib/model-catalog'
import type { ProviderKind } from '@/lib/providers'
import { cn } from '@/lib/utils'

// A model shaped for the combobox: the id we store, a display label, and the company that makes it
// (the slug before "/" in the id, or the provider's own) for the left rail.
interface ModelOption {
  value: string
  label: string
  company: string
  companyLabel: string
  pricing: { input: number; output: number } | null
  /** The "use what I typed" row: a model id the provider did not list. */
  custom?: boolean
}

interface CompanyEntry {
  slug: string
  label: string
  count: number
}

/** "Anthropic: Claude Opus 5.5" → "Claude Opus 5.5": the row already shows whose model it is. */
function withoutCompanyPrefix(name: string, id: string): string {
  if (!id.includes('/')) return name
  const colon = name.indexOf(': ')
  return colon > 0 && colon < name.length - 2 ? name.slice(colon + 2) : name
}

function toOption(m: PricedModel, kind: ProviderKind | null | undefined): ModelOption {
  const company = modelCompany(m.id, kind)
  return {
    value: m.id,
    label: m.name ? withoutCompanyPrefix(m.name, m.id) : m.id,
    company,
    companyLabel: companyLabel(company),
    pricing: m.pricing ?? null,
  }
}

function unlisted(id: string, kind: ProviderKind | null | undefined, custom = false): ModelOption {
  const company = modelCompany(id, kind)
  return { value: id, label: id, company, companyLabel: companyLabel(company), pricing: null, custom }
}

// Cheapest first where the provider quotes prices (by output, then input, then name); models
// without a price keep the provider's own order, after the priced ones.
function byPriceAscending(a: ModelOption, b: ModelOption): number {
  if (!a.pricing && !b.pricing) return 0
  const aOut = a.pricing?.output ?? Number.POSITIVE_INFINITY
  const bOut = b.pricing?.output ?? Number.POSITIVE_INFINITY
  if (aOut !== bOut) return aOut - bOut
  const aIn = a.pricing?.input ?? Number.POSITIVE_INFINITY
  const bIn = b.pricing?.input ?? Number.POSITIVE_INFINITY
  if (aIn !== bIn) return aIn - bIn
  return a.label.localeCompare(b.label)
}

/**
 * The model selector (same design as agenthub's): a select-style combobox whose popup lists the
 * provider's whole catalogue. A rail of model companies (logo + count) narrows the list of model
 * names; prices per 1M tokens appear where the provider reports them. The stored value is the
 * model id.
 *
 * Unlike a closed catalogue, a provider's list can be slow, empty or wrong, so typing an id that is
 * not listed offers it as the first row, and the list may still be loading while the popup is open.
 */
export function ModelSelect({
  models,
  value,
  onChange,
  kind,
  placeholder,
  className,
  disabled = false,
  loading = false,
  loadingLabel = 'Loading models…',
  emptyLabel = 'No models listed. Type a model id.',
  open,
  onOpenChange,
  inputRef,
  id,
  'aria-label': ariaLabel = 'Model',
}: {
  models: PricedModel[]
  /** The stored model id; "" when none is chosen. */
  value: string
  onChange: (value: string) => void
  /** The provider the list came from: decides the company of ids without a `company/` prefix. */
  kind?: ProviderKind | null
  placeholder?: string
  className?: string
  disabled?: boolean
  /** The list is still being fetched. The popup stays usable: a typed id can be chosen meanwhile. */
  loading?: boolean
  loadingLabel?: string
  emptyLabel?: string
  open?: boolean
  onOpenChange?: (open: boolean) => void
  inputRef?: Ref<HTMLInputElement>
  id?: string
  'aria-label'?: string
}) {
  const anchor = useComboboxAnchor()
  const options = useMemo(() => models.map((m) => toOption(m, kind)), [models, kind])

  // Companies for the rail, alphabetical. One company is not a choice, so the rail needs two.
  const companies = useMemo<CompanyEntry[]>(() => {
    const bySlug = new Map<string, CompanyEntry>()
    for (const o of options) {
      const entry = bySlug.get(o.company)
      if (entry) entry.count += 1
      else bySlug.set(o.company, { slug: o.company, label: o.companyLabel, count: 1 })
    }
    return [...bySlug.values()].sort((a, b) => a.label.localeCompare(b.label))
  }, [options])
  const showRail = companies.length > 1

  const [railCompany, setRailCompany] = useState<string | null>(null)
  const activeCompany = showRail && companies.some((c) => c.slug === railCompany) ? railCompany : null

  // The option matching the saved id, or a synthetic one so a value the list does not have (a
  // typed id, a model the provider no longer lists, a list that has not loaded) still displays.
  const selected = useMemo<ModelOption | null>(() => {
    if (!value) return null
    return options.find((o) => o.value === value) ?? unlisted(value, kind)
  }, [value, options, kind])

  // What is in the input. Base UI writes the selected id there, so "typed something" means it
  // differs from that.
  const [inputValue, setInputValue] = useState('')
  const typed = inputValue.trim()
  const custom = useMemo<ModelOption | null>(() => {
    if (!typed || typed === selected?.value) return null
    if (options.some((o) => o.value === typed)) return null
    return unlisted(typed, kind, true)
  }, [typed, selected, options, kind])

  const visible = useMemo(() => {
    const list = activeCompany === null ? [...options] : options.filter((o) => o.company === activeCompany)
    list.sort(byPriceAscending)
    // Last, not first: arrowing down from a search should land on a listed model.
    return custom ? [...list, custom] : list
  }, [options, activeCompany, custom])

  const filter = (item: ModelOption, query: string) => {
    if (item.custom) return true
    const q = query.trim().toLowerCase()
    if (!q) return true
    return (
      item.label.toLowerCase().includes(q) ||
      item.value.toLowerCase().includes(q) ||
      item.companyLabel.toLowerCase().includes(q)
    )
  }

  // Open state is the caller's when it passes `open`, ours otherwise.
  const [innerOpen, setInnerOpen] = useState(false)
  const isOpen = open ?? innerOpen
  const setOpen = (next: boolean) => {
    setInnerOpen(next)
    onOpenChange?.(next)
  }
  const highlighted = useRef<ModelOption | null>(null)

  const pricing = selected?.pricing ?? null
  const anyPriced = options.some((o) => o.pricing)

  return (
    <div className={cn('flex w-full min-w-0 flex-col gap-1.5', className)}>
      <Combobox
        items={visible}
        value={selected}
        onValueChange={(o: ModelOption | null) => {
          if (o && o.value !== value) onChange(o.value)
        }}
        onInputValueChange={(v: string) => setInputValue(v)}
        onItemHighlighted={(o: ModelOption | undefined) => {
          highlighted.current = o ?? null
        }}
        // The field shows the stored id (an identifier, so mono), the same before and after the
        // provider's list has loaded; the rows show each model's name.
        itemToStringLabel={(o: ModelOption) => o.value}
        itemToStringValue={(o: ModelOption) => o.value}
        isItemEqualToValue={(a: ModelOption, b: ModelOption) => a.value === b.value}
        filter={filter}
        open={isOpen}
        onOpenChange={(next: boolean) => setOpen(next)}
        disabled={disabled}
      >
        <div ref={anchor} className="w-full">
          <ComboboxInput
            ref={inputRef}
            id={id}
            aria-label={ariaLabel}
            className="w-full [&_input]:font-mono [&_input]:placeholder:font-sans"
            {...technicalInputProps}
            placeholder={placeholder ?? 'Search models or type an id'}
            disabled={disabled}
            onKeyDown={(e) => {
              // A free-text field as well as a list: Enter with no row highlighted takes the typed id.
              if (e.key !== 'Enter' || highlighted.current || !custom) return
              e.preventDefault()
              onChange(custom.value)
              setOpen(false)
            }}
          >
            {selected ? (
              <InputGroupAddon align="inline-start">
                <ProviderLogo provider={selected.company} className="size-5" />
              </InputGroupAddon>
            ) : null}
          </ComboboxInput>
        </div>
        {/* Wide enough for the rail and a model name side by side, whatever the field's width. */}
        <ComboboxContent anchor={anchor} className={cn(showRail && 'sm:data-[chips=true]:min-w-[34rem]')}>
          {/*
            Side by side only once there is width for it. On a phone the popup is about 330px, and
            a fixed rail leaves the model name a few characters; there the company filter becomes a
            horizontal scroller above a full-width list instead.
          */}
          <div className="flex max-h-[min(24rem,var(--available-height))] flex-col sm:max-h-[min(20rem,var(--available-height))] sm:flex-row">
            {showRail ? (
              // biome-ignore lint/a11y/useSemanticElements: a filter toolbar inside a listbox popup, not a form fieldset
              <div
                className="no-scrollbar flex shrink-0 gap-1 overflow-x-auto overflow-y-hidden border-b p-1 sm:w-40 sm:flex-col sm:gap-0.5 sm:overflow-x-hidden sm:overflow-y-auto sm:border-r sm:border-b-0"
                role="group"
                aria-label="Filter by company"
              >
                <RailButton
                  active={activeCompany === null}
                  onSelect={() => setRailCompany(null)}
                  icon={
                    <span className="flex size-5 shrink-0 items-center justify-center">
                      <LayersIcon className="size-4" />
                    </span>
                  }
                  label="All companies"
                  count={options.length}
                />
                {companies.map((c) => (
                  <RailButton
                    key={c.slug}
                    active={activeCompany === c.slug}
                    onSelect={() => setRailCompany(c.slug)}
                    icon={<ProviderLogo provider={c.slug} className="size-5" />}
                    label={c.label}
                    count={c.count}
                  />
                ))}
              </div>
            ) : null}
            <div className="flex min-w-0 flex-1 flex-col">
              {loading ? (
                <p className="flex items-center gap-2 px-3 py-2.5 text-sm text-muted-foreground">
                  <Spinner /> {loadingLabel}
                </p>
              ) : (
                <ComboboxEmpty>{options.length === 0 ? emptyLabel : 'No matching models.'}</ComboboxEmpty>
              )}
              <ComboboxList className="max-h-none flex-1">
                {(item: ModelOption) => (
                  <ComboboxItem key={item.custom ? '__custom__' : item.value} value={item}>
                    <ProviderLogo provider={item.company} className="size-5" />
                    {item.custom ? (
                      <span className="min-w-0 flex-1 truncate">
                        Use <span className="font-mono">{item.value}</span>
                      </span>
                    ) : (
                      // The name owns the row; the price (or the id) sits under it until there is
                      // room for both side by side.
                      <span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-2">
                        <span className={cn('min-w-0 truncate', item.label === item.value && 'font-mono')}>
                          {item.label}
                        </span>
                        {item.pricing ? (
                          <span className="num text-xs text-muted-foreground sm:ml-auto sm:shrink-0">
                            in {formatPricePer1M(item.pricing.input)} · out {formatPricePer1M(item.pricing.output)}
                          </span>
                        ) : item.label !== item.value ? (
                          <span className="min-w-0 truncate font-mono text-xs text-muted-foreground sm:ml-auto sm:max-w-[55%]">
                            {item.value}
                          </span>
                        ) : null}
                      </span>
                    )}
                  </ComboboxItem>
                )}
              </ComboboxList>
            </div>
          </div>
        </ComboboxContent>
      </Combobox>

      {selected && pricing ? (
        <p className="text-xs text-muted-foreground">
          <span className="num text-foreground">{formatPricePer1M(pricing.input)}</span> / 1M input ·{' '}
          <span className="num text-foreground">{formatPricePer1M(pricing.output)}</span> / 1M output
        </p>
      ) : selected && anyPriced ? (
        <p className="text-xs text-muted-foreground">Price unavailable for this model.</p>
      ) : null}
    </div>
  )
}

function RailButton({
  active,
  onSelect,
  icon,
  label,
  count,
}: {
  active: boolean
  onSelect: () => void
  icon: ReactNode
  label: string
  count: number
}) {
  return (
    <button
      type="button"
      // The input keeps focus (arrow keys and typing drive the list); the rail is a pointer filter.
      tabIndex={-1}
      aria-pressed={active}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onSelect}
      className={cn(
        'flex gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors',
        // A chip in the phone scroller, a full-width rail row from sm up. shrink-0 at every width:
        // these are flex children of a scrolling container, so letting them shrink squashes the
        // rail rows until their two lines of text overlap. The container scrolls instead.
        'min-h-9 shrink-0 items-center whitespace-nowrap sm:min-h-0 sm:w-full sm:items-start',
        active
          ? 'bg-accent font-medium text-accent-foreground'
          : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
      )}
    >
      {icon}
      <span className="min-w-0 sm:flex-1">
        <span className="block sm:truncate">
          {label}
          {/* The count only earns its own line once the rail is vertical. */}
          <span className="num ml-1.5 font-normal text-muted-foreground sm:hidden">{count}</span>
        </span>
        <span className="num hidden text-xs font-normal text-muted-foreground sm:block">
          {count} {count === 1 ? 'model' : 'models'}
        </span>
      </span>
    </button>
  )
}
