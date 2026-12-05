import { and, eq, inArray, sql } from 'drizzle-orm'
import { AppError } from '@/lib/errors'
import { getDb } from '../db/client'
import { newId } from '../db/ids'
import { orgs, repos, rules, users } from '../db/schema'
import { deriveName, isDuplicateText } from './text'

// `@squash remember <fact>` (architecture §9): an `active`, repo-scoped rule, created immediately.

export const REMEMBER_MIN_CHARS = 3
export const REMEMBER_MAX_CHARS = 2_000
/** Safety valve against a comment bot loop filling a repo with rules. */
export const MAX_REMEMBER_RULES_PER_REPO = 200

/** Clean the text after `remember`: trim, drop surrounding quotes, collapse runs of blank lines. */
export function cleanRememberText(text: string): string {
  let s = text.trim()
  const quoted = /^(["'“”`])([\s\S]*)\1$/.exec(s) ?? /^“([\s\S]*)”$/.exec(s)
  if (quoted) s = (quoted[2] ?? quoted[1]).trim()
  return s.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n')
}

/**
 * Create (or find) the remembered rule. Duplicate handling, against the repo's scope chain:
 *  - an identical/near-identical **active** rule (repo, org or team scope) → returned as is;
 *  - a matching **suggested** repo rule → accepted (made active), since a human just asked for it;
 *  - a matching **disabled/dismissed** rule anywhere in the chain (repo, org or team) → CONFLICT: an
 *    admin turned it off, and a PR comment must not silently turn it back on (not even as a new
 *    repo rule that would shadow a team-level decision).
 * Errors are `AppError`s with messages fit to post back on the PR.
 */
export async function rememberRule(args: {
  repoId: string
  text: string
  authorLogin: string
  sourceUrl: string
}): Promise<{ id: string; name: string }> {
  const content = cleanRememberText(args.text)
  if (content.length < REMEMBER_MIN_CHARS) {
    throw new AppError('BAD_REQUEST', 'Tell me what to remember, e.g. `@squash remember we use UTC everywhere`.')
  }
  if (content.length > REMEMBER_MAX_CHARS) {
    throw new AppError(
      'BAD_REQUEST',
      `That is too long to remember (${content.length} characters; the limit is ${REMEMBER_MAX_CHARS}). Add longer guidance to \`.squash/rules.md\` instead.`,
    )
  }

  const db = getDb()
  const repo = db
    .select({ id: repos.id, orgId: orgs.id, teamId: orgs.teamId })
    .from(repos)
    .innerJoin(orgs, eq(orgs.id, repos.orgId))
    .where(eq(repos.id, args.repoId))
    .get()
  if (!repo) throw new AppError('NOT_FOUND', 'Repository not found.')
  if (!repo.teamId) throw new AppError('NOT_FOUND', 'Repository is not connected to a team.')
  const teamId = repo.teamId

  return db.transaction((tx) => {
    const chain = tx
      .select()
      .from(rules)
      .where(
        and(
          eq(rules.teamId, teamId),
          sql`((${rules.scope} = 'team' AND ${rules.scopeId} = ${teamId}) OR (${rules.scope} = 'org' AND ${rules.scopeId} = ${repo.orgId}) OR (${rules.scope} = 'repo' AND ${rules.scopeId} = ${repo.id}))`,
        ),
      )
      .all()
    const dupes = chain.filter((r) => isDuplicateText(r.content, content))
    const active = dupes.find((r) => r.status === 'active')
    if (active) return { id: active.id, name: active.name }
    const suggested = dupes.find((r) => r.status === 'suggested' && r.scope === 'repo')
    if (suggested) {
      tx.update(rules)
        .set({
          status: 'active',
          updatedAt: new Date(),
          evidence: { ...(suggested.evidence ?? {}), sourceUrl: args.sourceUrl, authorLogin: args.authorLogin },
        })
        .where(eq(rules.id, suggested.id))
        .run()
      return { id: suggested.id, name: suggested.name }
    }
    const off = dupes.find((r) => r.status === 'disabled' || r.status === 'dismissed')
    if (off) {
      const where =
        off.scope === 'repo' ? 'for this repository' : `at ${off.scope === 'org' ? 'organisation' : 'team'} level`
      throw new AppError(
        'CONFLICT',
        `A matching rule ("${off.name}") exists ${where} but is ${off.status}. An admin can turn it back on in squash.`,
      )
    }

    const count =
      tx
        .select({ n: sql<number>`count(*)` })
        .from(rules)
        .where(
          and(
            eq(rules.teamId, teamId),
            eq(rules.scope, 'repo'),
            eq(rules.scopeId, repo.id),
            eq(rules.source, 'remember'),
            inArray(rules.status, ['active', 'disabled']),
          ),
        )
        .get()?.n ?? 0
    if (count >= MAX_REMEMBER_RULES_PER_REPO) {
      throw new AppError(
        'CONFLICT',
        `This repository already has ${count} remembered rules. Tidy them up in squash before adding more.`,
      )
    }

    const author = tx
      .select({ id: users.id })
      .from(users)
      .where(sql`lower(${users.login}) = ${args.authorLogin.toLowerCase()}`)
      .get()
    const id = newId('rule')
    const name = deriveName(content)
    tx.insert(rules)
      .values({
        id,
        teamId,
        scope: 'repo',
        scopeId: repo.id,
        name,
        content,
        pathGlobs: [],
        source: 'remember',
        status: 'active',
        evidence: { sourceUrl: args.sourceUrl, authorLogin: args.authorLogin },
        createdById: author?.id ?? null,
      })
      .run()
    return { id, name }
  })
}
