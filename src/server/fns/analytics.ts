import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { input } from '@/lib/validate'
import { teamAnalytics } from '../analytics/queries'
import { RANGE_DAYS } from '../analytics/range'
import { teamReadiness } from '../analytics/readiness'
import { requireTeam } from '../auth/guards'

// Team analytics for the Overview (definitions: docs/architecture.md → "Analytics definitions").

const teamSlug = z.string().trim().min(1).max(100)
const filterValue = z.string().trim().min(1).max(200).optional()

export const teamAnalyticsInput = z.object({
  teamSlug,
  days: z.union(RANGE_DAYS.map((d) => z.literal(d)) as [z.ZodLiteral<7>, z.ZodLiteral<30>, z.ZodLiteral<90>]),
  /** GitHub account login. */
  org: filterValue,
  /** `owner/name`. */
  repo: filterValue,
})

/** `{ teamSlug, days: 7|30|90, org?, repo? }` → `TeamAnalytics` (member). */
export const getTeamAnalytics = createServerFn({ method: 'GET' })
  .validator(input(teamAnalyticsInput))
  .handler(async ({ data }) => {
    const { team } = requireTeam(data.teamSlug)
    return teamAnalytics(team.id, data)
  })

export const teamReadinessInput = z.object({ teamSlug })

/** `{ teamSlug }` → `TeamReadiness`: first-run checklist + "no model" notice (member). */
export const getTeamReadiness = createServerFn({ method: 'GET' })
  .validator(input(teamReadinessInput))
  .handler(async ({ data }) => {
    const { team } = requireTeam(data.teamSlug)
    return teamReadiness(team.id)
  })
