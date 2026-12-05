import { describe, expect, test } from 'bun:test'
import { formatPricePer1M, KIND_LOGO, modelCompany } from './model-catalog'
import { PROVIDER_KINDS } from './providers'

describe('modelCompany', () => {
  test('is the slug before the slash, lower-cased', () => {
    expect(modelCompany('anthropic/claude-sonnet-4.5')).toBe('anthropic')
    expect(modelCompany('Meta-Llama/llama-3.3-70b-instruct:free', 'openrouter')).toBe('meta-llama')
    // Only the first segment: some gateways nest further.
    expect(modelCompany('openai/gpt-5/preview', 'openai_compatible')).toBe('openai')
  })

  test('falls back to the provider for ids without a company prefix', () => {
    expect(modelCompany('claude-opus-5-5', 'anthropic')).toBe('anthropic')
    expect(modelCompany('sonnet', 'claude_code')).toBe('anthropic')
    expect(modelCompany('gpt-5.5', 'openai')).toBe('openai')
    expect(modelCompany('gpt-5.5-codex', 'codex')).toBe('openai')
  })

  test('has no answer for custom endpoints, aggregators without a prefix, or no provider', () => {
    expect(modelCompany('llama3.1:8b', 'openai_compatible')).toBe('')
    expect(modelCompany('auto', 'openrouter')).toBe('')
    expect(modelCompany('whatever')).toBe('')
    expect(modelCompany('/leading-slash', 'openai_compatible')).toBe('')
  })

  test('every provider kind has a logo entry', () => {
    for (const kind of PROVIDER_KINDS) expect(typeof KIND_LOGO[kind]).toBe('string')
  })
})

describe('formatPricePer1M', () => {
  test('dollars per million tokens, three decimals under a dollar', () => {
    expect(formatPricePer1M(0.000003)).toBe('$3.00')
    expect(formatPricePer1M(0.000015)).toBe('$15.00')
    expect(formatPricePer1M(0.00000015)).toBe('$0.150')
    expect(formatPricePer1M(0.0000001)).toBe('$0.100')
    expect(formatPricePer1M(0)).toBe('$0.00')
  })
})
