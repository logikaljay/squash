import type { LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { cn } from '@/lib/utils'

/**
 * Nothing here yet. Say what will appear and how to make it appear; one dry joke is allowed,
 * the action is not optional when the viewer can do something about it.
 */
export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  bordered = true,
  className,
}: {
  icon?: LucideIcon
  title: ReactNode
  description?: ReactNode
  /** A Button (or a Link wrapped in one). */
  action?: ReactNode
  /** Dashed frame; turn off inside a Card or table that already has one. */
  bordered?: boolean
  className?: string
}) {
  return (
    <Empty className={cn('py-12', bordered && 'border', className)}>
      <EmptyHeader>
        {Icon ? (
          <EmptyMedia variant="icon">
            <Icon />
          </EmptyMedia>
        ) : null}
        <EmptyTitle className="text-heading">{title}</EmptyTitle>
        {description ? <EmptyDescription>{description}</EmptyDescription> : null}
      </EmptyHeader>
      {action ? <EmptyContent>{action}</EmptyContent> : null}
    </Empty>
  )
}
