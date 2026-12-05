import { describe, expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import type { AppErrorCode } from '@/lib/errors'
import type { Role } from '@/lib/roles'
import { input } from '@/lib/validate'
import { must } from '../auth/testing'
import { addMember, makeOrg, makeTeam, makeUser } from '../db/fixtures'
import { orgs, teamInvites, teamMembers, teams, type User } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { changeMemberRoleInput, inviteMemberInput } from '../fns/members'
import { deleteTeamInput, renameTeamInput } from '../fns/teams'
import {
  changeMemberRole,
  deleteTeam,
  inviteMember,
  leaveTeam,
  listMembers,
  normalizeLogin,
  removeMember,
  renameTeam,
  revokeInvite,
} from './members'

const t = setupTestDb()

function codeOf(fn: () => unknown): AppErrorCode | 'none' {
  try {
    fn()
    return 'none'
  } catch (e) {
    return (e as { code?: AppErrorCode }).code ?? ('none' as const)
  }
}

/** Team `acme` with one user per role (+ an outsider). */
function world() {
  const owner = makeUser({ login: 'Olivia' })
  const team = makeTeam(owner, { slug: 'acme' })
  const admin = makeUser({ login: 'adam' })
  const member = makeUser({ login: 'mia' })
  addMember(team, admin, 'admin')
  addMember(team, member, 'member')
  const outsider = makeUser({ login: 'otto' })
  return { team, owner, admin, member, outsider }
}

const roleOf = (teamId: string, user: User) =>
  t.db
    .select({ role: teamMembers.role })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, user.id)))
    .get()?.role ?? null

describe('role enforcement on every function', () => {
  // [function, minimum role that succeeds]
  const cases: Array<[string, Role, (w: ReturnType<typeof world>, actor: User) => unknown]> = [
    ['listMembers', 'member', (_w, a) => listMembers(a, 'acme')],
    ['inviteMember', 'admin', (_w, a) => inviteMember(a, { teamSlug: 'acme', login: 'newbie', role: 'member' })],
    [
      'revokeInvite',
      'admin',
      (w, a) => {
        t.db.insert(teamInvites).values({ id: 'inv_x', teamId: w.team.id, githubLogin: 'x', role: 'member' }).run()
        return revokeInvite(a, { teamSlug: 'acme', inviteId: 'inv_x' })
      },
    ],
    [
      'changeMemberRole',
      'owner',
      (w, a) => changeMemberRole(a, { teamSlug: 'acme', userId: w.member.id, role: 'admin' }),
    ],
    ['removeMember', 'admin', (w, a) => removeMember(a, { teamSlug: 'acme', userId: w.member.id })],
    ['renameTeam', 'admin', (_w, a) => renameTeam(a, { teamSlug: 'acme', name: 'Acme 2' })],
    ['deleteTeam', 'owner', (_w, a) => deleteTeam(a, { teamSlug: 'acme', confirmSlug: 'acme' })],
    ['leaveTeam', 'member', (_w, a) => leaveTeam(a, { teamSlug: 'acme' })],
  ]
  const expected = (actor: Role | 'outsider', min: Role): AppErrorCode | 'none' => {
    if (actor === 'outsider') return 'NOT_FOUND'
    const rank = { member: 0, admin: 1, owner: 2 }
    return rank[actor] >= rank[min] ? 'none' : 'FORBIDDEN'
  }
  for (const [name, min, run] of cases) {
    for (const actor of ['outsider', 'member', 'admin', 'owner'] as const) {
      // the sole owner can't leave: covered separately
      if (name === 'leaveTeam' && actor === 'owner') continue
      test(`${name} as ${actor} → ${expected(actor, min)}`, () => {
        const w = world()
        const who = actor === 'outsider' ? w.outsider : w[actor]
        expect(codeOf(() => run(w, who))).toBe(expected(actor, min))
      })
    }
  }

  test('a missing team is NOT_FOUND, same as not being a member', () => {
    const w = world()
    expect(codeOf(() => listMembers(w.owner, 'nope'))).toBe('NOT_FOUND')
  })
})

describe('listMembers', () => {
  test('members with isYou, pending invites only, viewer role; nothing sensitive', () => {
    const w = world()
    t.db
      .insert(teamInvites)
      .values([
        { id: 'inv_p', teamId: w.team.id, githubLogin: 'pending', role: 'admin', invitedById: w.owner.id },
        { id: 'inv_r', teamId: w.team.id, githubLogin: 'revoked', role: 'member', revokedAt: new Date() },
        { id: 'inv_a', teamId: w.team.id, githubLogin: 'accepted', role: 'member', acceptedAt: new Date() },
      ])
      .run()
    const other = makeTeam(makeUser())
    t.db.insert(teamInvites).values({ id: 'inv_o', teamId: other.id, githubLogin: 'elsewhere', role: 'member' }).run()

    const page = listMembers(w.admin, 'acme')
    expect(page.viewerRole).toBe('admin')
    expect(page.team).toEqual({ slug: 'acme', name: w.team.name })
    expect(page.members.map((m) => [m.login, m.role, m.isYou])).toEqual([
      ['adam', 'admin', true],
      ['mia', 'member', false],
      ['Olivia', 'owner', false],
    ])
    expect(page.invites).toEqual([
      { id: 'inv_p', githubLogin: 'pending', role: 'admin', invitedBy: 'Olivia', createdAt: expect.any(Date) },
    ])
    expect(Object.keys(must(page.members[0])).sort()).toEqual(
      ['avatarUrl', 'isYou', 'joinedAt', 'login', 'name', 'role', 'userId'].sort(),
    )
  })
})

