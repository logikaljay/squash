import { z } from 'zod'

// Input schemas for the orgs API. zod only — imported by fns/orgs.ts (client-visible module) and by
// orgs/service.ts, so this file must never import server code.

const teamSlug = z.string().trim().min(1).max(100)
const orgLogin = z.string().trim().min(1).max(100)
const repoName = z.string().trim().min(1).max(200)
const repoId = z.string().trim().min(1).max(64)

export const teamInput = z.object({ teamSlug })
export const orgInput = z.object({ teamSlug, orgLogin })
export const repoInput = z.object({ teamSlug, orgLogin, repoName })
export const REPO_FILTERS = ['all', 'watched', 'unwatched'] as const
export type RepoFilter = (typeof REPO_FILTERS)[number]
export const listReposInput = z.object({
  teamSlug,
  orgLogin,
  q: z.string().trim().max(100).optional(),
  filter: z.enum(REPO_FILTERS).default('all'),
  cursor: z.string().max(500).nullish(),
  limit: z.number().int().min(1).max(200).default(50),
})
export const setRepoWatchedInput = z.object({ teamSlug, repoId, watched: z.boolean() })
export const MAX_BULK_REPO_IDS = 1000
export const bulkSetWatchedInput = z
  .object({
    teamSlug,
    orgLogin,
    watched: z.boolean(),
    repoIds: z.array(repoId).max(MAX_BULK_REPO_IDS).optional(),
    all: z.boolean().optional(),
    /** With `all: true`: only repos whose name contains this (same matching as listRepos' `q`). */
    q: z.string().trim().max(100).optional(),
  })
  .refine((v) => v.all === true || (v.repoIds?.length ?? 0) > 0, { message: 'Pass repoIds or all: true.' })

export const installationInput = z.object({ teamSlug, installationId: z.number().int().positive() })
