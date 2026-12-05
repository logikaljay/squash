import { CircleCheckIcon, CircleDashedIcon, CircleXIcon } from 'lucide-react'
import { RelativeTime } from '@/components/relative-time'
import { cn } from '@/lib/utils'

/** Last connection test: ok / failed with the reason / never tested. Icon + words, never colour alone. */
export function ProviderTestStatus({
  ok,
  error,
  testedAt,
  className,
}: {
  ok: boolean | null
  error: string | null
  testedAt: Date | null
  className?: string
}) {
  if (ok === null || !testedAt) {
    return (
      <p className={cn('flex items-center gap-1.5 text-muted-foreground', className)}>
        <CircleDashedIcon aria-hidden className="size-4 shrink-0" />
        Not tested yet
      </p>
    )
  }
  if (ok) {
    return (
      <p className={cn('flex items-center gap-1.5 text-muted-foreground', className)}>
        <CircleCheckIcon aria-hidden className="size-4 shrink-0 text-success" />
        <span>
          <span className="text-foreground">Connected</span> · tested <RelativeTime date={testedAt} />
        </span>
      </p>
    )
  }
  return (
    <div className={cn('flex items-start gap-1.5', className)}>
      <CircleXIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="text-muted-foreground">
          <span className="text-foreground">Connection failed</span> · tested <RelativeTime date={testedAt} />
        </p>
        {error ? <p className="text-pretty break-words text-muted-foreground">{error}</p> : null}
      </div>
    </div>
  )
}
