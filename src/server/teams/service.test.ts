import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { input } from '@/lib/validate'
import { makeTeam, makeUser } from '../db/fixtures'
import { orgs, settings, teamMembers, teams } from '../db/schema'
import { setupTestDb } from '../db/testing'
import { createTeamInput } from '../fns/teams'
import { createTeamForUser, listTeamsForUser, slugify, uniqueTeamSlug } from './service'

const t = setupTestDb()

test('slugify', () => {
  expect(slugify('Acme Corp')).toBe('acme-corp')
  expect(slugify('  Ünïcode  & Co. ')).toBe('unicode-co')
  expect(slugify('!!!')).toBe('team')
})

test('uniqueTeamSlug suffixes taken and reserved slugs', () => {
  makeTeam(undefined, { slug: 'acme' })
  makeTeam(undefined, { slug: 'acme-2' })
  expect(uniqueTeamSlug('Acme')).toBe('acme-3')
  expect(uniqueTeamSlug('New')).toBe('new-2')
})

describe('createTeamForUser', () => {
  test('creates the team, makes the caller owner, writes the team settings row', () => {
    const user = makeUser()
    const { id, slug } = createTeamForUser(user.id, '  Acme Corp ')
    expect(slug).toBe('acme-corp')
    expect(t.db.select().from(teams).where(eq(teams.id, id)).get()?.name).toBe('Acme Corp')
    expect(t.db.select().from(teamMembers).where(eq(teamMembers.teamId, id)).get()?.role).toBe('owner')
    const row = t.db.select().from(settings).where(eq(settings.teamId, id)).get()
    expect(row).toMatchObject({ scope: 'team', scopeId: id, triggerMode: null, model: null })
    expect(listTeamsForUser(user.id)).toEqual([{ id, slug, name: 'Acme Corp', role: 'owner' }])
  })

  test('deleting a team cascades to members/settings but detaches orgs', () => {
    const user = makeUser()
    const { id } = createTeamForUser(user.id, 'Acme')
    t.db
      .insert(orgs)
      .values({
        id: 'org_1',
        teamId: id,
        installationId: 1,
        accountId: 1,
        accountLogin: 'acme',
        accountType: 'Organization',
      })
      .run()
    t.db.delete(teams).where(eq(teams.id, id)).run()
    expect(t.db.select().from(teamMembers).all()).toHaveLength(0)
    expect(t.db.select().from(settings).all()).toHaveLength(0)
    expect(t.db.select().from(orgs).get()?.teamId).toBeNull()
  })
})

test('createTeam input validation → AppError BAD_REQUEST with a readable message', () => {
  const validate = input(createTeamInput)
  expect(validate({ name: '  Acme  ' })).toEqual({ name: 'Acme' })
  expect(() => validate({ name: 'x' })).toThrow('name: Use at least 2 characters.')
  expect(() => validate({ name: 'x' })).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }) as unknown as Error)
})