describe('inviteMember', () => {
  test('stores a lowercase pending invite for an unknown login', () => {
    const w = world()
    const r = inviteMember(w.admin, { teamSlug: 'acme', login: ' @NewBie ', role: 'admin' })
    expect(r).toEqual({ status: 'invited', invite: { id: expect.any(String), githubLogin: 'newbie', role: 'admin' } })
    expect(t.db.select().from(teamInvites).get()).toMatchObject({ githubLogin: 'newbie', invitedById: w.admin.id })
  })

  test('adds an existing squash user immediately (case-insensitive) instead of inviting', () => {
    const w = world()
    const r = inviteMember(w.admin, { teamSlug: 'acme', login: 'OTTO', role: 'member' })
    expect(r).toEqual({ status: 'added', member: { userId: w.outsider.id, login: 'otto', role: 'member' } })
    expect(roleOf(w.team.id, w.outsider)).toBe('member')
    expect(t.db.select().from(teamInvites).all()).toHaveLength(0)
  })

  test('existing member → CONFLICT; re-inviting a pending login updates it; a revoked invite is revived', () => {
    const w = world()
    expect(codeOf(() => inviteMember(w.owner, { teamSlug: 'acme', login: 'mia', role: 'admin' }))).toBe('CONFLICT')
    inviteMember(w.owner, { teamSlug: 'acme', login: 'zed', role: 'member' })
    inviteMember(w.owner, { teamSlug: 'acme', login: 'Zed', role: 'admin' })
    const rows = t.db.select().from(teamInvites).all()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.role).toBe('admin')
    revokeInvite(w.owner, { teamSlug: 'acme', inviteId: must(rows[0]).id })
    inviteMember(w.owner, { teamSlug: 'acme', login: 'zed', role: 'member' })
    expect(t.db.select().from(teamInvites).get()).toMatchObject({ revokedAt: null, acceptedAt: null, role: 'member' })
  })

  test('only owners can invite owners', () => {
    const w = world()
    expect(codeOf(() => inviteMember(w.admin, { teamSlug: 'acme', login: 'boss', role: 'owner' }))).toBe('FORBIDDEN')
    expect(codeOf(() => inviteMember(w.owner, { teamSlug: 'acme', login: 'boss', role: 'owner' }))).toBe('none')
  })

  test('rejects invalid GitHub logins', () => {
    for (const bad of ['-x', 'x-', 'a--b', 'has space', 'a'.repeat(40), '', 'evil/../x']) {
      expect(() => normalizeLogin(bad)).toThrow('valid GitHub username')
    }
    expect(normalizeLogin('@Octo-Cat')).toBe('octo-cat')
  })
})

describe('revokeInvite', () => {
  test('scoped to the team: another team’s invite id is NOT_FOUND', () => {
    const w = world()
    const other = makeTeam(makeUser())
    t.db.insert(teamInvites).values({ id: 'inv_other', teamId: other.id, githubLogin: 'x', role: 'member' }).run()
    expect(codeOf(() => revokeInvite(w.owner, { teamSlug: 'acme', inviteId: 'inv_other' }))).toBe('NOT_FOUND')
    expect(t.db.select().from(teamInvites).get()?.revokedAt).toBeNull()
  })

  test('revoking twice is NOT_FOUND', () => {
    const w = world()
    t.db.insert(teamInvites).values({ id: 'inv_1', teamId: w.team.id, githubLogin: 'x', role: 'member' }).run()
    revokeInvite(w.owner, { teamSlug: 'acme', inviteId: 'inv_1' })
    expect(codeOf(() => revokeInvite(w.owner, { teamSlug: 'acme', inviteId: 'inv_1' }))).toBe('NOT_FOUND')
  })
})

