import { Link } from '@tanstack/react-router'
import type * as React from 'react'
import { cn } from '@/lib/utils'

/**
 * The squash mark: a ball squashed flat against the floor, with the two yellow dots of a
 * competition squash ball. It also reads as a small bug peeking out, which is fair.
 * Inherits `currentColor` for the body; the dots are always ball yellow.
 */
export function SquashMark({ className, title }: { className?: string; title?: string }) {
  return (
    <svg
      viewBox="0 0 32 32"
      className={cn('size-5 shrink-0', className)}
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
    >
      <path
        d="M2 23.2C2 15.6 8.3 10.5 16 10.5s14 5.1 14 12.7c0 1.5-1.2 2.8-2.8 2.8H4.8C3.2 26 2 24.7 2 23.2Z"
        fill="currentColor"
      />
      <circle cx="11.2" cy="18.6" r="2.3" className="fill-ball" />
      <circle cx="20.8" cy="18.6" r="2.3" className="fill-ball" />
    </svg>
  )
}

/** GitHub's mark (lucide no longer ships brand icons). Sized like a lucide icon. */
export function GitHubIcon({ className, ...props }: React.ComponentProps<'svg'>) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden className={cn('size-4', className)} {...props}>
      <path d="M12 .5a11.5 11.5 0 0 0-3.64 22.41c.58.1.79-.25.79-.56v-2c-3.2.7-3.88-1.37-3.88-1.37-.52-1.33-1.28-1.69-1.28-1.69-1.05-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.56-.29-5.25-1.28-5.25-5.69 0-1.26.45-2.29 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.8 1.19 1.83 1.19 3.09 0 4.42-2.7 5.39-5.27 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 12 .5Z" />
    </svg>
  )
}

/** Mark + lowercase wordmark. `asLink` makes it a link home. */
export function Wordmark({
  className,
  size = 'default',
  asLink = false,
}: {
  className?: string
  size?: 'default' | 'lg'
  asLink?: boolean
}) {
  const content = (
    <>
      <SquashMark className={size === 'lg' ? 'size-7' : 'size-5'} />
      <span
        className={cn(
          'font-mono font-semibold tracking-[-0.04em]',
          size === 'lg' ? 'text-xl leading-none' : 'text-[0.95rem] leading-none',
        )}
      >
        squash
      </span>
    </>
  )
  const classes = cn('inline-flex items-center gap-1.5 text-foreground', className)
  if (asLink) {
    return (
      <Link to="/" className={classes} aria-label="squash home">
        {content}
      </Link>
    )
  }
  return <span className={classes}>{content}</span>
}
