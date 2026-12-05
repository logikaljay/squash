import { type ErrorComponentProps, Link, useRouter } from '@tanstack/react-router'
import { RotateCcwIcon } from 'lucide-react'
import { SquashMark } from '@/components/brand'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { errorMessage, isAppError } from '@/lib/errors'

// Router-wide boundaries (wired in src/router.tsx as the defaults for every route). They render
// in place of the failing route only, so inside the app they sit within the shell.

function Frame({ code, title, children }: { code: string; title: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-[60svh] w-full flex-1 items-center justify-center px-4 py-16">
      <div className="flex max-w-md flex-col items-start gap-4">
        <div className="flex items-center gap-2 font-mono text-eyebrow text-muted-foreground">
          <SquashMark className="size-4 text-foreground" />
          {code}
        </div>
        <h1 className="text-title text-balance">{title}</h1>
        {children}
      </div>
    </div>
  )
}

export function RouteError({ error, reset }: ErrorComponentProps) {
  const router = useRouter()
  if (isAppError(error, 'NOT_FOUND')) return <NotFound />
  const forbidden = isAppError(error, 'FORBIDDEN')
  const signedOut = isAppError(error, 'UNAUTHENTICATED')
  return (
    <Frame
      code={forbidden ? '403' : signedOut ? '401' : 'error'}
      title={forbidden ? 'You need a higher role for this' : signedOut ? 'Your session ended' : 'That didn’t work'}
    >
      <p className="text-pretty text-muted-foreground">
        {forbidden
          ? 'Ask a team admin or owner to do it, or to change your role.'
          : signedOut
            ? 'Sign in again to carry on.'
            : errorMessage(error)}
      </p>
      <div className="flex gap-2">
        {signedOut ? (
          <Button asChild>
            <Link to="/">Sign in</Link>
          </Button>
        ) : (
          <Button
            onClick={() => {
              reset()
              void router.invalidate()
            }}
          >
            <RotateCcwIcon data-icon="inline-start" />
            Try again
          </Button>
        )}
        <Button variant="outline" asChild>
          <Link to="/">Go home</Link>
        </Button>
      </div>
    </Frame>
  )
}

export function NotFound() {
  return (
    <Frame code="404" title="Nothing to review here">
      <p className="text-pretty text-muted-foreground">
        This page doesn’t exist, or it belongs to a team you’re not in. Check the address, or head back.
      </p>
      <Button variant="outline" asChild>
        <Link to="/">Go home</Link>
      </Button>
    </Frame>
  )
}

/** Shown while a route's loader is slow (after ~1s). Shaped like a page so nothing jumps. */
export function RoutePending() {
  return (
    <div role="status" aria-busy className="mx-auto flex w-full max-w-6xl flex-col gap-8 px-4 py-6 md:px-8 md:py-8">
      <span className="sr-only">Loading</span>
      <div className="flex flex-col gap-2">
        <Skeleton className="h-7 w-48" />
        <Skeleton className="h-4 w-80 max-w-full" />
      </div>
      <Skeleton className="h-28 w-full" />
      <div className="flex flex-col gap-2">
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-9 w-full" />
      </div>
    </div>
  )
}