describe('last-owner protection', () => {
  test('the sole owner cannot demote themselves, be removed, or leave', () => {
    const w = world()
    expect(codeOf(() => changeMemberRole(w.owner, { teamSlug: 'acme', userId: w.owner.id, role: 'admin' }))).toBe(
      'CONFLICT',
    )
    expect(codeOf(() => leaveTeam(w.owner, { teamSlug: 'acme' }))).toBe('CONFLICT')
    expect(roleOf(w.team.id, w.owner)).toBe('owner')
  })

  test('with a second owner, demotion / leaving / removal works and one owner always remains', () => {
    const w = world()
    changeMemberRole(w.owner, { teamSlug: 'acme', userId: w.admin.id, role: 'owner' })
    changeMemberRole(w.owner, { teamSlug: 'acme', userId: w.owner.id, role: 'admin' })
    expect(roleOf(w.team.id, w.owner)).toBe('admin')
    // adam is now the only owner
    expect(codeOf(() => leaveTeam(w.admin, { teamSlug: 'acme' }))).toBe('CONFLICT')
    changeMemberRole(w.admin, { teamSlug: 'acme', userId: w.owner.id, role: 'owner' })
    removeMember(w.admin, { teamSlug: 'acme', userId: w.owner.id })
    expect(roleOf(w.team.id, w.owner)).toBeNull()
    expect(codeOf(() => changeMemberRole(w.admin, { teamSlug: 'acme', userId: w.admin.id, role: 'member' }))).toBe(
      'CONFLICT',
    )
  })

  test('the last owner cannot be removed by another owner path either', () => {
    const w = world()
    const second = makeUser()
    addMember(w.team, second, 'owner')
    removeMember(second, { teamSlug: 'acme', userId: w.owner.id })
    expect(codeOf(() => changeMemberRole(second, { teamSlug: 'acme', userId: second.id, role: 'admin' }))).toBe(
      'CONFLICT',
    )
  })
})

describe('removeMember / leaveTeam / changeMemberRole details', () => {
  test('admins remove members but not admins or owners; nobody removes themselves', () => {
    const w = world()
    const admin2 = makeUser()
    addMember(w.team, admin2, 'admin')
    expect(codeOf(() => removeMember(w.admin, { teamSlug: 'acme', userId: admin2.id }))).toBe('FORBIDDEN')
    expect(codeOf(() => removeMember(w.admin, { teamSlug: 'acme', userId: w.owner.id }))).toBe('FORBIDDEN')
    expect(codeOf(() => removeMember(w.admin, { teamSlug: 'acme', userId: w.admin.id }))).toBe('BAD_REQUEST')
    expect(codeOf(() => removeMember(w.owner, { teamSlug: 'acme', userId: admin2.id }))).toBe('none')
  })

  test('removing / re-roling a user of another team is NOT_FOUND', () => {
    const w = world()
    const stranger = makeUser()
    makeTeam(stranger)
    expect(codeOf(() => removeMember(w.owner, { teamSlug: 'acme', userId: stranger.id }))).toBe('NOT_FOUND')
    expect(codeOf(() => changeMemberRole(w.owner, { teamSlug: 'acme', userId: stranger.id, role: 'admin' }))).toBe(
      'NOT_FOUND',
    )
  })

  test('a member can leave', () => {
    const w = world()
    leaveTeam(w.member, { teamSlug: 'acme' })
    expect(roleOf(w.team.id, w.member)).toBeNull()
  })
})

describe('renameTeam / deleteTeam', () => {
  test('rename keeps the slug', () => {
    const w = world()
    expect(renameTeam(w.admin, { teamSlug: 'acme', name: '  Acme Rocket  ' })).toEqual({
      slug: 'acme',
      name: 'Acme Rocket',
    })
    expect(t.db.select().from(teams).where(eq(teams.id, w.team.id)).get()?.name).toBe('Acme Rocket')
  })

  test('delete needs the slug typed back, detaches orgs, cascades memberships and invites', () => {
    const w = world()
    const org = makeOrg(w.team)
    t.db.insert(teamInvites).values({ id: 'inv_1', teamId: w.team.id, githubLogin: 'x', role: 'member' }).run()
    expect(codeOf(() => deleteTeam(w.owner, { teamSlug: 'acme', confirmSlug: 'ACME' }))).toBe('BAD_REQUEST')
    deleteTeam(w.owner, { teamSlug: 'acme', confirmSlug: 'acme' })
    expect(t.db.select().from(teams).all()).toHaveLength(0)
    expect(t.db.select().from(teamMembers).all()).toHaveLength(0)
    expect(t.db.select().from(teamInvites).all()).toHaveLength(0)
    expect(t.db.select().from(orgs).where(eq(orgs.id, org.id)).get()?.teamId).toBeNull()
  })
})

describe('input schemas', () => {
  test('validate roles, names and ids', () => {
    expect(() => input(inviteMemberInput)({ teamSlug: 'acme', login: 'x', role: 'god' } as never)).toThrow('role')
    expect(input(inviteMemberInput)({ teamSlug: 'acme', login: 'x' })).toMatchObject({ role: 'member' })
    expect(() => input(changeMemberRoleInput)({ teamSlug: 'acme', userId: '', role: 'admin' })).toThrow()
    expect(() => input(renameTeamInput)({ teamSlug: 'acme', name: 'x' })).toThrow('name')
    expect(() => input(deleteTeamInput)({ teamSlug: 'acme' } as never)).toThrow('confirmSlug')
  })
})
