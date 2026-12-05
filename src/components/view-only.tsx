import { EyeIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

/**
 * Tells a member why the controls on this page are read-only, in one shape everywhere: an eye and
 * "Only team admins can …". Put it at the top of the block it describes. Members still see the
 * values; hide controls they can't use with `can('admin')` instead of showing them disabled
 * without a reason.
 */
export function ViewOnlyNote({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <p className={cn('flex items-start gap-2 text-muted-foreground', className)}>
      <EyeIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <span className="text-pretty">{children}</span>
    </p>
  )
}
