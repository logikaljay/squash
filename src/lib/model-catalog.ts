import type { ProviderKind } from './providers'

// Client-safe helpers for presenting a provider's model list: which company makes a model, and
// what it costs when the provider says. No server imports.

/** A model as the selector shows it. `pricing` is USD per token, as the provider quotes it. */
export interface PricedModel {
  id: string
  name?: string
  /** Null/undefined when the provider does not report prices (most do not; OpenRouter does). */
  pricing?: { input: number; output: number } | null
}

/**
 * The company to file a model under when its id has no `company/` prefix: the provider it comes
 * from. Aggregators (OpenRouter) always prefix; custom endpoints (Ollama, vLLM) have no one answer.
 */
const KIND_COMPANY: Record<ProviderKind, string> = {
  anthropic: 'anthropic',
  claude_code: 'anthropic',
  openai: 'openai',
  codex: 'openai',
  openrouter: '',
  openai_compatible: '',
  mock: '',
}

/** Company slug for a model id: the part before "/" (`anthropic/claude-…`), else the provider's own. */
export function modelCompany(id: string, kind?: ProviderKind | null): string {
  const slash = id.indexOf('/')
  if (slash > 0) return id.slice(0, slash).toLowerCase()
  return kind ? KIND_COMPANY[kind] : ''
}

/** Logo slug for a configured provider (see `components/provider-logo.tsx`). */
export const KIND_LOGO: Record<ProviderKind, string> = {
  anthropic: 'anthropic',
  claude_code: 'claude',
  openai: 'openai',
  codex: 'codex',
  openrouter: 'openrouter',
  openai_compatible: '',
  mock: '',
}

/** A per-token USD rate as dollars per million tokens: "$3.00", "$0.150". */
export function formatPricePer1M(usdPerToken: number): string {
  const per1M = usdPerToken * 1_000_000
  const decimals = per1M > 0 && per1M < 1 ? 3 : 2
  return `$${per1M.toFixed(decimals)}`
}
