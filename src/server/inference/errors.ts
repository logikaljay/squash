// Typed inference failures (architecture §8). Every engine throws `InferenceError` for anything the
// caller might want to branch on, so the review pipeline can decide whether to retry without
// string-matching vendor messages.

export type InferenceErrorKind =
  /** Bad / revoked / expired credentials, or the account may not use this API. */
  | 'auth'
  /** 429 or a subscription usage limit. `retryAfterMs` when the provider said. */
  | 'rate_limited'
  /** The model id does not exist or this account has no access to it. */
  | 'model_not_found'
  /** The model (or its safety layer) declined the request. */
  | 'refused'
  /** `timeoutMs` elapsed. */
  | 'timeout'
  /** The caller's `signal` aborted the run. */
  | 'aborted'
  /** The model never produced output that validates against the schema (after one repair). */
  | 'invalid_output'
  /** Host unreachable, 5xx, overloaded, connection reset. */
  | 'unavailable'
  /** The request itself is wrong (400): context too long, bad parameter for this model, … */
  | 'bad_request'
  /** Provider is unusable as configured: CLI binary missing, malformed credentials, blocked URL. */
  | 'not_configured'

const RETRYABLE: Record<InferenceErrorKind, boolean> = {
  auth: false,
  rate_limited: true,
  model_not_found: false,
  refused: false,
  timeout: true,
  aborted: false,
  invalid_output: true,
  unavailable: true,
  bad_request: false,
  not_configured: false,
}

export interface InferenceErrorOptions {
  status?: number
  retryAfterMs?: number
  cause?: unknown
}

export class InferenceError extends Error {
  readonly kind: InferenceErrorKind
  readonly status?: number
  readonly retryAfterMs?: number

  constructor(kind: InferenceErrorKind, message: string, options: InferenceErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'InferenceError'
    this.kind = kind
    this.status = options.status
    this.retryAfterMs = options.retryAfterMs
  }

  /** Whether running the same request again later could reasonably succeed. */
  get retryable(): boolean {
    return RETRYABLE[this.kind]
  }
}

export function isInferenceError(error: unknown, kind?: InferenceErrorKind): error is InferenceError {
  return error instanceof InferenceError && (kind === undefined || error.kind === kind)
}

/** Parse `retry-after` (seconds or HTTP date) / `retry-after-ms` headers into milliseconds. */
export function retryAfterFromHeaders(headers: Headers | undefined | null): number | undefined {
  if (!headers) return undefined
  const ms = headers.get('retry-after-ms')
  if (ms && Number.isFinite(Number(ms))) return Math.max(0, Number(ms))
  const value = headers.get('retry-after')
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined
}

/**
 * Classify an HTTP status from an OpenAI-shaped or Anthropic-shaped API error. Shared by both SDK
 * engines; `message` is the provider's message (never contains our credentials).
 */
export function classifyHttpStatus(
  status: number | undefined,
  message: string,
  headers?: Headers | null,
  cause?: unknown,
): InferenceError {
  const text = message || `HTTP ${status ?? 'error'}`
  const retryAfterMs = retryAfterFromHeaders(headers)
  if (status === 401) return new InferenceError('auth', text, { status, cause })
  if (status === 403) {
    // 403 is "this key may not do that": usually a model the account has no access to.
    if (/model/i.test(text)) return new InferenceError('model_not_found', text, { status, cause })
    return new InferenceError('auth', text, { status, cause })
  }
  if (status === 402) return new InferenceError('rate_limited', text, { status, cause, retryAfterMs })
  if (status === 404) {
    if (/tool|function/i.test(text) && !/model .*not (found|exist)/i.test(text)) {
      return new InferenceError('bad_request', text, { status, cause })
    }
    return new InferenceError('model_not_found', text, { status, cause })
  }
  if (status === 408) return new InferenceError('timeout', text, { status, cause })
  if (status === 429) return new InferenceError('rate_limited', text, { status, cause, retryAfterMs })
  if (status === 400 || status === 413 || status === 422) {
    if (/model.*(not found|does not exist|invalid model|unknown model)|(no such|unknown|invalid) model/i.test(text)) {
      return new InferenceError('model_not_found', text, { status, cause })
    }
    return new InferenceError('bad_request', text, { status, cause })
  }
  if (status !== undefined && status >= 500)
    return new InferenceError('unavailable', text, { status, cause, retryAfterMs })
  return new InferenceError('unavailable', text, { status, cause })
}

/**
 * A short sentence a human can act on, for "Test connection" and the provider list. Never includes
 * credentials (provider messages don't echo keys; we never put them in our own).
 */
export function humanMessage(error: unknown): string {
  if (!(error instanceof InferenceError)) {
    return error instanceof Error ? error.message : 'Unknown error.'
  }
  const detail = error.message ? ` (${truncate(error.message, 200)})` : ''
  switch (error.kind) {
    case 'auth':
      return `The provider rejected the credentials: check the key or token${detail}.`
    case 'rate_limited':
      return `The provider is rate limiting this account or its usage limit is reached${detail}.`
    case 'model_not_found':
      return `The model does not exist or this account has no access to it${detail}.`
    case 'refused':
      return `The model declined the request${detail}.`
    case 'timeout':
      return `The provider did not answer in time${detail}.`
    case 'aborted':
      return 'The request was cancelled.'
    case 'invalid_output':
      return `The model did not return a valid answer${detail}.`
    case 'unavailable':
      return `Could not reach the provider${detail}.`
    case 'bad_request':
      return `The provider rejected the request${detail}.`
    case 'not_configured':
      return error.message
  }
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}
