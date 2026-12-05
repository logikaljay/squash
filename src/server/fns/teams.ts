import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { input } from '@/lib/validate'
import { requireUser } from '../auth/guards'
import { getTeamFootprint as getTeamFootprintService, type TeamFootprint } from '../teams/footprint'
import { deleteTeam as deleteTeamService, renameTeam as renameTeamService } from '../teams/members'
import { createTeamForUser } from '../teams/service'

const teamName = z.string().trim().min(2, 'Use at least 2 characters.').max(60, 'Use at most 60 characters.')
const teamSlug = z.string().trim().min(1).max(64)

export const createTeamInput = z.object({ name: teamName })

/** Create a team; the caller becomes its owner. Returns the new slug. */
export const createTeam = createServerFn({ method: 'POST' })
  .validator(input(createTeamInput))
  .handler(async ({ data }) => {
    const user = requireUser()
    const { slug } = createTeamForUser(user.id, data.name)
    return { slug }
  })

export const renameTeamInput = z.object({ teamSlug, name: teamName })

/** Admin+. Changes the display name only; the slug is permanent. */
export const renameTeam = createServerFn({ method: 'POST' })
  .validator(input(renameTeamInput))
  .handler(async ({ data }) => renameTeamService(requireUser(), data))

export const deleteTeamInput = z.object({ teamSlug, confirmSlug: z.string().trim().min(1).max(64) })

/** Owner only; `confirmSlug` must equal the slug. Connected GitHub accounts are detached, not deleted. */
export const deleteTeam = createServerFn({ method: 'POST' })
  .validator(input(deleteTeamInput))
  .handler(async ({ data }) => {
    deleteTeamService(requireUser(), data)
    return { ok: true as const }
  })

export type { TeamFootprint }

export const teamFootprintInput = z.object({ teamSlug })

/**
 * Member+. What the team holds, counted: linked GitHub accounts, watched repos, providers, whether a
 * default model is set, rules, reviews… (onboarding progress and the delete-team dialog).
 */
export const getTeamFootprint = createServerFn({ method: 'GET' })
  .validator(input(teamFootprintInput))
  .handler(async ({ data }) => getTeamFootprintService(requireUser(), data.teamSlug))
