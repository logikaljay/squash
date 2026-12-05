import { useNavigate, useRouter } from '@tanstack/react-router'
import { useServerFn } from '@tanstack/react-start'
import { useCallback, useState } from 'react'
import { toast } from 'sonner'
import { errorMessage, isAppError } from '@/lib/errors'

// biome-ignore lint/suspicious/noExplicitAny: matches useServerFn's own constraint
type AnyFn = (...args: any[]) => Promise<any>

export interface ActionOptions<TFn extends AnyFn> {
  /** Toast on success. Use the action's past tense: "Settings saved", "Provider removed". */
  success?: string | ((result: Awaited<ReturnType<TFn>>) => string)
  /** Re-run the current route loaders afterwards so the page shows fresh data. Default true. */
  invalidate?: boolean
  onSuccess?: (result: Awaited<ReturnType<TFn>>) => unknown
  /** Called instead of the default error toast. */
  onError?: (error: unknown) => void
}

/**
 * The one way to call a mutating server function from a component.
 *
 *   const save = useAction(updateTeamSettings, { success: 'Settings saved' })
 *   <Button disabled={save.pending} onClick={() => save.run({ data: { teamSlug, patch } })}>Save</Button>
 *
 * - `run` never throws: failures become an error toast (the AppError's message) and resolve to
 *   `undefined`. A lapsed session sends the user to the sign-in page.
 * - On success it toasts (if `success` is set), invalidates the router so loaders refetch, then
 *   calls `onSuccess`.
 */
export function useAction<TFn extends AnyFn>(fn: TFn, options: ActionOptions<TFn> = {}) {
  const call = useServerFn(fn)
  const router = useRouter()
  const navigate = useNavigate()
  const [pending, setPending] = useState(false)
  const { success, invalidate = true, onSuccess, onError } = options

  const run = useCallback(
    async (...args: Parameters<TFn>): Promise<Awaited<ReturnType<TFn>> | undefined> => {
      setPending(true)
      try {
        const result = (await call(...args)) as Awaited<ReturnType<TFn>>
        if (success) toast.success(typeof success === 'function' ? success(result) : success)
        if (invalidate) await router.invalidate()
        await onSuccess?.(result)
        return result
      } catch (e) {
        if (isAppError(e, 'UNAUTHENTICATED')) {
          toast.error('Your session ended. Sign in again.')
          await navigate({ to: '/' })
        } else if (onError) onError(e)
        else toast.error(errorMessage(e))
        return undefined
      } finally {
        setPending(false)
      }
    },
    [call, router, navigate, success, invalidate, onSuccess, onError],
  )

  return { run, pending }
}
