import type { ReactNode } from 'react'
import { Wordmark } from '@/components/brand'
import { cn } from '@/lib/utils'

/**
 * A calm single-column frame for flows outside a team: setup, onboarding, new team.
 * Wordmark top-left, optional content top-right, a narrow centred column.
 */
export function FocusLayout({
  children,
  aside,
  width = 'md',
  className,
}: {
  children: ReactNode
  /** Top-right slot, e.g. a "Back to acme" link. */
  aside?: ReactNode
  width?: 'md' | 'lg'
  className?: string
}) {
  return (
    <div className="flex min-h-svh flex-col">
      <header className="flex h-14 items-center justify-between gap-4 px-4 md:px-8">
        <Wordmark asLink />
        {aside ? <div className="flex items-center gap-2 text-muted-foreground">{aside}</div> : null}
      </header>
      <main
        id="content"
        className={cn(
          'mx-auto flex w-full flex-1 flex-col gap-8 px-4 pt-8 pb-16 md:pt-16',
          width === 'md' ? 'max-w-xl' : 'max-w-2xl',
          className,
        )}
      >
        {children}
      </main>
    </div>
  )
}

/**
 * One step of a real sequence (setup, onboarding). `n` is its position; `state` drives the marker:
 * done → check, current → filled number, upcoming → outlined number.
 */
export function Step({
  n,
  title,
  description,
  state = 'current',
  children,
}: {
  n: number
  title: ReactNode
  description?: ReactNode
  state?: 'done' | 'current' | 'upcoming'
  children?: ReactNode
}) {
  return (
    <li className="relative grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-4 pb-10 last:pb-0 [&:not(:last-child)]:before:absolute [&:not(:last-child)]:before:top-9 [&:not(:last-child)]:before:bottom-2 [&:not(:last-child)]:before:left-[0.8125rem] [&:not(:last-child)]:before:w-px [&:not(:last-child)]:before:bg-border">
      <span
        aria-hidden
        className={cn(
          'num flex size-7 items-center justify-center rounded-full border font-mono text-xs font-medium',
          state === 'current' && 'border-foreground bg-foreground text-background',
          state === 'done' && 'border-foreground/20 bg-muted text-foreground',
          state === 'upcoming' && 'text-muted-foreground',
        )}
      >
        {state === 'done' ? '✓' : n}
      </span>
      <div className="flex min-w-0 flex-col gap-3 pt-0.5">
        <div className="flex flex-col gap-1">
          <h2 className={cn('text-heading', state === 'upcoming' && 'text-muted-foreground')}>
            <span className="sr-only">
              Step {n}
              {state === 'done' ? ' (done)' : ''}:{' '}
            </span>
            {title}
          </h2>
          {description ? <p className="text-pretty text-muted-foreground">{description}</p> : null}
        </div>
        {children}
      </div>
    </li>
  )
}
