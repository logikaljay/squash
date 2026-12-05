import { afterEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { AppError } from '@/lib/errors'
import { makeTeam, makeUser } from '../db/fixtures'
import { users } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { resetEnv } from '../env'
import {
  envAdminLogins,
  INSTANCE_ADMINS_KEY,
  isInstanceAdmin,
  listInstanceAdmins,
  recordedInstanceAdminIds,
  requireInstanceAdminUser,
} from './admins'
import { readInstanceValue, writeInstanceValue } from './store'

const t = setupTestDb()

afterEach(() => {
  delete process.env.SQUASH_ADMINS
  resetEnv()
})

const at = (ms: number) => new Date(Date.UTC(2026, 0, 1) + ms)

describe('instance admins', () => {
  test('a fresh instance has none, and records nothing until an account exists', () => {
    expect(recordedInstanceAdminIds()).toEqual([])
    expect(readInstanceValue(INSTANCE_ADMINS_KEY)).toBeNull()
  })

  test('the first account is the instance admin; later accounts, even team owners, are not', () => {
    const first = makeUser({ login: 'jay', createdAt: at(0) })
    const owner = makeUser({ login: 'owner', createdAt: at(1000) })
    makeTeam(owner) // owner of a team
    expect(isInstanceAdmin(first)).toBe(true)
    expect(isInstanceAdmin(owner)).toBe(false)
    expect(() => requireInstanceAdminUser(owner)).toThrow(AppError)
    try {
      requireInstanceAdminUser(owner)
    } catch (e) {
      expect(e).toMatchObject({ code: 'FORBIDDEN' })
    }
    expect(requireInstanceAdminUser(first).id).toBe(first.id)
  })

  test('an existing instance with users but no record adopts its oldest account, once, and keeps it', () => {
    const newer = makeUser({ login: 'newer', createdAt: at(5000) })
    const oldest = makeUser({ login: 'oldest', createdAt: at(0) })
    expect(readInstanceValue(INSTANCE_ADMINS_KEY)).toBeNull()
    expect(isInstanceAdmin(newer)).toBe(false)
    // Recorded on first use…
    expect(readInstanceValue(INSTANCE_ADMINS_KEY)).toEqual({ userIds: [oldest.id] })
    // …and not replaced when that account goes away: nobody is silently promoted.
    t.db.delete(users).where(eq(users.id, oldest.id)).run()
    expect(isInstanceAdmin(newer)).toBe(false)
    expect(recordedInstanceAdminIds()).toEqual([oldest.id])
    expect(listInstanceAdmins().users).toEqual([])
  })

  test('accounts created in the same millisecond: the one inserted first wins', () => {
    const a = makeUser({ login: 'a', createdAt: at(0) })
    const b = makeUser({ login: 'b', createdAt: at(0) })
    expect(isInstanceAdmin(a)).toBe(true)
    expect(isInstanceAdmin(b)).toBe(false)
  })

  test('SQUASH_ADMINS is the recovery path: logins, case-insensitive, whatever is recorded', () => {
    const first = makeUser({ login: 'first', createdAt: at(0) })
    const ops = makeUser({ login: 'Ops-Person', createdAt: at(1000) })
    writeInstanceValue(INSTANCE_ADMINS_KEY, { userIds: ['usr_gone'] })
    expect(isInstanceAdmin(first)).toBe(false)
    expect(isInstanceAdmin(ops)).toBe(false)
    process.env.SQUASH_ADMINS = '@ops-person, someone-else'
    resetEnv()
    expect(envAdminLogins()).toEqual(['ops-person', 'someone-else'])
    expect(isInstanceAdmin(ops)).toBe(true)
    expect(isInstanceAdmin(first)).toBe(false)
    expect(listInstanceAdmins()).toEqual({ users: [], envLogins: ['ops-person', 'someone-else'] })
  })

  test('the list shows recorded admins that still exist', () => {
    const first = makeUser({ login: 'first', avatarUrl: 'https://a.example/1', createdAt: at(0) })
    makeUser({ login: 'second', createdAt: at(10) })
    expect(isInstanceAdmin(first)).toBe(true)
    expect(listInstanceAdmins()).toEqual({
      users: [{ login: 'first', avatarUrl: 'https://a.example/1' }],
      envLogins: [],
    })
  })
})
