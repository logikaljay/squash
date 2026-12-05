import { InferenceError } from './errors'

export const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000

/**
 * One signal for a whole run that fires on the caller's `signal` OR the `timeoutMs` deadline, and
 * remembers which one it was so engines can throw `aborted` vs `timeout`.
 */
export class RunContext {
  readonly signal: AbortSignal
  readonly startedAt = Date.now()
  readonly deadline: number
  private readonly controller = new AbortController()
  private readonly timer: ReturnType<typeof setTimeout>
  private readonly onParentAbort?: () => void

  constructor(
    private readonly parent: AbortSignal | undefined,
    timeoutMs: number | undefined,
  ) {
    const timeout = Math.max(1, timeoutMs ?? DEFAULT_TIMEOUT_MS)
    this.deadline = this.startedAt + timeout
    this.signal = this.controller.signal
    this.timer = setTimeout(() => {
      this.controller.abort(new InferenceError('timeout', `timed out after ${Math.round(timeout / 1000)} s`))
    }, timeout)
    if (parent?.aborted) {
      this.controller.abort(new InferenceError('aborted', 'aborted by caller'))
    } else if (parent) {
      this.onParentAbort = () => this.controller.abort(new InferenceError('aborted', 'aborted by caller'))
      parent.addEventListener('abort', this.onParentAbort, { once: true })
    }
  }

  get remainingMs(): number {
    return Math.max(1, this.deadline - Date.now())
  }

  get elapsedMs(): number {
    return Date.now() - this.startedAt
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
    clearTimeout(this.timer)
    if (this.onParentAbort) this.parent?.removeEventListener('abort', this.onParentAbort)
  }
}
