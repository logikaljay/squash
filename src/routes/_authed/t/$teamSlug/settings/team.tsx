import { createFileRoute, Link, notFound, useNavigate } from '@tanstack/react-router'
import { LogOutIcon } from 'lucide-react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Section } from '@/components/page'
import { DeleteTeam } from '@/components/team/delete-team'
import { explainMemberError } from '@/components/team/explain'
import { RenameTeamForm } from '@/components/team/rename-form'
import { Button } from '@/components/ui/button'
import { useAction } from '@/hooks/use-action'
import { useTeam } from '@/hooks/use-team'
import { isAppError } from '@/lib/errors'
import { pageTitle } from '@/lib/format'
import { leaveTeam } from '@/server/fns/members'
import { getTeamFootprint, type TeamFootprint } from '@/server/fns/teams'

export const Route = createFileRoute('/_authed/t/$teamSlug/settings/team')({
  // `loader` before `head`: TanStack infers loaderData from the first context-sensitive option.
  loader: async ({ params }): Promise<TeamFootprint> => {
    try {
      return await getTeamFootprint({ data: { teamSlug: params.teamSlug } })
    } catch (e) {
      if (isAppError(e, 'NOT_FOUND')) throw notFound()
      throw e
    }
  },
  head: ({ params }) => ({ meta: [{ title: pageTitle('Team settings', params.teamSlug) }] }),
  staticData: { crumb: { label: 'Team' } },
  component: TeamSettingsPage,
})

function TeamSettingsPage() {
  const footprint = Route.useLoaderData()
  const { team, role, can } = useTeam()
  const navigate = useNavigate()
  const soleOwner = role === 'owner' && footprint.owners <= 1
  const leave = useAction(leaveTeam, {
    success: `You left ${team.name}`,
    invalidate: false,
    onSuccess: () => navigate({ to: '/' }),
    onError: (e) => toast.error(explainMemberError(e, 'leave')),
  })

  return (
    <>
      <Section title="Name">
        {/* key: reset the field when the name changes underneath (after a rename). */}
        <RenameTeamForm key={team.name} teamSlug={team.slug} name={team.name} canEdit={can('admin')} />
      </Section>

      <Section
        title="Leave team"
        description={
          soleOwner ? (
            <>
              You’re the only owner, so you can’t leave yet.{' '}
              {footprint.members > 1 ? (
                <>
                  Make someone else an owner on{' '}
                  <Link
                    to="/t/$teamSlug/settings/members"
                    params={{ teamSlug: team.slug }}
                    className="text-foreground underline underline-offset-4"
                  >
                    Members
                  </Link>
                  , or delete the team.
                </>
              ) : (
                'Invite someone and make them an owner, or delete the team.'
              )}
            </>
          ) : (
            'You lose access straight away. To come back, an admin has to invite you again.'
          )
        }
      >
        <div>
          <ConfirmDialog
            trigger={
              <Button variant="outline" disabled={soleOwner}>
                <LogOutIcon data-icon="inline-start" />
                Leave team
              </Button>
            }
            title={`Leave ${team.name}?`}
            description="You lose access straight away. To come back, an admin has to invite you again."
            confirmLabel="Leave team"
            onConfirm={() => leave.run({ data: { teamSlug: team.slug } })}
          />
        </div>
      </Section>

      <Section title="Danger zone">
        <DeleteTeam teamSlug={team.slug} teamName={team.name} footprint={footprint} canDelete={can('owner')} />
      </Section>
    </>
  )
}
