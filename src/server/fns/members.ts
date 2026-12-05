import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { ROLES } from '@/lib/roles'
import { input } from '@/lib/validate'
import { requireUser } from '../auth/guards'
import { getEnv } from '../env'
import {
  changeMemberRole as changeMemberRoleService,
  inviteMember as inviteMemberService,
  leaveTeam as leaveTeamService,
  listMembers as listMembersService,
  removeMember as removeMemberService,
  revokeInvite as revokeInviteService,
} from '../teams/members'

// Team members & invites (architecture §10). Logic + role rules: src/server/teams/members.ts.

const teamSlug = z.string().trim().min(1).max(64)
const role = z.enum(ROLES)
const id = z.string().min(1).max(64)

export const listMembersInput = z.object({ teamSlug })

/**
 * Member+. Members (with `isYou`), pending invites, and the viewer's role — plus `instanceUrl` (the
 * address invitees sign in at) and `signups` (`open`: anyone can sign in, invited or not).
 */
export const listMembers = createServerFn({ method: 'GET' })
  .validator(input(listMembersInput))
  .handler(async ({ data }) => {
    const env = getEnv()
    return {
      ...listMembersService(requireUser(), data.teamSlug),
      instanceUrl: env.SQUASH_URL,
      signups: env.SQUASH_SIGNUPS,
    }
  })

export const inviteMemberInput = z.object({
  teamSlug,
  login: z.string().trim().min(1).max(40),
  role: role.default('member'),
})

/**
 * Admin+ (inviting an owner needs owner). If the login already has a squash account they are added
 * at once (`status: 'added'`), otherwise a pending invite is stored (`status: 'invited'`).
 */
export const inviteMember = createServerFn({ method: 'POST' })
  .validator(input(inviteMemberInput))
  .handler(async ({ data }) => inviteMemberService(requireUser(), data))

export const revokeInviteInput = z.object({ teamSlug, inviteId: id })

/** Admin+. */
export const revokeInvite = createServerFn({ method: 'POST' })
  .validator(input(revokeInviteInput))
  .handler(async ({ data }) => {
    revokeInviteService(requireUser(), data)
    return { ok: true as const }
  })

export const changeMemberRoleInput = z.object({ teamSlug, userId: id, role })

/** Owner only. Demoting the last owner → CONFLICT. */
export const changeMemberRole = createServerFn({ method: 'POST' })
  .validator(input(changeMemberRoleInput))
  .handler(async ({ data }) => {
    changeMemberRoleService(requireUser(), data)
    return { ok: true as const }
  })

export const removeMemberInput = z.object({ teamSlug, userId: id })

/** Admin+ for members; owner for admins/owners. Last owner → CONFLICT. Yourself → BAD_REQUEST (use leaveTeam). */
export const removeMember = createServerFn({ method: 'POST' })
  .validator(input(removeMemberInput))
  .handler(async ({ data }) => {
    removeMemberService(requireUser(), data)
    return { ok: true as const }
  })

export const leaveTeamInput = z.object({ teamSlug })

/** Member+. The last owner can't leave (CONFLICT). */
export const leaveTeam = createServerFn({ method: 'POST' })
  .validator(input(leaveTeamInput))
  .handler(async ({ data }) => {
    leaveTeamService(requireUser(), data)
    return { ok: true as const }
  })
