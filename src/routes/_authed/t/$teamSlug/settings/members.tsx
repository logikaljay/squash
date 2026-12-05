import { createFileRoute, notFound } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { z } from 'zod'
import { CopyButton } from '@/components/code'
import { DataTableToolbar } from '@/components/data-table'
import { Section } from '@/components/page'
import { InviteForm } from '@/components/team/invite-form'
import { InviteList } from '@/components/team/invite-list'
import { MemberList } from '@/components/team/member-list'
import { RoleGuide } from '@/components/team/role-guide'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { isAppError } from '@/lib/errors'
import { pageTitle } from '@/lib/format'
import { roleAtLeast } from '@/lib/roles'
import { listMembers } from '@/server/fns/members'

type MembersData = Awaited<ReturnType<typeof listMembers>>

/** Show a search box once the list stops fitting on a screen. */
const SEARCH_FROM = 10

export const Route = createFileRoute('/_authed/t/$teamSlug/settings/members')({
  validateSearch: z.object({ q: z.string().optional() }),
  loader: async ({ params }): Promise<MembersData> => {
    try {
      return await listMembers({ data: { teamSlug: params.teamSlug } })
    } catch (e) {
      if (isAppError(e, 'NOT_FOUND')) throw notFound()
      throw e
    }
  },
  head: ({ params }) => ({ meta: [{ title: pageTitle('Members', params.teamSlug) }] }),
  staticData: { crumb: { label: 'Members' } },
  component: MembersPage,
})

function MembersPage() {
  const data = Route.useLoaderData()
  const { q } = Route.useSearch()
  const navigate = Route.useNavigate()
  const { team, viewerRole, members, invites, instanceUrl, signups } = data
  const isAdmin = roleAtLeast(viewerRole, 'admin')
  const owners = members.filter((m) => m.role === 'owner').length

  const [query, setQuery] = useState(q ?? '')
  const debounced = useDebouncedValue(query, 200)
  useEffect(() => {
    const next = debounced.trim() || undefined
    if (next !== q) void navigate({ search: { q: next }, replace: true })
  }, [debounced, q, navigate])

  const needle = (q ?? '').trim().toLowerCase()
  const shown = needle
    ? members.filter((m) => m.login.toLowerCase().includes(needle) || m.name?.toLowerCase().includes(needle))
    : members

  return (
    <>
      {isAdmin ? (
        <Section
          title="Invite someone"
          description="People sign in to squash with GitHub, so invite them by their GitHub username."
        >
          <InviteForm teamSlug={team.slug} teamName={team.name} viewerRole={viewerRole} instanceUrl={instanceUrl} />
        </Section>
      ) : null}

      <Section
        title="Members"
        count={members.length}
        description={
          members.length === 1
            ? 'Just you so far. Invite the people who should see reviews here or help run the team.'
            : isAdmin
              ? undefined
              : 'Only team admins can invite people or change roles.'
        }
      >
        {members.length >= SEARCH_FROM ? (
          <DataTableToolbar
            search={{ value: query, onChange: setQuery, placeholder: 'Search members', label: 'Search members' }}
          />
        ) : null}
        <MemberList
          members={shown}
          viewerRole={viewerRole}
          teamSlug={team.slug}
          teamName={team.name}
          ownerCount={owners}
          filtered={Boolean(needle)}
        />
      </Section>

      {invites.length > 0 ? (
        <Section
          title="Pending invites"
          count={invites.length}
          description={
            <span className="inline-flex flex-wrap items-center gap-x-1">
              They join the first time they sign in at <span className="font-mono text-foreground">{instanceUrl}</span>
              <CopyButton value={instanceUrl} label="Copy address" />
            </span>
          }
        >
          <InviteList invites={invites} teamSlug={team.slug} canManage={isAdmin} />
        </Section>
      ) : null}

      <Section
        title="Roles"
        description={
          signups === 'open'
            ? 'Anyone with a GitHub account can sign in to this instance, but only invited people join a team.'
            : undefined
        }
      >
        <RoleGuide current={viewerRole} />
      </Section>
    </>
  )
}
