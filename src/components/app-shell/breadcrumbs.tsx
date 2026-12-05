import { Link, useMatches } from '@tanstack/react-router'
import { Fragment } from 'react'
import { cn } from '@/lib/utils'

/**
 * Breadcrumbs come from route `staticData.crumb`. A layout route declares its own crumb, so
 * every page below it inherits the trail:
 *
 *   export const Route = createFileRoute('/_authed/t/$teamSlug/orgs/$orgLogin')({
 *     staticData: { crumb: { label: ({ params }) => params.orgLogin, mono: true } },
 *   })
 *
 * Index routes normally declare none (the layout's crumb already names them).
 */
export interface Crumb {
  label: string | ((match: { params: Record<string, string>; loaderData: unknown }) => string)
  /** Identifiers (logins, repo names, ids) are set in mono. */
  mono?: boolean
}

declare module '@tanstack/react-router' {
  interface StaticDataRouteOption {
    crumb?: Crumb
  }
}

export function Breadcrumbs({ className }: { className?: string }) {
  const matches = useMatches()
  const crumbs = matches
    .filter((m) => m.staticData?.crumb)
    .map((m) => {
      const crumb = m.staticData.crumb as Crumb
      const label =
        typeof crumb.label === 'function'
          ? crumb.label({ params: m.params as Record<string, string>, loaderData: m.loaderData })
          : crumb.label
      return { id: m.id, label, mono: crumb.mono, pathname: m.pathname }
    })
  // The same path can appear twice (a layout and its index); keep the deepest label.
  const deduped = crumbs.filter((c, i) => crumbs.findIndex((o) => o.pathname === c.pathname) === i)

  if (deduped.length === 0) return null
  return (
    <nav aria-label="Breadcrumb" className={cn('min-w-0', className)}>
      <ol className="flex min-w-0 items-center gap-1.5 text-sm">
        {deduped.map((c, i) => {
          const last = i === deduped.length - 1
          // On phones show only the last two crumbs; the sidebar sheet has the rest.
          const hideOnPhone = i < deduped.length - 2
          return (
            <Fragment key={c.id}>
              {i > 0 ? (
                <li
                  aria-hidden
                  className={cn('text-muted-foreground/50 select-none', i <= deduped.length - 2 && 'hidden md:block')}
                >
                  /
                </li>
              ) : null}
              <li className={cn('min-w-0', hideOnPhone && 'hidden md:block', last ? 'shrink' : 'shrink-[2]')}>
                {last ? (
                  <span aria-current="page" className={cn('block truncate font-medium', c.mono && 'font-mono')}>
                    {c.label}
                  </span>
                ) : (
                  <Link
                    to={c.pathname}
                    className={cn(
                      'block truncate text-muted-foreground transition-colors hover:text-foreground',
                      c.mono && 'font-mono',
                    )}
                  >
                    {c.label}
                  </Link>
                )}
              </li>
            </Fragment>
          )
        })}
      </ol>
    </nav>
  )
}
