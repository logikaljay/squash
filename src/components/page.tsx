import { Link, type LinkProps } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { formatNumber } from '@/lib/format'
import { cn } from '@/lib/utils'

// Page scaffolding shared by every signed-in page. See AGENTS.md "UI conventions".

export const PAGE_WIDTHS = {
  /**
   * Dashboards, lists, tables: as wide as the window. This is a tool people run on big monitors;
   * a narrow centred column wastes most of one. The cap only keeps an ultrawide scannable.
   */
  default: 'max-w-[120rem]',
  /** Mostly prose (a review and its findings, rule text): wide, but lines stay readable. */
  reading: 'max-w-7xl',
  /** Forms and settings: a readable measure. */
  narrow: 'max-w-4xl',
  full: 'max-w-none',
} as const

/**
 * The content column of a page: starts at the left edge of the main area (never centred, so
 * every page begins in the same place), padded, with a vertical rhythm of 32px between blocks.
 */
export function Page({
  children,
  width = 'default',
  className,
}: {
  children: ReactNode
  width?: keyof typeof PAGE_WIDTHS
  className?: string
}) {
  return (
    <div className={cn('flex w-full flex-col gap-8 px-4 py-6 md:px-8 md:py-8', PAGE_WIDTHS[width], className)}>
      {children}
    </div>
  )
}

/** Title block at the top of a page. `actions` sit on the right (below the title on phones). */
export function PageHeader({
  title,
  description,
  eyebrow,
  actions,
  className,
}: {
  title: ReactNode
  description?: ReactNode
  /** Small mono line above the title, e.g. a type ("organisation") or an id. */
  eyebrow?: ReactNode
  actions?: ReactNode
  className?: string
}) {
  return (
    <header className={cn('flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between', className)}>
      <div className="flex min-w-0 flex-col gap-1.5">
        {eyebrow ? <div className="font-mono text-eyebrow text-muted-foreground">{eyebrow}</div> : null}
        <h1 className="min-w-0 text-title text-balance">{title}</h1>
        {description ? <p className="max-w-2xl text-pretty text-muted-foreground">{description}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  )
}

/** A titled block within a page. Use for every group of content below the PageHeader. */
export function Section({
  title,
  count,
  description,
  actions,
  children,
  className,
  id,
}: {
  title?: ReactNode
  /** How many things the section lists, shown muted after the title: "Members 3". */
  count?: number
  description?: ReactNode
  actions?: ReactNode
  children: ReactNode
  className?: string
  id?: string
}) {
  return (
    <section id={id} className={cn('flex flex-col gap-3', className)} aria-labelledby={id ? `${id}-title` : undefined}>
      {title || actions ? (
        <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 flex-col gap-0.5">
            {title ? (
              <h2 id={id ? `${id}-title` : undefined} className="text-heading">
                {title}
                {count !== undefined ? <SectionCount n={count} /> : null}
              </h2>
            ) : null}
            {description ? <p className="text-pretty text-muted-foreground">{description}</p> : null}
          </div>
          {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  )
}

/** The muted count after a heading ("Members 3"). One format for every count in a title. */
export function SectionCount({ n }: { n: number }) {
  return <span className="num ml-1.5 font-normal text-muted-foreground">{formatNumber(n)}</span>
}

export interface NavTabItem {
  label: ReactNode
  to: LinkProps['to']
  params?: Record<string, string>
  /** Match the path exactly (use for the index tab). */
  exact?: boolean
}

/**
 * Link tabs for layout routes (org, repo, settings). Each tab is a real route, so tabs are
 * linkable, survive reloads and work with the back button.
 */
export function NavTabs({ items, label, className }: { items: NavTabItem[]; label: string; className?: string }) {
  return (
    <nav aria-label={label} className={cn('-mx-4 border-b px-4 md:-mx-8 md:px-8', className)}>
      <ul className="-mb-px flex gap-5 overflow-x-auto [scrollbar-width:none]">
        {items.map((item) => (
          <li key={String(item.to)} className="shrink-0">
            <Link
              to={item.to}
              params={item.params as never}
              activeOptions={{ exact: item.exact ?? false, includeSearch: false }}
              className="inline-flex h-10 items-center border-b-2 border-transparent text-muted-foreground transition-colors hover:text-foreground focus-visible:rounded-none focus-visible:outline-offset-[-2px] data-[status=active]:border-foreground data-[status=active]:font-medium data-[status=active]:text-foreground"
            >
              {item.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  )
}

/**
 * Stand-in for a page a feature engineer has not built yet. Delete it when the real page lands.
 * `file` is the route file to edit, shown so nobody has to hunt for it.
 */
export function PlaceholderPanel({ children, file }: { children: ReactNode; file: string }) {
  return (
    <div className="flex min-h-48 flex-col items-start justify-between gap-6 rounded-lg border border-dashed p-5 text-muted-foreground">
      <div className="flex max-w-xl flex-col gap-1.5">
        <div className="font-mono text-eyebrow uppercase tracking-wider">Placeholder</div>
        <p className="text-pretty text-foreground">{children}</p>
      </div>
      <code className="max-w-full text-xs break-all">{file}</code>
    </div>
  )
}
