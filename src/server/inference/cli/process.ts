import { spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import path from 'node:path'
import { InferenceError } from '../errors'

// Child-process plumbing for the subscription CLIs. The child runs in its own process group so
// abort/timeout kills the whole tree (the CLIs spawn helpers), not just the top process.

export interface ProcessResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  /** Set when we killed the process. */
  killedBy: 'abort' | null
  stdoutTruncated: boolean
}

export interface RunProcessOptions {
  command: string
  args: string[]
  env: Record<string, string>
  cwd: string
  stdin?: string
  /** Aborting kills the process group (SIGTERM, then SIGKILL after `killGraceMs`). */
  signal?: AbortSignal
  maxOutputBytes?: number
  killGraceMs?: number
}

const DEFAULT_MAX_OUTPUT = 32 * 1024 * 1024

export function runProcess(options: RunProcessOptions): Promise<ProcessResult> {
  const maxOutput = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      resolve({ code: null, signal: null, stdout: '', stderr: '', killedBy: 'abort', stdoutTruncated: false })
      return
    }
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let stdoutBytes = 0
    let stdoutTruncated = false
    let killedBy: ProcessResult['killedBy'] = null
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    let settled = false

    const killGroup = (sig: NodeJS.Signals) => {
      if (!child.pid) return
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, sig)
        else child.kill(sig)
      } catch {
        // already gone
      }
    }
    const onAbort = () => {
      killedBy = 'abort'
      killGroup('SIGTERM')
      graceTimer = setTimeout(() => killGroup('SIGKILL'), options.killGraceMs ?? 3000)
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= maxOutput) {
        stdoutTruncated = true
        return
      }
      stdoutBytes += chunk.length
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 256 * 1024) stderr += chunk.toString('utf8')
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      options.signal?.removeEventListener('abort', onAbort)
      if (error.code === 'ENOENT') {
        reject(
          new InferenceError('not_configured', `\`${path.basename(options.command)}\` was not found on this server.`),
        )
      } else {
        reject(new InferenceError('unavailable', `could not start ${path.basename(options.command)}: ${error.message}`))
      }
    })
    child.on('close', (code, sig) => {
      if (settled) return
      settled = true
      options.signal?.removeEventListener('abort', onAbort)
      if (graceTimer) clearTimeout(graceTimer)
      // Reap anything the CLI left running in its group.
      killGroup('SIGKILL')
      resolve({ code, signal: sig, stdout, stderr, killedBy, stdoutTruncated })
    })
    child.stdin.on('error', () => {
      // EPIPE when the child exits before reading stdin; the exit status tells the story.
    })
    child.stdin.end(options.stdin ?? '')
  })
}

/**
 * Find an executable: an absolute path is used as is, otherwise PATH is searched. Returns null when
 * missing. `pathEnv` defaults to this process's PATH.
 */
export function findExecutable(name: string, pathEnv = process.env.PATH ?? ''): string | null {
  const candidates = path.isAbsolute(name)
    ? [name]
    : pathEnv
        .split(path.delimiter)
        .filter(Boolean)
        .map((d) => path.join(d, name))
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) continue
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // keep looking
    }
  }
  return null
}

interface LockWaiter {
  start: () => void
}

interface LockState {
  busy: boolean
  /** Waiting runs, oldest first: `[0]` everything else, `[1]` background runs. */
  queues: [LockWaiter[], LockWaiter[]]
}

/**
 * Serialise async work per key (e.g. one Codex run per provider, so token refreshes never race).
 * Waiting runs go in order, except that `background` runs (the parts of a review in parts) let
 * every other waiting run go first, so a call someone is waiting on waits at most for the run in
 * progress. A run whose `signal` aborts while it waits leaves the queue and rejects with the
 * signal's reason.
 */
export class KeyedLock {
  private readonly keys = new Map<string, LockState>()

  async run<T>(
    key: string,
    fn: () => Promise<T>,
    options: { background?: boolean; signal?: AbortSignal } = {},
  ): Promise<T> {
    await this.acquire(key, options)
    try {
      return await fn()
    } finally {
      this.release(key)
    }
  }

  private acquire(key: string, { background, signal }: { background?: boolean; signal?: AbortSignal }): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason)
    let state = this.keys.get(key)
    if (!state) {
      state = { busy: false, queues: [[], []] }
      this.keys.set(key, state)
    }
    if (!state.busy) {
      state.busy = true
      return Promise.resolve()
    }
    const queue = state.queues[background ? 1 : 0]
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const i = queue.indexOf(waiter)
        if (i >= 0) queue.splice(i, 1)
        reject(signal?.reason)
      }
      const waiter: LockWaiter = {
        start: () => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        },
      }
      queue.push(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private release(key: string): void {
    const state = this.keys.get(key)
    if (!state) return
    const next = state.queues[0].shift() ?? state.queues[1].shift()
    // The lock passes straight to the next run (still busy), or the key is forgotten.
    if (next) next.start()
    else this.keys.delete(key)
  }
}
