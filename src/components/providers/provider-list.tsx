import { Link } from '@tanstack/react-router'
import { MoreHorizontalIcon, PencilIcon, PlugZapIcon, Trash2Icon } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Spinner } from '@/components/ui/spinner'
import { useAction } from '@/hooks/use-action'
import { providerLabel } from '@/lib/providers'
import { deleteProvider, testProvider } from '@/server/fns/providers'
import type { ProviderSummary } from '@/server/providers/service'
import type { ModelSetting } from '@/server/settings/service'
import { ProviderTestStatus } from './provider-status'

/** "Team default", an org login or a repo full name, linking to that settings page. */
export function SettingScopeLink({ teamSlug, s }: { teamSlug: string; s: ModelSetting }) {
  if (s.scope === 'team') {
    return (
      <Link to="/t/$teamSlug/settings" params={{ teamSlug }} className="underline-offset-4 hover:underline">
        Team default
      </Link>
    )
  }
  if (s.scope === 'org' && s.orgLogin) {
    return (
      <Link
        to="/t/$teamSlug/orgs/$orgLogin/settings"
        params={{ teamSlug, orgLogin: s.orgLogin }}
        className="font-mono underline-offset-4 hover:underline"
      >
        {s.name}
      </Link>
    )
  }
  if (s.orgLogin && s.repoName) {
    return (
      <Link
        to="/t/$teamSlug/orgs/$orgLogin/$repoName/settings"
        params={{ teamSlug, orgLogin: s.orgLogin, repoName: s.repoName }}
        className="font-mono underline-offset-4 hover:underline"
      >
        {s.name}
      </Link>
    )
  }
  return <span className="font-mono">{s.name}</span>
}

function UsedBy({ teamSlug, uses }: { teamSlug: string; uses: ModelSetting[] }) {
  if (uses.length === 0) return <p className="text-muted-foreground">Not used by any setting yet.</p>
  return (
    <div className="flex flex-col gap-1">
      <p className="text-xs text-muted-foreground">Used by</p>
      <ul className="flex flex-col gap-1">
        {uses.map((s) => (
          <li key={`${s.scope}:${s.name}`} className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <SettingScopeLink teamSlug={teamSlug} s={s} />
            <span className="truncate font-mono text-xs text-muted-foreground">{s.model}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function scopeName(s: ModelSetting): string {
  return s.scope === 'team' ? 'the team default' : s.name
}

export function ProviderRow({
  teamSlug,
  provider,
  uses,
  canEdit,
  onEdit,
}: {
  teamSlug: string
  provider: ProviderSummary
  uses: ModelSetting[]
  canEdit: boolean
  onEdit: () => void
}) {
  const [confirming, setConfirming] = useState(false)
  const test = useAction(testProvider, {
    onSuccess: (r) => {
      if (r.ok) toast.success('Connection works')
      else toast.error(`${provider.label}: connection failed`)
    },
  })
  // Errors go back to ConfirmDialog, which keeps the dialog open and toasts them.
  const remove = useAction(deleteProvider, {
    success: 'Provider removed',
    onError: (e) => {
      throw e
    },
  })

  const details = [provider.credentialHint, provider.baseUrl].filter(Boolean) as string[]

  return (
    <div className="flex items-start justify-between gap-3 px-4 py-4 sm:gap-6">
      <div className="flex min-w-0 flex-1 flex-col gap-2.5">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h3 className="truncate font-medium">{provider.label}</h3>
            {provider.label !== providerLabel(provider.kind) ? (
              <Badge variant="outline">{providerLabel(provider.kind)}</Badge>
            ) : null}
          </div>
          {details.length ? (
            <p className="flex min-w-0 flex-wrap gap-x-2 font-mono text-xs text-muted-foreground">
              {details.map((d, i) => (
                <span key={d} className="min-w-0 break-all">
                  {i > 0 ? <span aria-hidden>· </span> : null}
                  {d}
                </span>
              ))}
            </p>
          ) : null}
        </div>
        <ProviderTestStatus ok={provider.lastTestOk} error={provider.lastTestError} testedAt={provider.lastTestedAt} />
        <UsedBy teamSlug={teamSlug} uses={uses} />
      </div>

      {canEdit ? (
        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={test.pending}
            onClick={() => test.run({ data: { teamSlug, providerId: provider.id } })}
          >
            {test.pending ? <Spinner data-icon="inline-start" /> : <PlugZapIcon data-icon="inline-start" />}
            {test.pending ? 'Testing…' : 'Test'}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label={`More actions for ${provider.label}`}>
                <MoreHorizontalIcon />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={onEdit}>
                <PencilIcon />
                Edit
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => setConfirming(true)}>
                <Trash2Icon />
                Remove provider
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <ConfirmDialog
            open={confirming}
            onOpenChange={setConfirming}
            title={`Remove ${provider.label}?`}
            description={
              uses.length === 0 ? (
                'Nothing uses it, so reviews carry on as before. Its credentials are deleted.'
              ) : (
                <span className="flex flex-col gap-2">
                  <span>
                    {uses.length === 1
                      ? 'This setting still uses it. It will have no model, and squash will skip reviews there until someone chooses another:'
                      : `These ${uses.length} settings still use it. They will have no model, and squash will skip reviews there until someone chooses another:`}
                  </span>
                  <span className="flex flex-col gap-0.5 text-foreground">
                    {uses.map((s) => (
                      <span key={`${s.scope}:${s.name}`} className="flex flex-wrap gap-x-2">
                        <span className={s.scope === 'team' ? '' : 'font-mono'}>
                          {s.scope === 'team' ? 'Team default' : scopeName(s)}
                        </span>
                        <span className="font-mono text-xs text-muted-foreground">{s.model}</span>
                      </span>
                    ))}
                  </span>
                </span>
              )
            }
            confirmLabel="Remove provider"
            onConfirm={() => remove.run({ data: { teamSlug, providerId: provider.id } })}
          />
        </div>
      ) : null}
    </div>
  )
}
