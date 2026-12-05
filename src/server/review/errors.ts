import { GitError } from './git'

// Classifying review failures: retry (via the job queue's backoff) only what retrying can fix.
// Inference throws `InferenceError` (`kind`, `retryable`; architecture §8) — its kind and its own
// `retryable` verdict win. Anything else is read defensively (`code`/`type`, HTTP `status`, error
// names, message patterns), since git, GitHub and other modules throw their own errors.

export type FailureCode =
  | 'auth'
  | 'rate_limit'
  | 'timeout'
  | 'unavailable'
  | 'refusal'
  | 'invalid_output'
  | 'config'
  | 'git'
  | 'github'
  | 'unknown'

export interface FailureClass {
  code: FailureCode
  retry: boolean
  /** Short, user-presentable, secret-free. Stored on `reviews.error` and shown in the check run. */
  message: string
}

const RETRY: Record<FailureCode, boolean> = {
  auth: false,
  rate_limit: true,
  timeout: true,
  unavailable: true,
  refusal: false,
  invalid_output: true,
  config: false,
  git: true,
  github: true,
  unknown: true,
}

const LABEL: Record<FailureCode, string> = {
  auth: 'The model provider rejected the credentials',
  rate_limit: 'The model provider is rate limiting requests',
  timeout: 'The model took too long to answer',
  unavailable: 'The model provider is unavailable',
  refusal: 'The model declined to review this change',
  invalid_output: 'The model returned an answer squash could not use',
  config: 'squash is not configured correctly for this review',
  git: 'squash could not check out the pull request',
  github: 'GitHub returned an error',
  unknown: 'Something went wrong',
}

const KIND_ALIASES: Record<string, FailureCode> = {
  auth: 'auth',
  authentication: 'auth',
  unauthorized: 'auth',
  permission: 'auth',
  forbidden: 'auth',
  rate_limit: 'rate_limit',
  rate_limited: 'rate_limit',
  ratelimit: 'rate_limit',
  quota: 'rate_limit',
  overloaded: 'unavailable',
  timeout: 'timeout',
  timed_out: 'timeout',
  unavailable: 'unavailable',
  server: 'unavailable',
  network: 'unavailable',
  refusal: 'refusal',
  refused: 'refusal',
  content_filter: 'refusal',
  invalid_output: 'invalid_output',
  schema: 'invalid_output',
  parse: 'invalid_output',
  config: 'config',
  model_not_found: 'config',
  not_found: 'config',
  bad_request: 'config',
  not_configured: 'config',
  // InferenceError 'aborted' outside a cancel/supersede (handled before classification) means the
  // run was interrupted; try again.
  aborted: 'unavailable',
}

function fromKind(e: Record<string, unknown>): FailureCode | null {
  for (const field of ['kind', 'code', 'type']) {
    const v = e[field]
    if (typeof v !== 'string') continue
    const hit = KIND_ALIASES[v.toLowerCase().replace(/[\s-]+/g, '_')]
    if (hit) return hit
  }
  return null
}

function fromStatus(status: number): FailureCode | null {
  if (status === 401 || status === 403) return 'auth'
  if (status === 429) return 'rate_limit'
  if (status === 408 || status === 504) return 'timeout'
  if (status === 529 || status >= 500) return 'unavailable'
  if (status === 404) return 'config'
  if (status === 400 || status === 413 || status === 422) return 'config'
  return null
}

function fromMessage(msg: string): FailureCode | null {
  if (/not implemented/i.test(msg)) return 'config'
  if (
    /invalid (x-)?api[ _-]?key|unauthori[sz]ed|authentication|invalid credentials|token (has )?expired|permission denied/i.test(
      msg,
    )
  )
    return 'auth'
  if (/rate.?limit|too many requests|quota/i.test(msg)) return 'rate_limit'
  if (/timed? ?out|timeout|deadline/i.test(msg)) return 'timeout'
  if (/overloaded|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network|503|502/i.test(msg))
    return 'unavailable'
  if (/refus|content (policy|filter)|safety/i.test(msg)) return 'refusal'
  if (/schema|did not match|invalid json|failed to parse|zod/i.test(msg)) return 'invalid_output'
  return null
}

function scrub(msg: string): string {
  return msg
    .replace(/(sk|rk|pk|ghs|ghp|gho|github_pat|xox[abp])[-_][A-Za-z0-9_-]{8,}/g, '***')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400)
}

/** An HTTP answer from GitHub (octokit), or one of github/client.ts's own errors (`GITHUB_…`). */
function fromGitHub(e: Record<string, unknown>, name: string): boolean {
  if (typeof e.status === 'number') return true
  if (typeof e.code === 'string' && e.code.startsWith('GITHUB_')) return true
  return name === 'HttpError' || name === 'RequestError' || name === 'GraphqlResponseError'
}

/** Which part of the pipeline failed decides the default when nothing else is known. */
export function classifyFailure(
  error: unknown,
  stage: 'inference' | 'git' | 'github' | 'other' = 'other',
): FailureClass {
  const e = (error && typeof error === 'object' ? error : {}) as Record<string, unknown>
  const msg = error instanceof Error ? error.message : String(error)
  const name = typeof e.name === 'string' ? e.name : ''

  let code: FailureCode | null = fromKind(e)
  if (!code && typeof e.status === 'number')
    code = stage === 'github' && e.status >= 500 ? 'github' : fromStatus(e.status)
  if (!code && (name === 'TimeoutError' || name === 'AbortError')) code = 'timeout'
  if (!code && name === 'ZodError') code = 'invalid_output'
  if (!code && error instanceof GitError) code = 'git'
  if (!code) code = fromMessage(msg)
  if (stage === 'github') {
    // While talking to GitHub, trouble that would otherwise be named after the model provider is
    // GitHub's: a 401/403 is a broken installation, a 429 or a dropped connection is GitHub too.
    if (code === 'auth' || code === 'rate_limit' || code === 'timeout' || code === 'unavailable') code = 'github'
    // Nothing recognisable is only GitHub's doing when the error came from GitHub. Anything else
    // is squash failing in its own code, and must not be reported as "GitHub returned an error".
    else if (!code && fromGitHub(e, name)) code = 'github'
  }
  if (!code) code = stage === 'git' ? 'git' : 'unknown'

  const retry = typeof e.retryable === 'boolean' ? e.retryable : RETRY[code]
  const detail = scrub(msg)
  return { code, retry, message: detail ? `${LABEL[code]}: ${detail}` : LABEL[code] }
}
