import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

// zod-validated environment (architecture §11). Read it with `getEnv()`; never read
// `process.env.SQUASH_*` directly elsewhere.

const boolFlag = z
  .string()
  .optional()
  .transform((v) => v === '1' || v === 'true')

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    SQUASH_URL: z.url().optional(),
    SQUASH_SECRET: z.string().optional(),
    SQUASH_DATA_DIR: z.string().min(1).default('./data'),
    SQUASH_SIGNUPS: z.enum(['invite', 'open']).default('invite'),
    SQUASH_WORKER: z.enum(['on', 'off']).default('on'),
    /** Reviews running at once. Reviews in parts take at most all but one of them (jobs/worker.ts, long lane). */
    SQUASH_REVIEW_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(2),
    /**
     * Large pull requests (ones reviewed in more than one part): `request` (default) reviews them
     * only on an explicit `@squash review` / "Review now"; automatic triggers are held back with a
     * note. `auto` reviews them on automatic triggers too, up to SQUASH_REVIEW_MAX_LINES
     * (review/large.ts).
     */
    SQUASH_REVIEW_LARGE_PRS: z.enum(['request', 'auto']).default('request'),
    /**
     * Cost ceiling: the most changed lines (in files squash reviews, after lockfiles/generated/
     * vendored files are left out) an automatic review takes on, and a maintainer's explicit
     * `@squash review` / "Review now". Above it the review is skipped with a note (review/ceiling.ts).
     * With SQUASH_REVIEW_LARGE_PRS=request, automatic reviews are single-part anyway, so only the
     * explicit ceiling matters in practice.
     */
    SQUASH_REVIEW_MAX_LINES: z.coerce.number().int().min(100).max(10_000_000).default(40_000),
    SQUASH_REVIEW_MAX_LINES_MANUAL: z.coerce.number().int().min(100).max(10_000_000).default(100_000),
    /** Parts of one large review that run at the same time (review/parts.ts). Codex runs one at a time. */
    SQUASH_REVIEW_PART_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(3),
    /** Delay between a PR closing and rule learning (lets late reactions/thread webhooks land first). */
    SQUASH_LEARN_DELAY_SECONDS: z.coerce.number().int().min(0).max(86_400).default(60),
    SQUASH_DEV_AUTH: boolFlag,
    /** Allow `openai_compatible` base URLs on loopback/private networks (local Ollama, vLLM). */
    SQUASH_ALLOW_PRIVATE_PROVIDER_URLS: boolFlag,
    /** Override the `claude` / `codex` CLI used by subscription providers (name on PATH or absolute path). */
    SQUASH_CLAUDE_BIN: z.string().min(1).default('claude'),
    SQUASH_CODEX_BIN: z.string().min(1).default('codex'),
    /**
     * GitHub logins (comma or space separated) that are always instance admins, whoever else is
     * recorded: the operator's recovery path (server/instance/admins.ts).
     */
    SQUASH_ADMINS: z.string().optional(),
    GITHUB_APP_ID: z.coerce.number().int().positive().optional(),
    GITHUB_APP_SLUG: z.string().min(1).optional(),
    GITHUB_APP_CLIENT_ID: z.string().min(1).optional(),
    GITHUB_APP_CLIENT_SECRET: z.string().min(1).optional(),
    GITHUB_APP_PRIVATE_KEY: z.string().min(1).optional(),
    GITHUB_APP_WEBHOOK_SECRET: z.string().min(1).optional(),
    GITHUB_URL: z.url().default('https://github.com'),
  })
  .transform((e) => ({
    ...e,
    SQUASH_URL: (e.SQUASH_URL ?? `http://localhost:${e.PORT}`).replace(/\/+$/, ''),
    SQUASH_DATA_DIR: path.resolve(e.SQUASH_DATA_DIR),
    GITHUB_URL: e.GITHUB_URL.replace(/\/+$/, ''),
  }))

export type Env = Omit<z.output<typeof schema>, 'SQUASH_SECRET'> & {
  SQUASH_SECRET: string
  /** True when SQUASH_DEV_AUTH=1 and this is not a production process or build. */
  devAuthEnabled: boolean
  isProduction: boolean
}

const MIN_SECRET_LENGTH = 32
export const DEV_SECRET_FILE = '.dev-secret'

/** Pure: parse + validate an environment record. Throws a readable error. */
export function parseEnv(source: Record<string, string | undefined>): Env {
  // Empty strings mean "unset" (docker-compose `FOO=` lines).
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== ''))
  const result = schema.safeParse(cleaned)
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n')
    throw new Error(`Invalid squash configuration:\n${issues}`)
  }
  const e = result.data
  const isProduction = e.NODE_ENV === 'production' || isProductionBuild()

  let secret = e.SQUASH_SECRET
  if (!secret) {
    if (isProduction) throw new Error('SQUASH_SECRET is required in production (at least 32 characters).')
    secret = e.NODE_ENV === 'test' ? randomBytes(32).toString('base64url') : loadOrCreateDevSecret(e.SQUASH_DATA_DIR)
  }
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`SQUASH_SECRET must be at least ${MIN_SECRET_LENGTH} characters.`)
  }

  return {
    ...e,
    SQUASH_SECRET: secret,
    isProduction,
    devAuthEnabled: e.SQUASH_DEV_AUTH && !isProduction,
  }
}

/**
 * `import.meta.env.PROD` is statically replaced with `true` in `vite build` output, so a production
 * bundle can never be treated as development, whatever NODE_ENV says at runtime.
 */
function isProductionBuild(): boolean {
  try {
    return import.meta.env?.PROD === true
  } catch {
    return false
  }
}

/** Dev only: keep a generated secret under the data dir so restarts can still decrypt data. */
function loadOrCreateDevSecret(dataDir: string): string {
  const file = path.join(dataDir, DEV_SECRET_FILE)
  if (existsSync(file)) {
    const existing = readFileSync(file, 'utf8').trim()
    if (existing.length >= MIN_SECRET_LENGTH) return existing
  }
  mkdirSync(dataDir, { recursive: true })
  const secret = randomBytes(32).toString('base64url')
  writeFileSync(file, `${secret}\n`, { mode: 0o600 })
  try {
    chmodSync(file, 0o600)
  } catch {
    // best effort (e.g. Windows)
  }
  console.warn(`[squash] SQUASH_SECRET is not set; generated a development secret in ${file}`)
  return secret
}

const ENV_KEY = Symbol.for('squash.env')
type EnvGlobal = { [ENV_KEY]?: Env }

/** The validated environment, parsed once per process. */
export function getEnv(): Env {
  const g = globalThis as EnvGlobal
  if (!g[ENV_KEY]) g[ENV_KEY] = parseEnv(process.env)
  return g[ENV_KEY]
}

/** Tests: forget the cached env so the next getEnv() re-reads process.env. */
export function resetEnv(): void {
  delete (globalThis as EnvGlobal)[ENV_KEY]
}
