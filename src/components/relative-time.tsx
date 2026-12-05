import { useEffect, useState } from 'react'
import { formatDate, formatRelativeTime } from '@/lib/format'
import { cn } from '@/lib/utils'

let listeners = new Set<(now: number) => void>()
let timer: ReturnType<typeof setInterval> | undefined

/**
 * The current time, from one shared minute ticker. Anything that depends on "now" (relative
 * times, "stale after a week") must read it here, never call `Date.now()` during render: the
 * server and the browser render at different moments, so a bare `Date.now()` can disagree across
 * a minute boundary and break hydration. Pair it with `useMounted()` when the result changes the
 * markup rather than just text.
 */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    listeners.add(setNow)
    if (!timer)
      timer = setInterval(() => {
        for (const fn of listeners) fn(Date.now())
      }, 60_000)
    return () => {
      listeners.delete(setNow)
      if (listeners.size === 0 && timer) {
        clearInterval(timer)
        timer = undefined
        listeners = new Set()
      }
    }
  }, [])
  return now
}

/** False during server render and hydration, true once mounted in the browser. */
export function useMounted(): boolean {
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  return mounted
}

/**
 * "5 minutes ago", with the exact time on hover. Updates every minute.
 * The hover time is rendered in UTC on the server (and during hydration, so both agree), then
 * switches to the viewer's own time zone once mounted.
 */
export function RelativeTime({ date, className }: { date: Date | number | string; className?: string }) {
  const now = useNow()
  const local = useMounted()
  const d = typeof date === 'string' ? new Date(date) : date
  const ms = typeof d === 'number' ? d : d.getTime()
  return (
    <time
      dateTime={new Date(ms).toISOString()}
      title={formatDate(ms, true, local ? 'local' : 'utc')}
      className={cn('whitespace-nowrap', className)}
      suppressHydrationWarning
    >
      {formatRelativeTime(ms, now)}
    </time>
  )
}
