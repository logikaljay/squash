import { z } from 'zod'
import type { ProviderKind } from '@/lib/providers'

// Per-kind credential shapes (what lives inside `providers.credentialsEnc`). The UI's form fields
// come from src/lib/providers.ts; keep the keys in sync.

const secret = (label: string) =>
  z
    .string({ error: `${label} is required.` })
    .trim()
    .min(8, `${label} looks too short.`)
    .max(4096, `${label} is too long.`)
    .refine((v) => !/\s/.test(v), `${label} must not contain spaces or line breaks.`)

const anthropic = z.object({ apiKey: secret('API key') })
const openai = z.object({ apiKey: secret('API key') })
const openrouter = z.object({ apiKey: secret('API key') })
const openaiCompatible = z.object({
  apiKey: z
    .string()
    .trim()
    .max(4096)
    .optional()
    .transform((v) => (v ? v : undefined)),
})
const claudeCode = z.object({ oauthToken: secret('OAuth token') })

/**
 * Codex's `auth.json` as written by `codex login` (ChatGPT sign-in). We keep the original text so
 * the refreshed file can be written back byte-for-byte by Codex itself.
 */
export const codexAuthFile = z
  .object({
    OPENAI_API_KEY: z.string().nullish(),
    tokens: z
      .object({
        id_token: z.unknown().optional(),
        access_token: z.string().optional(),
        refresh_token: z.string().optional(),
        account_id: z.string().nullish(),
      })
      .loose()
      .nullish(),
  })
  .loose()
  .refine((a) => Boolean(a.tokens?.refresh_token || a.tokens?.access_token || a.OPENAI_API_KEY), {
    message: 'auth.json has neither ChatGPT tokens nor an API key. Run `codex login` and paste ~/.codex/auth.json.',
  })

const codex = z.object({
  authJson: z
    .string({ error: 'auth.json is required.' })
    .trim()
    .min(2, 'auth.json is required.')
    .max(64 * 1024, 'auth.json is too large.')
    .superRefine((text, ctx) => {
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        ctx.addIssue({ code: 'custom', message: 'auth.json is not valid JSON. Paste the whole file.' })
        return
      }
      const result = codexAuthFile.safeParse(parsed)
      if (!result.success)
        ctx.addIssue({ code: 'custom', message: result.error.issues[0]?.message ?? 'Invalid auth.json.' })
    }),
})

const mock = z.object({}).loose()

export const CREDENTIAL_SCHEMAS = {
  anthropic,
  openai,
  openrouter,
  openai_compatible: openaiCompatible,
  claude_code: claudeCode,
  codex,
  mock,
} satisfies Record<ProviderKind, z.ZodType>

export type Credentials = {
  anthropic: z.output<typeof anthropic>
  openai: z.output<typeof openai>
  openrouter: z.output<typeof openrouter>
  openai_compatible: z.output<typeof openaiCompatible>
  claude_code: z.output<typeof claudeCode>
  codex: z.output<typeof codex>
  mock: Record<string, unknown>
}

export type ParsedCredentials<K extends ProviderKind = ProviderKind> = Credentials[K]

/** Validate plaintext credentials for a kind. Returns a readable error instead of throwing. */
export function parseCredentials<K extends ProviderKind>(
  kind: K,
  raw: unknown,
): { ok: true; value: Credentials[K] } | { ok: false; error: string } {
  const schema = CREDENTIAL_SCHEMAS[kind] as z.ZodType
  if (!schema) return { ok: false, error: `Unknown provider kind "${kind}".` }
  const result = schema.safeParse(raw ?? {})
  if (result.success) return { ok: true, value: result.data as Credentials[K] }
  const issue = result.error.issues[0]
  return {
    ok: false,
    error: issue ? `${issue.path.length ? `${issue.path.join('.')}: ` : ''}${issue.message}` : 'Invalid credentials.',
  }
}

/** `sk-ant-api03-abcd…4f2a` → `sk-ant-…4f2a`. Never more than a prefix and the last 4 chars. */
export function maskSecret(value: string): string {
  const v = value.trim()
  if (v.length < 12) return '…'
  const dash = v.indexOf('-', v.indexOf('-') + 1)
  const prefix = dash > 0 && dash <= 8 ? v.slice(0, dash + 1) : v.slice(0, 3)
  return `${prefix}…${v.slice(-4)}`
}

/** A safe-to-display hint for a provider's credentials (never the secret itself). */
export function credentialHint(kind: ProviderKind, credentials: unknown): string | null {
  const c = (credentials ?? {}) as Record<string, unknown>
  switch (kind) {
    case 'anthropic':
    case 'openai':
    case 'openrouter':
    case 'openai_compatible':
      return typeof c.apiKey === 'string' && c.apiKey ? maskSecret(c.apiKey) : null
    case 'claude_code':
      return typeof c.oauthToken === 'string' ? maskSecret(c.oauthToken) : null
    case 'codex': {
      try {
        const auth = JSON.parse(String(c.authJson)) as { tokens?: { account_id?: unknown }; OPENAI_API_KEY?: unknown }
        if (typeof auth.tokens?.account_id === 'string' && auth.tokens.account_id.length >= 4) {
          return `ChatGPT account …${auth.tokens.account_id.slice(-4)}`
        }
        if (typeof auth.OPENAI_API_KEY === 'string') return maskSecret(auth.OPENAI_API_KEY)
        return 'ChatGPT sign-in'
      } catch {
        return null
      }
    }
    case 'mock':
      return null
  }
}
