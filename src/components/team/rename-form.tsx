import { type FormEvent, useId, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { useAction } from '@/hooks/use-action'
import { renameTeam, renameTeamInput } from '@/server/fns/teams'
import { explainMemberError } from './explain'

/** Rename the team (admin+). The slug, and so every URL, stays the same. */
export function RenameTeamForm({ teamSlug, name, canEdit }: { teamSlug: string; name: string; canEdit: boolean }) {
  const id = useId()
  const [value, setValue] = useState(name)
  const [error, setError] = useState<string | null>(null)
  const rename = useAction(renameTeam, {
    success: 'Team renamed',
    onError: (e) => setError(explainMemberError(e, 'rename')),
  })
  const dirty = value.trim() !== name

  async function submit(e: FormEvent) {
    e.preventDefault()
    const parsed = renameTeamInput.shape.name.safeParse(value)
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Check the name.')
    setError(null)
    await rename.run({ data: { teamSlug, name: parsed.data } })
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-2">
      <FieldLabel htmlFor={id}>Team name</FieldLabel>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Field data-invalid={error ? true : undefined} className="min-w-0 flex-1">
          <Input
            id={id}
            value={value}
            onChange={(e) => {
              setValue(e.target.value)
              if (error) setError(null)
            }}
            maxLength={60}
            autoComplete="organization"
            disabled={!canEdit}
            aria-invalid={error ? true : undefined}
            aria-describedby={`${id}-hint`}
          />
        </Field>
        {canEdit ? (
          <Button type="submit" variant="outline" disabled={!dirty || rename.pending} className="sm:w-auto">
            {rename.pending ? <Spinner data-icon="inline-start" /> : null}
            Rename team
          </Button>
        ) : null}
      </div>
      {error ? (
        <FieldError>{error}</FieldError>
      ) : (
        <FieldDescription id={`${id}-hint`}>
          {canEdit ? 'Shown in the team switcher and page titles. ' : 'Only team admins can rename the team. '}
          The address stays <code>/t/{teamSlug}</code>, so links and bookmarks keep working.
        </FieldDescription>
      )}
    </form>
  )
}
