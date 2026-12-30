import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { InferenceError, truncate } from '../errors'

// Shared helpers for the subscription CLI engines (architecture §8).

export interface CliToolCall {
  /** As the CLI reports it: `mcp__squash__read_file` (Claude Code) or `squash.read_file` (Codex). */
  name: string
  input: unknown
  /** Codex reports per-call status/errors; Claude Code's stream only has the request. */
  status?: string
  error?: string
}

/** What a CLI run reported about tools (for fail-closed checks and scripts/try-engine.ts). */
export interface CliRunInfo {
  toolCalls: CliToolCall[]
  /** Status of squash's MCP server as the CLI reported it (null when the CLI did not say). */
  mcpServerStatus: string | null
  /** Tool names offered to the model (Claude Code's init message); null when unknown. */
  availableTools: string[] | null
  /** Tools the CLI refused to run. */
  permissionDenials: string[]
}

/**
 * The ENTIRE environment a CLI child gets. Nothing from squash's own environment is inherited
 * except locale and an absolute-only PATH (so the CLIs and their interpreters can be found, but a
 * relative PATH entry can never resolve to a binary inside the attacker-controlled checkout).
 * Secrets such as SQUASH_SECRET, GITHUB_APP_*, ANTHROPIC_API_KEY or OPENAI_API_KEY never pass. Pure.
 */
export function baseChildEnv(home: string, parentEnv: Record<string, string | undefined>): Record<string, string> {
  const pathEntries = (parentEnv.PATH ?? '').split(path.delimiter).filter((p) => p && path.isAbsolute(p))
  const env: Record<string, string> = {
    PATH: pathEntries.length ? pathEntries.join(path.delimiter) : '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    USERPROFILE: home,
    TMPDIR: path.join(home, 'tmp'),
    TMP: path.join(home, 'tmp'),
    TEMP: path.join(home, 'tmp'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    NO_COLOR: '1',
    TERM: 'dumb',
    CI: '1',
  }
  for (const key of ['LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'PATHEXT']) {
    const value = parentEnv[key]
    if (value) env[key] = value
  }
  return env
}

/** A private (0700) temporary HOME for one CLI run. Remove it with `cleanup()`. */
export async function makeTempHome(prefix: string): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), `squash-${prefix}-`))
  await mkdir(path.join(dir, 'tmp'), { recursive: true, mode: 0o700 })
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }).catch(() => undefined) }
}

/** Remove known secrets from text we might surface (stderr, CLI error results). */
export function redact(text: string, secrets: Array<string | null | undefined>): string {
  let out = text
  for (const s of secrets) {
    if (s && s.length >= 8) out = out.split(s).join('[redacted]')
  }
  // Belt and braces: anything that looks like a bearer/OAuth/API token.
  return out.replace(/\b(sk-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g, '[redacted]')
}

/** Classify a CLI's free-text failure. Pure; used when the CLI gives no structured status. */
export function classifyCliText(text: string, status?: number | null): InferenceError {
  const message = truncate(text.trim() || 'the CLI failed without an error message', 500)
  const t = text.toLowerCase()
  if (
    status === 401 ||
    /\b401\b|unauthori[sz]ed|authenticat|not logged in|log ?in again|invalid_grant|refresh token|oauth|token (is )?(invalid|expired|revoked)/.test(
      t,
    )
  ) {
    return new InferenceError('auth', message, { status: status ?? undefined })
  }
  if (status === 429 || /\b429\b|rate.?limit|usage limit|limit reached|quota|too many requests|hit your/.test(t)) {
    return new InferenceError('rate_limited', message, { status: status ?? undefined })
  }
  if (
    status === 404 ||
    /model.{0,40}(not (found|supported|available|exist)|does not exist|invalid|unknown|unsupported)|(unknown|invalid|unsupported) model/.test(
      t,
    )
  ) {
    return new InferenceError('model_not_found', message, { status: status ?? undefined })
  }
  if (status === 403 || /\b403\b|forbidden|permission/.test(t)) {
    return new InferenceError('auth', message, { status: status ?? undefined })
  }
  if (/declin|refus|content (policy|filter)|safety/.test(t)) return new InferenceError('refused', message)
  if (/context (window|length)|too long|prompt is too long/.test(t)) return new InferenceError('bad_request', message)
  return new InferenceError('unavailable', message, { status: status ?? undefined })
}

/**
 * A timeout that also says how far the CLI had got when it was stopped, so a slow model, a model
 * that never answered and a connection that kept dropping can be told apart in the log. `progress`
 * must be built from event types and the CLI's own error text only, never from model output or
 * tool results (those carry repository contents).
 */
export function timeoutWithProgress(reason: InferenceError, progress: string): InferenceError {
  if (reason.kind !== 'timeout' || !progress) return reason
  return new InferenceError('timeout', `${reason.message} (${truncate(progress, 240)})`)
}

/** What a CLI engine's `run` rethrows: a timeout keeps the progress attached to it. */
export function stopOr(stopReason: InferenceError | null, error: unknown): unknown {
  if (error instanceof InferenceError && error.kind === 'timeout' && stopReason?.kind === 'timeout') return error
  return stopReason ?? error
}

export function notInstalled(binary: string, kind: 'claude_code' | 'codex'): InferenceError {
  const how =
    kind === 'claude_code'
      ? 'Install Claude Code on the squash server (https://code.claude.com/docs/en/setup, e.g. `curl -fsSL https://claude.ai/install.sh | bash`) and make sure `claude` is on the PATH of the squash process, or set SQUASH_CLAUDE_BIN to its absolute path.'
      : 'Install the Codex CLI on the squash server (`npm install -g @openai/codex`) and make sure `codex` is on the PATH of the squash process, or set SQUASH_CODEX_BIN to its absolute path.'
  return new InferenceError('not_configured', `The \`${binary}\` CLI is not installed on the squash server. ${how}`)
}
