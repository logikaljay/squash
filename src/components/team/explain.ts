import { errorMessage, isAppError } from '@/lib/errors'

// Turn the membership API's refusals into sentences for the person who clicked. The server's own
// messages for the expected cases (last owner, removing yourself, owners-only) are already plain;
// the generic guard messages ("You do not have permission to do that.") are not, so replace those.

export type MemberAction = 'invite' | 'revoke' | 'role' | 'remove' | 'leave' | 'rename' | 'delete'

const FORBIDDEN: Record<MemberAction, string> = {
  invite: 'Only team admins can invite people. Your role may have changed; reload the page.',
  revoke: 'Only team admins can revoke invites. Your role may have changed; reload the page.',
  role: 'Only owners can change roles. Your role may have changed; reload the page.',
  remove: 'Only owners can remove admins and owners; admins can remove members.',
  leave: 'You can’t leave this team right now. Reload the page and try again.',
  rename: 'Only team admins can rename the team.',
  delete: 'Only owners can delete the team.',
}

const NOT_FOUND: Record<MemberAction, string> = {
  invite: 'This team no longer exists, or you are no longer in it.',
  revoke: 'That invite was already accepted or revoked. The list is up to date now.',
  role: 'They are no longer on this team. The list is up to date now.',
  remove: 'They are no longer on this team. The list is up to date now.',
  leave: 'You are no longer on this team.',
  rename: 'This team no longer exists, or you are no longer in it.',
  delete: 'This team no longer exists, or you are no longer in it.',
}

const GENERIC = new Set([
  'You do not have permission to do that.',
  'Not found.',
  'Invalid request.',
  'That conflicts with existing data.',
])

export function explainMemberError(error: unknown, action: MemberAction): string {
  const message = errorMessage(error)
  const specific = !GENERIC.has(message)
  if (isAppError(error, 'FORBIDDEN')) return specific ? message : FORBIDDEN[action]
  if (isAppError(error, 'NOT_FOUND')) return NOT_FOUND[action]
  return message
}

/** Client-side copy of the server's GitHub login rule (src/server/teams/members.ts). */
export const GITHUB_LOGIN_RE = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i

export function cleanLogin(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
    .replace(/^@/, '')
    .replace(/\/+$/, '')
}
