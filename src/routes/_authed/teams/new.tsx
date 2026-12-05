import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { ArrowLeftIcon } from 'lucide-react'
import { FocusLayout } from '@/components/focus-layout'
import { CreateTeamForm } from '@/components/team-form'
import { pageTitle } from '@/lib/format'

export const Route = createFileRoute('/_authed/teams/new')({
  head: () => ({ meta: [{ title: pageTitle('New team') }] }),
  component: NewTeam,
})

function NewTeam() {
  const navigate = useNavigate()
  const { me } = Route.useRouteContext()
  const back = me.teams[0]
  return (
    <FocusLayout
      aside={
        back ? (
          <Link
            to="/t/$teamSlug"
            params={{ teamSlug: back.slug }}
            className="inline-flex items-center gap-1 text-sm hover:text-foreground"
          >
            <ArrowLeftIcon className="size-3.5" />
            Back to {back.name}
          </Link>
        ) : null
      }
    >
      <div className="flex flex-col gap-3">
        <p className="font-mono text-eyebrow text-muted-foreground">new team</p>
        <h1 className="text-title">Create a team</h1>
        <p className="text-pretty text-muted-foreground">
          Teams keep their own GitHub organisations, models, rules and members. Make another one when a group needs
          different settings or a separate bill.
        </p>
      </div>
      <CreateTeamForm autoFocus onCreated={(slug) => navigate({ to: '/t/$teamSlug', params: { teamSlug: slug } })} />
    </FocusLayout>
  )
}
