// Client-safe application errors. This is THE way server functions and API routes signal
// expected failures to the client. See AGENTS.md "Errors".
//
// Server side: `throw new AppError('NOT_FOUND', 'Team not found')` (guards do this for you).
// Server functions: the error reaches the client as an `AppError` (a serialization adapter is
//   registered in src/start.ts), so `isAppError(e) && e.code === 'UNAUTHENTICATED'` works.
// API routes: wrap the handler with `apiHandler()` (src/server/http.ts) to turn it into a JSON
//   response `{ error: { code, message } }` with the matching HTTP status.

export const APP_ERROR_STATUS = {
  BAD_REQUEST: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  INTERNAL: 500,
} as const

export type AppErrorCode = keyof typeof APP_ERROR_STATUS

export class AppError extends Error {
  readonly code: AppErrorCode
  constructor(code: AppErrorCode, message?: string) {
    super(message ?? defaultMessage(code))
    this.name = 'AppError'
    this.code = code
  }
  get status(): number {
    return APP_ERROR_STATUS[this.code]
  }
}

function defaultMessage(code: AppErrorCode): string {
  switch (code) {
    case 'UNAUTHENTICATED':
      return 'You need to sign in.'
    case 'FORBIDDEN':
      return 'You do not have permission to do that.'
    case 'NOT_FOUND':
      return 'Not found.'
    case 'BAD_REQUEST':
      return 'Invalid request.'
    case 'CONFLICT':
      return 'That conflicts with existing data.'
    case 'RATE_LIMITED':
      return 'Too many requests. Try again shortly.'
    default:
      return 'Something went wrong.'
  }
}

export function isAppError(error: unknown, code?: AppErrorCode): error is AppError {
  return error instanceof AppError && (code === undefined || error.code === code)
}

/** A user-presentable message for any thrown value (for toasts). */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return 'Something went wrong.'
}
