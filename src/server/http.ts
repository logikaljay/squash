import { AppError, isAppError } from '@/lib/errors'

// Helpers for /api/* server routes (src/routes/api/**). Server functions don't need these:
// they just throw AppError.

export function jsonError(error: AppError): Response {
  return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status })
}

/**
 * Wrap an API route handler so thrown `AppError`s become JSON error responses with the right
 * status, and anything else becomes a logged 500 without leaking details.
 *
 *   GET: apiHandler(async ({ request }) => { const user = requireUser(); … return Response.json(…) })
 */
export function apiHandler<Ctx extends { request: Request }>(
  fn: (ctx: Ctx) => Response | Promise<Response>,
): (ctx: Ctx) => Promise<Response> {
  return async (ctx) => {
    try {
      return await fn(ctx)
    } catch (error) {
      if (error instanceof Response) return error
      if (isAppError(error)) return jsonError(error)
      console.error(`[squash] ${ctx.request.method} ${new URL(ctx.request.url).pathname} failed:`, error)
      return jsonError(new AppError('INTERNAL'))
    }
  }
}
