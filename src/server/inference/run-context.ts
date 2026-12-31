import { InferenceError } from './errors'

export const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000

/**
 * One signal for a whole run that fires on the caller's `signal` OR the `timeoutMs` deadline, and
 * remembers which one it was so engines can throw `aborted` vs `timeout`.
 *
 * The timeout counts from `start()`, which the constructor calls unless `{ start: false }` is
 * passed: an engine that queues runs (Codex, one at a time per provider) starts the clock when the
 * run may go, so waiting for another run never uses up a call's time. The caller's signal stops it
 * at any point, queued or not.
 */
export class RunContext {
  readonly signal: AbortSignal
  private readonly controller = new AbortController()
  private readonly timeout: number
  private started: number | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly onParentAbort?: () => void

  constructor(
    private readonly parent: AbortSignal | undefined,
    timeoutMs: number | undefined,
    options: { start?: boolean } = {},
  ) {
    this.timeout = Math.max(1, timeoutMs ?? DEFAULT_TIMEOUT_MS)
    this.signal = this.controller.signal
    if (parent?.aborted) {
      this.controller.abort(new InferenceError('aborted', 'aborted by caller'))
    } else if (parent) {
      this.onParentAbort = () => this.controller.abort(new InferenceError('aborted', 'aborted by caller'))
      parent.addEventListener('abort', this.onParentAbort, { once: true })
    }
    if (options.start !== false) this.start()
  }

  /** Start the clock: the timeout counts from here. Calling it again changes nothing. */
  start(): void {
    if (this.started !== null) return
    this.started = Date.now()
    if (this.signal.aborted) return
    const timeout = this.timeout
    this.timer = setTimeout(() => {
      this.controller.abort(new InferenceError('timeout', `timed out after ${Math.round(timeout / 1000)} s`))
    }, timeout)
  }

  /** When the clock started (now, if it has not). */
  get startedAt(): number {
    return this.started ?? Date.now()
  }

  get deadline(): number {
    return this.startedAt + this.timeout
  }

  get remainingMs(): number {
    return Math.max(1, this.deadline - Date.now())
  }

  /** Time since the clock started; 0 before. */
  get elapsedMs(): number {
    return this.started === null ? 0 : Date.now() - this.started
  }

  /** The timeout/abort error if the run was stopped, else null. */
  get stopReason(): InferenceError | null {
    return this.signal.aborted && this.signal.reason instanceof InferenceError ? this.signal.reason : null
  }

  throwIfStopped(): void {
    const reason = this.stopReason
    if (reason) throw reason
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer)
    if (this.onParentAbort) this.parent?.removeEventListener('abort', this.onParentAbort)
  }
}
