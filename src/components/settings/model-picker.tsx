import { useServerFn } from '@tanstack/react-start'
import { TriangleAlertIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { ModelSelect } from '@/components/model-select'
import { ProviderLogo } from '@/components/provider-logo'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { errorMessage } from '@/lib/errors'
import { KIND_LOGO, type PricedModel } from '@/lib/model-catalog'
import { providerLabel } from '@/lib/providers'
import type { ModelChoice } from '@/lib/settings'
import { listProviderModels } from '@/server/fns/providers'
import type { ProviderOption } from '@/server/settings/service'

type ModelEntry = PricedModel

type ModelsState =
  | { status: 'loading' }
  | { status: 'ready'; models: ModelEntry[]; error: string | null }
  | { status: 'error'; error: string }

// Live model lists per provider, shared between pickers on the page and kept for the session.
const modelCache = new Map<string, { models: ModelEntry[]; error: string | null }>()

/** Fetches when `enabled` (the list is open): listing can be slow and goes to the provider. */
function useProviderModels(teamSlug: string, providerId: string | null, enabled: boolean): ModelsState {
  const fetchModels = useServerFn(listProviderModels)
  const [state, setState] = useState<ModelsState>({ status: 'loading' })
  useEffect(() => {
    if (!providerId || !enabled) return
    const cached = modelCache.get(providerId)
    if (cached) {
      setState({ status: 'ready', ...cached })
      return
    }
    let live = true
    setState({ status: 'loading' })
    fetchModels({ data: { teamSlug, providerId } })
      .then((r) => {
        const value = {
          models: r.models.map((m): ModelEntry => ({ id: m.id, name: m.name, pricing: m.pricing ?? null })),
          error: r.error,
        }
        if (!r.error) modelCache.set(providerId, value)
        if (live) setState({ status: 'ready', ...value })
      })
      .catch((e: unknown) => {
        if (live) setState({ status: 'error', error: errorMessage(e) })
      })
    return () => {
      live = false
    }
  }, [teamSlug, providerId, enabled, fetchModels])
  return state
}

/**
 * Provider + model. Picking a model (from the live list, or a typed id) calls `onChange`; picking
 * only a provider waits for the model. `value` is the effective model at this scope.
 */
export function ModelPicker({
  teamSlug,
  providers,
  value,
  onChange,
  disabled = false,
  initialProviderId,
  autoOpen = false,
  id,
}: {
  teamSlug: string
  providers: ProviderOption[]
  value: ModelChoice | null
  onChange: (choice: ModelChoice) => void
  disabled?: boolean
  /** Preselect a provider (e.g. one that was just added). */
  initialProviderId?: string | null
  /** Open the model list straight away (after a provider was just added). */
  autoOpen?: boolean
  id?: string
}) {
  const valueProvider = value && providers.some((p) => p.id === value.providerId) ? value.providerId : null
  const [providerId, setProviderId] = useState<string | null>(
    initialProviderId ?? valueProvider ?? (providers.length === 1 ? (providers[0]?.id ?? null) : null),
  )
  // Follow the saved value when it changes underneath us (reset, another tab).
  useEffect(() => {
    if (valueProvider) setProviderId(valueProvider)
  }, [valueProvider])
  useEffect(() => {
    if (initialProviderId) setProviderId(initialProviderId)
  }, [initialProviderId])

  const [open, setOpen] = useState(autoOpen)
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (autoOpen) {
      setOpen(true)
      inputRef.current?.focus()
    }
  }, [autoOpen])
  const openAfterSelect = useRef(false)
  // Start fetching once the list has been opened for this provider; keep the result afterwards.
  // Listing goes to the provider (and can be slow), so merely viewing the page never triggers it.
  const [wanted, setWanted] = useState<string | null>(null)
  useEffect(() => {
    if (open && providerId) setWanted(providerId)
  }, [open, providerId])
  const models = useProviderModels(teamSlug, providerId, wanted === providerId)
  const provider = providers.find((p) => p.id === providerId) ?? null
  const currentModel = value && value.providerId === providerId ? value.model : ''

  function choose(model: string) {
    const trimmed = model.trim()
    if (!providerId || !trimmed) return
    if (value && value.providerId === providerId && value.model === trimmed) return
    onChange({ providerId, model: trimmed })
  }

  const fetching = wanted === providerId
  const list = fetching && models.status === 'ready' ? models.models : []
  const listError = !fetching || models.status === 'loading' ? null : models.error
  const providerName = provider?.label ?? 'the provider'

  return (
    <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-start">
      <Select
        value={providerId ?? ''}
        onValueChange={(v) => {
          setProviderId(v)
          openAfterSelect.current = v !== value?.providerId
        }}
        disabled={disabled}
      >
        <SelectTrigger id={id} aria-label="Provider" className="w-full sm:w-56">
          <SelectValue placeholder="Choose a provider">
            {provider ? (
              <span className="flex min-w-0 items-center gap-2">
                <ProviderLogo provider={KIND_LOGO[provider.kind]} label={provider.label} className="size-5" />
                <span className="truncate">{provider.label}</span>
              </span>
            ) : null}
          </SelectValue>
        </SelectTrigger>
        <SelectContent
          onCloseAutoFocus={(e) => {
            // A new provider needs a model: go straight to the model list instead of back to the select.
            if (!openAfterSelect.current) return
            openAfterSelect.current = false
            e.preventDefault()
            inputRef.current?.focus()
            setOpen(true)
          }}
        >
          <SelectGroup>
            {providers.map((p) => (
              <SelectItem key={p.id} value={p.id}>
                <ProviderLogo provider={KIND_LOGO[p.kind]} label={p.label} className="size-5" />
                <span className="truncate">{p.label}</span>
                {p.label !== providerLabel(p.kind) ? (
                  <span className="text-muted-foreground">{providerLabel(p.kind)}</span>
                ) : null}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>

      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <ModelSelect
          models={list}
          value={currentModel}
          onChange={choose}
          kind={provider?.kind}
          disabled={disabled || !providerId}
          placeholder={providerId ? 'Search models or type an id' : 'Choose a provider first'}
          loading={fetching && models.status === 'loading'}
          loadingLabel={`Loading models from ${providerName}…`}
          emptyLabel={
            listError ? 'Type a model id.' : `${provider?.label ?? 'This provider'} lists no models. Type a model id.`
          }
          open={open && !!providerId && !disabled}
          onOpenChange={setOpen}
          inputRef={inputRef}
        />
        {providerId && listError ? (
          <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
            <TriangleAlertIcon aria-hidden className="mt-px size-3.5 shrink-0 text-warning" />
            <span className="min-w-0 text-pretty">
              Couldn’t list models from {providerName}: {listError.replace(/\.\s*$/, '')}. You can still type a model
              id.
            </span>
          </p>
        ) : null}
      </div>
    </div>
  )
}
