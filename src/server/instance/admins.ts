import { inArray, sql } from 'drizzle-orm'
import { AppError } from '@/lib/errors'
import { requireUser } from '../auth/guards'
import { getDb } from '../db/client'
import { type User, users } from '../db/schema'
import { type Env, getEnv } from '../env'
import { readInstanceValue, writeInstanceValue } from './store'

// Instance admins (architecture §12): who may manage what belongs to the whole instance rather than
// to a team, today the GitHub connection (/instance/github). Owning a team is not enough: that page
// can replace the credentials every team relies on.
//
// Who counts:
//   1. Every login in SQUASH_ADMINS (comma or space separated, case-insensitive). The operator's
//      recovery path: it needs no particular account to still exist, only a restart.
//   2. The users recorded under `instance_admins` in app_config. The first time squash needs the
//      list and none is recorded, it records the instance's first account (the oldest user): on a
//      fresh instance that is whoever signed in with the one-time first-user link from the server
//      log; on an instance that existed before instance admins did, it is the account the operator
//      created first. After that the record only changes on purpose; a deleted admin is not
//      replaced automatically (use SQUASH_ADMINS).

export const INSTANCE_ADMINS_KEY = 'instance_admins'

interface Stored {
  userIds: string[]
}

/** Lowercased logins from SQUASH_ADMINS. */
export function envAdminLogins(env: Env = getEnv()): string[] {
  return (env.SQUASH_ADMINS ?? '')
    .split(/[\s,]+/)
    .map((l) => l.trim().replace(/^@/, '').toLowerCase())
    .filter(Boolean)
}

/**
 * The recorded instance admins' user ids. Records the first account when nothing is recorded yet
 * and a user exists (see above); returns [] on an instance without users.
 */
export function recordedInstanceAdminIds(): string[] {
  const stored = readInstanceValue<Stored>(INSTANCE_ADMINS_KEY)
  if (stored && Array.isArray(stored.userIds)) return stored.userIds
  const first = getDb()
    .select({ id: users.id })
    .from(users)
    // Insertion order breaks ties between accounts created in the same millisecond.
    .orderBy(users.createdAt, sql`rowid`)
    .limit(1)
    .get()
  if (!first) return []
  writeInstanceValue(INSTANCE_ADMINS_KEY, { userIds: [first.id] } satisfies Stored)
  console.log('[squash] recorded the instance’s first account as its instance admin')
  return [first.id]
}

export function isInstanceAdmin(user: Pick<User, 'id' | 'login'>, env: Env = getEnv()): boolean {
  if (envAdminLogins(env).includes(user.login.toLowerCase())) return true
  return recordedInstanceAdminIds().includes(user.id)
}

/** The signed-in user if they are an instance admin; UNAUTHENTICATED / FORBIDDEN otherwise. */
export function requireInstanceAdmin(): User {
  return requireInstanceAdminUser(requireUser())
}

/** `requireInstanceAdmin` for an already-loaded user (tests). */
export function requireInstanceAdminUser(user: User): User {
  if (!isInstanceAdmin(user)) {
    throw new AppError('FORBIDDEN', 'Only instance admins can manage the GitHub connection.')
  }
  return user
}

export interface InstanceAdminSummary {
  /** Recorded admins that still exist. */
  users: { login: string; avatarUrl: string | null }[]
  /** Logins from SQUASH_ADMINS (whether or not they have signed in yet). */
  envLogins: string[]
}

export function listInstanceAdmins(env: Env = getEnv()): InstanceAdminSummary {
  const ids = recordedInstanceAdminIds()
  const rows = ids.length
    ? getDb()
        .select({ login: users.login, avatarUrl: users.avatarUrl })
        .from(users)
        .where(inArray(users.id, ids))
        .orderBy(sql`lower(${users.login})`)
        .all()
    : []
  return { users: rows, envLogins: envAdminLogins(env) }
}
