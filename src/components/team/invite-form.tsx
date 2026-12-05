import { CircleCheckIcon, SendIcon, XIcon } from 'lucide-react'
import { type FormEvent, useId, useState } from 'react'
import { CopyField } from '@/components/code'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from '@/components/ui/input-group'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { useAction } from '@/hooks/use-action'
import { ROLE_LABELS, type Role, roleAtLeast } from '@/lib/roles'
import { inviteMember } from '@/server/fns/members'
import { cleanLogin, explainMemberError, GITHUB_LOGIN_RE } from './explain'

type Outcome = { status: 'added'; login: string; role: Role } | { status: 'invited'; login: string; role: Role }

/**
 * Invite by GitHub login. People only ever sign in with GitHub, so there is no email: an existing
 * user of this instance is added at once, anyone else joins the moment they first sign in.
 */
export function InviteForm({
  teamSlug,
  teamName,
  viewerRole,
  instanceUrl,
}: {
  teamSlug: string
  teamName: string
  viewerRole: Role
  instanceUrl: string
}) {
  const id = useId()
  const [login, setLogin] = useState('')
  const [role, setRole] = useState<Role>('member')
  const [error, setError] = useState<string | null>(null)
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const roles: Role[] = roleAtLeast(viewerRole, 'owner') ? ['member', 'admin', 'owner'] : ['member', 'admin']

  const invite = useAction(inviteMember, {
    success: (r) => (r.status === 'added' ? `${r.member.login} added` : `${r.invite.githubLogin} invited`),
    onSuccess: (r) => {
      setOutcome(
        r.status === 'added'
          ? { status: 'added', login: r.member.login, role: r.member.role }
          : { status: 'invited', login: r.invite.githubLogin, role: r.invite.role },
      )
      setLogin('')
      setRole('member') // never carry a raised role over to the next invite by accident
    },
    onError: (e) => setError(explainMemberError(e, 'invite')),
  })

  async function submit(e: FormEvent) {
    e.preventDefault()
    const cleaned = cleanLogin(login)
    if (!cleaned) return setError('Enter a GitHub username.')
    if (!GITHUB_LOGIN_RE.test(cleaned)) {
      return setError('That isn’t a GitHub username: letters, numbers and single hyphens, up to 39 characters.')
    }
    setError(null)
    setOutcome(null)
    await invite.run({ data: { teamSlug, login: cleaned, role } })
  }

  return (
    <div className="flex flex-col gap-4">
      <form onSubmit={submit} noValidate className="flex flex-col gap-2">
        <FieldLabel htmlFor={id}>GitHub username</FieldLabel>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
          <Field data-invalid={error ? true : undefined} className="min-w-0 flex-1">
            <InputGroup>
              <InputGroupAddon>
                <InputGroupText className="font-mono">@</InputGroupText>
              </InputGroupAddon>
              <InputGroupInput
                id={id}
                value={login}
                onChange={(e) => {
                  setLogin(e.target.value)
                  if (error) setError(null)
                }}
                placeholder="octocat"
                className="font-mono"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={80}
                aria-invalid={error ? true : undefined}
                aria-describedby={`${id}-hint`}
              />
            </InputGroup>
          </Field>
          <div className="flex gap-2">
            <Select value={role} onValueChange={(v) => setRole(v as Role)}>
              <SelectTrigger aria-label="Role" className="min-w-28 flex-1 sm:flex-none">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {roles.map((r) => (
                    <SelectItem key={r} value={r}>
                      {ROLE_LABELS[r].label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            <Button type="submit" disabled={invite.pending}>
              {invite.pending ? <Spinner data-icon="inline-start" /> : <SendIcon data-icon="inline-start" />}
              Invite
            </Button>
          </div>
        </div>
        {error ? (
          <FieldError>{error}</FieldError>
        ) : (
          <FieldDescription id={`${id}-hint`}>
            If they already use this squash, they’re added right away. Otherwise they join {teamName} the first time
            they sign in with GitHub.
          </FieldDescription>
        )}
      </form>

      {outcome ? (
        <Alert>
          <CircleCheckIcon className="text-success" />
          <AlertTitle className="pr-8">
            {outcome.status === 'added' ? (
              <>
                <span className="font-mono">{outcome.login}</span> is now {article(outcome.role)}{' '}
                {ROLE_LABELS[outcome.role].label.toLowerCase()} of {teamName}
              </>
            ) : (
              <>
                <span className="font-mono">{outcome.login}</span> will join as {article(outcome.role)}{' '}
                {ROLE_LABELS[outcome.role].label.toLowerCase()} when they sign in
              </>
            )}
          </AlertTitle>
          <AlertDescription className="flex flex-col *:mb-0! gap-2.5">
            {outcome.status === 'added' ? (
              <p>
                They already had an account here, so there’s nothing to accept. {teamName} is in their team list now.
              </p>
            ) : (
              <>
                <p>
                  squash doesn’t send emails. Send them this address and ask them to sign in with GitHub as{' '}
                  <span className="font-mono text-foreground">{outcome.login}</span>:
                </p>
                <CopyField value={instanceUrl} className="w-full max-w-md" />
              </>
            )}
          </AlertDescription>
          <Button
            variant="ghost"
            size="icon-xs"
            className="absolute top-2 right-2 text-muted-foreground"
            aria-label="Dismiss"
            onClick={() => setOutcome(null)}
          >
            <XIcon />
          </Button>
        </Alert>
      ) : null}
    </div>
  )
}

function article(role: Role) {
  return role === 'admin' || role === 'owner' ? 'an' : 'a'
}
