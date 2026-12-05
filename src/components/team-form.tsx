import { type FormEvent, useId, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { useAction } from '@/hooks/use-action'
import { errorMessage } from '@/lib/errors'
import { createTeam, createTeamInput } from '@/server/fns/teams'

/** Name a new team. Calls `createTeam`; you decide where to go with the new slug. */
export function CreateTeamForm({
  onCreated,
  submitLabel = 'Create team',
  autoFocus = false,
}: {
  onCreated: (slug: string) => unknown
  submitLabel?: string
  autoFocus?: boolean
}) {
  const id = useId()
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const create = useAction(createTeam, {
    success: 'Team created',
    onSuccess: ({ slug }) => onCreated(slug),
    onError: (e) => setError(errorMessage(e)),
  })

  async function submit(e: FormEvent) {
    e.preventDefault()
    const parsed = createTeamInput.shape.name.safeParse(name)
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Check the name.')
      return
    }
    setError(null)
    await create.run({ data: { name: parsed.data } })
  }

  return (
    <form onSubmit={submit} noValidate>
      <FieldGroup className="gap-4">
        <Field data-invalid={error ? true : undefined}>
          <FieldLabel htmlFor={id}>Team name</FieldLabel>
          <Input
            id={id}
            value={name}
            onChange={(e) => {
              setName(e.target.value)
              if (error) setError(null)
            }}
            placeholder="Acme Engineering"
            autoComplete="organization"
            maxLength={60}
            autoFocus={autoFocus}
            aria-invalid={error ? true : undefined}
            aria-describedby={`${id}-hint`}
          />
          {error ? (
            <FieldError>{error}</FieldError>
          ) : (
            <FieldDescription id={`${id}-hint`}>
              Usually your company or group. You can rename it later; the URL is made from it.
            </FieldDescription>
          )}
        </Field>
        <div>
          <Button type="submit" disabled={create.pending}>
            {create.pending ? <Spinner data-icon="inline-start" /> : null}
            {submitLabel}
          </Button>
        </div>
      </FieldGroup>
    </form>
  )
}
