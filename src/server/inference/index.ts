import { eq } from 'drizzle-orm'
import type { z } from 'zod'
import type { ProviderKind } from '@/lib/providers'
import { decryptJson, encryptJson } from '../crypto'
import { getDb } from '../db/client'
import { providers } from '../db/schema'
import { getEnv } from '../env'
import { AnthropicEngine } from './anthropic'
import { ClaudeCodeEngine } from './cli/claude-code'
import { CodexEngine } from './cli/codex'
import { type Credentials, parseCredentials } from './credentials'
import { InferenceError } from './errors'
import { MockEngine } from './mock'
import { OpenAiEngine } from './openai'
import type { SystemPrompt } from './tools'
import { parseProviderUrl } from './url-guard'

// CONTRACT (architecture §8) — owner: inference. Types are final.

export {
  classifyHttpStatus,
  humanMessage,
  InferenceError,
  type InferenceErrorKind,
  isInferenceError,
} from './errors'
export type { ProviderKind }

export interface ModelInfo {
  id: string
  name: string
  contextWindow?: number
  /** USD per token, only when the provider's own model list reports prices (OpenRouter does). */
  pricing?: { input: number; output: number }
}

export { type RunCapabilities, type SystemPrompt, systemFor } from './tools'

export interface AgentRequest<T> {
  model: string
  /**
   * Pass a function when the instructions depend on whether the model can read the checkout, so a
   * model is never told to use tools it does not have.
   */
  system: SystemPrompt
  prompt: string
  /** The final answer must validate against this. */
  schema: z.ZodType<T>
  /** Read-only checkout the agent may explore. */
  workspaceDir?: string
  maxSteps?: number
  timeoutMs?: number
  signal?: AbortSignal
  /**
   * `'low'`: the answer is wanted in seconds, so the engine asks for the lightest reasoning the
   * model offers (no extended thinking, lowest effort). Left out, the engine reasons as deeply as
   * it does for a review.
   */
  effort?: 'low'
  /**
   * `true` for one part of a review in parts: a call nobody waits on by itself. An engine that has
   * to queue runs (Codex runs one at a time per provider) lets every other call go before it, so a
   * first look or a single-pass review waits at most for the part already running.
   */
  background?: boolean
  /**
   * What the `mock` engine returns for this request (dev, tests, demos). Callers that want to work
   * without real inference supply it; every other engine ignores it.
   */
  mockOutput?: () => T | Promise<T>
}

export interface AgentUsage {
  inputTokens: number
  outputTokens: number
  costUsd?: number
}

export interface AgentResult<T> {
  output: T
  usage: AgentUsage
  steps: number
  /** The run itself, from when it started (not counting `queuedMs`). */
  durationMs: number
  /** How long the call waited for another run before its own started (Codex); absent when it never queues. */
  queuedMs?: number
}

export type TestResult = { ok: true } | { ok: false; error: string }

export interface InferenceEngine {
  kind: ProviderKind
  listModels(): Promise<ModelInfo[]>
  test(model?: string): Promise<TestResult>
  run<T>(req: AgentRequest<T>): Promise<AgentResult<T>>
}

/**
 * Load a provider row (decrypting its credentials) and build its engine. Throws
 * InferenceError('not_configured') when the provider is gone or its credentials are unusable.
 * Callers are responsible for tenant scoping (the provider id came from resolved team settings).
 */
export async function getEngine(providerId: string): Promise<InferenceEngine> {
  const row = getDb().select().from(providers).where(eq(providers.id, providerId)).get()
  if (!row) throw new InferenceError('not_configured', `Provider ${providerId} no longer exists.`)
  const parsed = parseCredentials(row.kind, safeDecrypt(row.credentialsEnc))
  if (!parsed.ok)
    throw new InferenceError('not_configured', `Provider "${row.label}" has invalid credentials: ${parsed.error}`)

  if (row.kind === 'codex') {
    // Re-read on every run: a previous run may have refreshed (rotated) the tokens.
    const load = () => {
      const fresh = getDb()
        .select({ enc: providers.credentialsEnc })
        .from(providers)
        .where(eq(providers.id, providerId))
        .get()
      if (!fresh) throw new InferenceError('not_configured', `Provider ${providerId} no longer exists.`)
      const creds = parseCredentials('codex', safeDecrypt(fresh.enc))
      if (!creds.ok)
        throw new InferenceError('not_configured', `Provider "${row.label}" has invalid credentials: ${creds.error}`)
      return creds.value.authJson
    }
    const save = (authJson: string) => {
      getDb()
        .update(providers)
        .set({ credentialsEnc: encryptJson({ authJson }) })
        .where(eq(providers.id, providerId))
        .run()
    }
    return buildEngine('codex', parsed.value, row.baseUrl, {
      lockKey: providerId,
      loadAuthJson: load,
      saveAuthJson: save,
    })
  }
  return buildEngine(row.kind, parsed.value, row.baseUrl)
}

/** Build an engine from plaintext credentials (used by "Test connection" before saving). */
export function engineFromCredentials(
  kind: ProviderKind,
  credentials: unknown,
  baseUrl?: string | null,
): InferenceEngine {
  const parsed = parseCredentials(kind, credentials)
  if (!parsed.ok) throw new InferenceError('not_configured', parsed.error)
  return buildEngine(kind, parsed.value, baseUrl ?? null)
}

interface CodexWiring {
  lockKey: string
  loadAuthJson: () => string
  saveAuthJson?: (authJson: string) => void
}

function buildEngine(
  kind: ProviderKind,
  credentials: Credentials[ProviderKind],
  baseUrl: string | null,
  codex?: CodexWiring,
): InferenceEngine {
  const env = getEnv()
  switch (kind) {
    case 'anthropic':
      return new AnthropicEngine({ apiKey: (credentials as Credentials['anthropic']).apiKey })
    case 'openai':
    case 'openrouter':
      return new OpenAiEngine({ kind, apiKey: (credentials as Credentials['openai']).apiKey })
    case 'openai_compatible': {
      if (!baseUrl) throw new InferenceError('not_configured', 'An OpenAI-compatible provider needs a base URL.')
      parseProviderUrl(baseUrl)
      return new OpenAiEngine({
        kind,
        apiKey: (credentials as Credentials['openai_compatible']).apiKey,
        baseURL: baseUrl,
        allowPrivateUrls: env.SQUASH_ALLOW_PRIVATE_PROVIDER_URLS,
      })
    }
    case 'claude_code':
      return new ClaudeCodeEngine({
        oauthToken: (credentials as Credentials['claude_code']).oauthToken,
        binary: env.SQUASH_CLAUDE_BIN,
      })
    case 'codex': {
      const authJson = (credentials as Credentials['codex']).authJson
      return new CodexEngine({
        binary: env.SQUASH_CODEX_BIN,
        lockKey: codex?.lockKey ?? `unsaved:${Math.random()}`,
        loadAuthJson: codex?.loadAuthJson ?? (() => authJson),
        saveAuthJson: codex?.saveAuthJson,
      })
    }
    case 'mock':
      return new MockEngine()
  }
  throw new InferenceError('not_configured', `Unknown provider kind "${String(kind)}".`)
}

function safeDecrypt(enc: string): unknown {
  try {
    return decryptJson(enc)
  } catch {
    throw new InferenceError('not_configured', 'Provider credentials cannot be decrypted (was SQUASH_SECRET changed?).')
  }
}
