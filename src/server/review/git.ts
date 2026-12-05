import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { getEnv } from '../env'

// Hardened git runner (architecture §9.2). Everything git touches here comes from a pull request and
// is attacker-controlled, so every invocation:
//   - ignores system/global config (no user filters, credential helpers, aliases, includeIf, …)
//   - disables hooks, fsmonitor, LFS smudge, submodule recursion, symlinks, ext:: transports
//   - never prompts (terminal, askpass, credential manager)
//   - receives the GitHub token only through the environment (GIT_CONFIG_* → http.extraheader),
//     so it never lands in argv (visible in `ps`), in .git/config, or anywhere else on disk.

export class GitError extends Error {
  constructor(
    message: string,
    readonly args: string[],
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(message)
    this.name = 'GitError'
  }
}

/** Config forced on every git command. Non-secret, so passing it with `-c` is fine. */
const SAFE_CONFIG: Array<[string, string]> = [
  ['core.hooksPath', '/dev/null'],
  ['core.fsmonitor', 'false'],
  ['core.symlinks', 'false'], // a symlink in the PR is checked out as a plain file holding its target
  ['core.protectHFS', 'true'],
  ['core.protectNTFS', 'true'],
  ['core.autocrlf', 'false'],
  ['core.quotePath', 'false'],
  ['core.askPass', ''],
  ['credential.helper', ''],
  ['filter.lfs.smudge', ''],
  ['filter.lfs.process', ''],
  ['filter.lfs.required', 'false'],
  ['submodule.recurse', 'false'],
  ['fetch.recurseSubmodules', 'false'],
  ['protocol.ext.allow', 'never'],
  ['protocol.ssh.allow', 'never'],
  ['gc.auto', '0'],
  ['maintenance.auto', 'false'],
  ['advice.detachedHead', 'false'],
  ['init.defaultBranch', 'main'],
  ['diff.renames', 'true'],
  ['diff.noprefix', 'false'],
  ['diff.mnemonicPrefix', 'false'],
  ['color.ui', 'false'],
]

export interface GitOptions {
  cwd: string
  /** Installation token for HTTPS remotes. Injected via env only. */
  token?: string | null
  signal?: AbortSignal
  /** Default 5 minutes. */
  timeoutMs?: number
  /** Accept these non-zero exit codes without throwing (e.g. 1 for `merge-base --is-ancestor`). */
  okCodes?: number[]
  stdin?: string
  /** Kill git and throw `GitOutputTooLargeError` once stdout exceeds this many bytes. */
  maxStdoutBytes?: number
}

/** stdout went over `maxStdoutBytes`: the process was killed, nothing was buffered past the cap. */
export class GitOutputTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`git output exceeded ${limit} bytes`)
    this.name = 'GitOutputTooLargeError'
  }
}

async function readCapped(stream: ReadableStream<Uint8Array>, limit: number | undefined, onOverflow: () => void) {
  if (limit === undefined) return new Response(stream).text()
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.byteLength
    if (size > limit) {
      onOverflow()
      throw new GitOutputTooLargeError(limit)
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export interface GitResult {
  stdout: string
  stderr: string
  exitCode: number
}

function emptyHome(): string {
  const dir = path.join(getEnv().SQUASH_DATA_DIR, 'git-home')
  mkdirSync(dir, { recursive: true })
  return dir
}

/** The environment git runs with. Inherits only PATH and locale-ish basics, never squash's secrets. */
export function gitEnv(token?: string | null): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: emptyHome(),
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: 'true',
    SSH_ASKPASS: 'true',
    GCM_INTERACTIVE: 'never',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_ALLOW_PROTOCOL: 'https:http:file',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
  }
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR
  if (token) {
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64')
    env.GIT_CONFIG_COUNT = '1'
    env.GIT_CONFIG_KEY_0 = 'http.extraheader'
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`
  }
  return env
}

function redact(text: string, token?: string | null): string {
  let out = text
  if (token) {
    out = out.split(token).join('***')
    out = out.split(Buffer.from(`x-access-token:${token}`).toString('base64')).join('***')
  }
  return out
}

export async function git(args: string[], options: GitOptions): Promise<GitResult> {
  const fullArgs = ['git', ...SAFE_CONFIG.flatMap(([k, v]) => ['-c', `${k}=${v}`]), ...args]
  const timeoutMs = options.timeoutMs ?? 5 * 60_000
  const proc = Bun.spawn(fullArgs, {
    cwd: options.cwd,
    env: gitEnv(options.token),
    stdin: options.stdin !== undefined ? new TextEncoder().encode(options.stdin) : 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const kill = () => {
    try {
      proc.kill('SIGKILL')
    } catch {
      // already exited
    }
  }
  const timer = setTimeout(kill, timeoutMs)
  options.signal?.addEventListener('abort', kill, { once: true })
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readCapped(proc.stdout, options.maxStdoutBytes, kill),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    if (options.signal?.aborted) throw options.signal.reason ?? new Error('aborted')
    if (exitCode !== 0 && !(options.okCodes ?? []).includes(exitCode)) {
      const cleanErr = redact(stderr.trim(), options.token)
      throw new GitError(`git ${args[0]} failed (${exitCode}): ${cleanErr.slice(0, 500)}`, args, exitCode, cleanErr)
    }
    return { stdout, stderr: redact(stderr, options.token), exitCode }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', kill)
  }
}

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/

export function isSha(value: string | null | undefined): value is string {
  return typeof value === 'string' && SHA_RE.test(value)
}

/** Branch names come from GitHub, but are still validated before they reach a refspec. */
export function isSafeRefName(name: string): boolean {
  if (!name || name.length > 255) return false
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.lock')) return false
  if (name.includes('..') || name.includes('//') || name.includes('@{')) return false
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
  return !/[\x00-\x20\x7f~^:?*[\\]/.test(name)
}
