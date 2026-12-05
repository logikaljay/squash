import { createFileRoute, notFound } from '@tanstack/react-router'
import { CircleSlashIcon, CpuIcon, PlusIcon } from 'lucide-react'
import { useState } from 'react'
import { EmptyState } from '@/components/empty-state'
import { Section } from '@/components/page'
import { ProviderDialog } from '@/components/providers/provider-dialog'
import { ProviderRow, SettingScopeLink } from '@/components/providers/provider-list'
import { SettingsList } from '@/components/setting-row'
import { ModelSettingRow } from '@/components/settings/review-settings-form'
import { useSettingsSave } from '@/components/settings/use-settings-save'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { ViewOnlyNote } from '@/components/view-only'
import { isAppError } from '@/lib/errors'
import { pageTitle } from '@/lib/format'
import { listProviders } from '@/server/fns/providers'
import { getModelSettings, getSettings } from '@/server/fns/settings'
import type { ProviderSummary } from '@/server/providers/service'

async function load(teamSlug: string) {
  const [providers, settings, uses] = await Promise.all([
    listProviders({ data: { teamSlug } }),
    getSettings({ data: { teamSlug } }),
    getModelSettings({ data: { teamSlug } }),
  ])
  return { ...providers, settings, uses: uses.settings }
}

export const Route = createFileRoute('/_authed/t/$teamSlug/settings/models')({
  staticData: { crumb: { label: 'Models' } },
  loader: async ({ params }): Promise<Awaited<ReturnType<typeof load>>> => {
    try {
      return await load(params.teamSlug)
    } catch (e) {
      if (isAppError(e, 'NOT_FOUND')) throw notFound()
      throw e
    }
  },
  head: ({ params }) => ({ meta: [{ title: pageTitle('Models', params.teamSlug) }] }),
  component: ModelsPage,
})

function ModelsPage() {
  const { teamSlug } = Route.useParams()
  const { providers, availableKinds, settings, uses } = Route.useLoaderData()
  const canEdit = settings.canEdit
  const save = useSettingsSave({ teamSlug })

  const [dialog, setDialog] = useState<{ provider: ProviderSummary | null } | null>(null)
  // After adding the first provider (or any while no default is set), go straight to picking a model.
  const [justAdded, setJustAdded] = useState<string | null>(null)

  const orphans = uses.filter((u) => u.providerMissing)
  const hasDefault = !!settings.settings.model.value

  const addButton = canEdit ? (
    <Button onClick={() => setDialog({ provider: null })}>
      <PlusIcon data-icon="inline-start" />
      Add provider
    </Button>
  ) : null

  return (
    <>
      {!canEdit ? (
        <ViewOnlyNote>Only team admins can add or change providers and the default model.</ViewOnlyNote>
      ) : null}

      {orphans.length > 0 ? (
        <Alert variant="destructive">
          <CircleSlashIcon />
          <AlertTitle>
            {orphans.length === 1
              ? 'One setting uses a provider that was removed'
              : `${orphans.length} settings use a provider that was removed`}
          </AlertTitle>
          <AlertDescription>
            <p>squash skips reviews there until someone chooses another model.</p>
            <ul className="mt-1 flex flex-col gap-0.5">
              {orphans.map((s) => (
                <li key={`${s.scope}:${s.name}`} className="flex flex-wrap items-baseline gap-x-2 text-foreground">
                  <SettingScopeLink teamSlug={teamSlug} s={s} />
                  <span className="font-mono text-xs text-muted-foreground">{s.model}</span>
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      <Section id="default-model" title="Default model">
        <SettingsList>
          <ModelSettingRow
            data={settings}
            save={save}
            label="Model"
            initialProviderId={justAdded}
            autoOpen={!!justAdded && !hasDefault}
            onAddProvider={() => setDialog({ provider: null })}
          />
        </SettingsList>
      </Section>

      <Section
        title="Providers"
        description="Where squash sends reviews. Credentials are stored encrypted and never shown again."
        actions={providers.length > 0 ? addButton : null}
      >
        {providers.length === 0 ? (
          <EmptyState
            icon={CpuIcon}
            title="No providers yet"
            description={
              canEdit
                ? 'squash brings no model of its own. Add an API key or a subscription, then pick the model reviews should use.'
                : 'squash brings no model of its own. A team admin needs to add a provider before squash can review.'
            }
            action={addButton}
          />
        ) : (
          <div className="divide-y overflow-hidden rounded-lg border bg-card">
            {providers.map((p) => (
              <ProviderRow
                key={p.id}
                teamSlug={teamSlug}
                provider={p}
                uses={uses.filter((u) => u.providerId === p.id)}
                canEdit={canEdit}
                onEdit={() => setDialog({ provider: p })}
              />
            ))}
          </div>
        )}
      </Section>

      {canEdit ? (
        <ProviderDialog
          teamSlug={teamSlug}
          open={!!dialog}
          onOpenChange={(open) => !open && setDialog(null)}
          availableKinds={availableKinds}
          provider={dialog?.provider ?? null}
          onCreated={(p) => {
            if (hasDefault) return
            setJustAdded(p.id)
            requestAnimationFrame(() =>
              document.getElementById('default-model')?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
            )
          }}
        />
      ) : null}
    </>
  )
}
