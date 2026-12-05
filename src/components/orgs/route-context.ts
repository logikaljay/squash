import { getRouteApi } from '@tanstack/react-router'
import type { OrgSummary, RepoSummary } from '@/server/orgs/service'

// The org and repo loaded by the org/repo layouts, for any page under them (tabs included).
//   const org = useOrg()      // under /t/$teamSlug/orgs/$orgLogin/**
//   const repo = useRepo()    // under /t/$teamSlug/orgs/$orgLogin/$repoName/**
// In loaders/beforeLoad use the context argument: `({ context }) => context.org.id`, `context.repo.id`.

export type { OrgSummary, RepoSummary }

const orgRoute = getRouteApi('/_authed/t/$teamSlug/orgs/$orgLogin')
const repoRoute = getRouteApi('/_authed/t/$teamSlug/orgs/$orgLogin/$repoName')

/** The connected GitHub account of the current page (`OrgSummary`). */
export function useOrg(): OrgSummary {
  return orgRoute.useRouteContext({ select: (c) => c.org })
}

/** The repository of the current page (`RepoSummary`). Only under `$repoName/`. */
export function useRepo(): RepoSummary {
  return repoRoute.useRouteContext({ select: (c) => c.repo })
}
