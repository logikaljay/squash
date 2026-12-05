import { mkdirSync } from 'node:fs'
import { issueFirstUserToken, setFirstUserToken } from './auth/first-user'
import { deleteExpiredSessions } from './auth/session'
import { hasAnyUser } from './auth/signin'
import { hashToken, randomToken, safeEqual } from './crypto'
import { closeDb, dbPath, getDb } from './db/client'
import { runMigrations } from './db/migrate'
import { getEnv } from './env'
import { getGitHubAppConfig, getGitHubAppConfigSource } from './github/config'
import { adoptEnvApp } from './github/connection'
import { recoverStuckJobs } from './jobs/queue'
import { registerAllHandlers } from './jobs/registry'
import { startWorker, stopWorker, workerStatus } from './jobs/worker'
import { removeLeftoverWorkspaces } from './review/jobs'

// Idempotent process boot (architecture §3/§7). src/server.ts calls boot() at module load, which
// happens at process start in production (serve.ts imports the server bundle) and at dev server
// start (the `squash:boot` plugin in vite.config.ts loads src/server.ts eagerly).
//
// Two things happen here, with different lifetimes:
//   - the process boot (migrations, recovery, setup token, signals): once per process, remembered
//     on globalThis;
//   - binding the job worker to code: once per copy of this module. In production there is one
//     copy. The Vite dev server makes a new one whenever it reloads the server's modules (an edit)
//     or restarts itself in the same process (vite.config.ts or .env changed, or `r` pressed), and
//     a restart also closes the old copy's module runner. A worker left on the old copy would run
//     stale code, then fail every job with "Vite module runner has been closed".

interface BootState {
  promise: Promise<void> | null
  setupTokenHash: string | null
  signalsInstalled: boolean
}

const KEY = Symbol.for('squash.boot')
type BootGlobal = { [KEY]?: BootState }

function state(): BootState {
  const g = globalThis as BootGlobal
  g[KEY] ??= { promise: null, setupTokenHash: null, signalsInstalled: false }
  return g[KEY]
}

/** Whether this copy of the module has bound the worker. Per copy on purpose: not on globalThis. */
let workerBound = false

export function boot(): Promise<void> {
  const s = state()
  s.promise ??= doBoot().catch((error) => {
    s.promise = null // allow a retry (dev) after fixing the cause
    throw error
  })
  return workerBound ? s.promise : s.promise.then(bindWorker)
}

/**
 * Point the job worker at this copy of the code: its handlers, and its loop. The first call in a
 * process starts the worker; a later copy's call takes it over (jobs/worker.ts).
 */
function bindWorker(): void {
  if (workerBound) return
  workerBound = true
  const taking = workerStatus().running
  registerAllHandlers()
  if (getEnv().SQUASH_WORKER === 'on') startWorker()
  if (taking) console.log('[squash] server code reloaded: the job worker now runs the new code')
}

async function doBoot(): Promise<void> {
  const env = getEnv()
  mkdirSync(env.SQUASH_DATA_DIR, { recursive: true })

  runMigrations(getDb())
  const purged = deleteExpiredSessions()
  const recovered = recoverStuckJobs()
  removeLeftoverWorkspaces()

  console.log(
    `[squash] booted: db=${dbPath()} worker=${env.SQUASH_WORKER} url=${env.SQUASH_URL}` +
      (recovered.requeued || recovered.failed
        ? ` recovered-jobs=${recovered.requeued} failed-jobs=${recovered.failed}`
        : '') +
      (purged ? ` expired-sessions=${purged}` : ''),
  )
  if (env.SQUASH_DEV_AUTH && !env.devAuthEnabled) {
    console.warn('[squash] SQUASH_DEV_AUTH is set but ignored in production.')
  } else if (env.devAuthEnabled) {
    console.warn(`[squash] DEV LOGIN ENABLED: ${env.SQUASH_URL}/api/auth/dev-login?login=<github login>`)
  }

  // Who may set the instance up, and who may become its first user (auth/first-user.ts): only
  // whoever can read this log. Unconfigured: the setup token also admits the first user.
  const needsFirstUser = env.SQUASH_SIGNUPS === 'invite' && !hasAnyUser()
  const config = await getGitHubAppConfig()
  // GITHUB_APP_* naming a different App than the data belongs to is an App switch (connection.ts).
  if (config && (await getGitHubAppConfigSource()) === 'env') await adoptEnvApp(config)
  if (!config) {
    const token = issueSetupToken()
    if (needsFirstUser) setFirstUserToken(token)
  } else if (needsFirstUser) {
    issueFirstUserToken()
  }

  installSignalHandlers()
}

// ── first-run setup token (architecture §6) ─────────────────────────────────────────────────────

/** Generate a one-time setup token, log it, keep only its hash in memory. */
export function issueSetupToken(): string {
  const token = randomToken(24)
  state().setupTokenHash = hashToken(token)
  const url = `${getEnv().SQUASH_URL}/setup?token=${token}`
  console.log(
    `\n[squash] The GitHub App is not configured yet. Open this link to set it up:\n\n    ${url}\n\n` +
      '[squash] The link works until the App is configured (a new one is printed at every start). Whoever\n' +
      '[squash] completes setup with it also becomes the first user when they sign in from the same browser.\n',
  )
  return token
}

export function verifySetupToken(token: string | null | undefined): boolean {
  const hash = state().setupTokenHash
  if (!token || !hash) return false
  return safeEqual(hashToken(token), hash)
}

/** Call once the App is configured so the token can no longer be used. */
export function clearSetupToken(): void {
  state().setupTokenHash = null
}

// ── shutdown ────────────────────────────────────────────────────────────────────────────────────

function installSignalHandlers() {
  const s = state()
  if (s.signalsInstalled) return
  s.signalsInstalled = true
  let shuttingDown = false
  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`[squash] ${signal} received, stopping worker…`)
    try {
      await stopWorker()
    } finally {
      try {
        closeDb()
      } catch {
        // already closed
      }
      process.exit(0)
    }
  }
  process.once('SIGTERM', () => void shutdown('SIGTERM'))
  process.once('SIGINT', () => void shutdown('SIGINT'))
}
