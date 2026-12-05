import type { ReactNode } from 'react'
import { CopyField } from '@/components/code'
import {
  APP_EVENTS,
  APP_PERMISSIONS,
  type AppPermission,
  appUrls,
  EVENT_LABELS,
  PERMISSION_LABELS,
  PERMISSION_LEVEL_LABELS,
} from '@/lib/github-app'

/**
 * Everything a GitHub App needs to work with this squash, in the order GitHub's App settings page
 * shows it. Built from the same constants as the manifest the wizard sends, so they can't drift.
 * Also the checklist for creating an App by hand.
 */
export function AppRequirements({
  baseUrl,
  webhookUrl,
  proxyUrl = '',
}: {
  baseUrl: string
  webhookUrl: string
  /** A webhook proxy the operator named: the App's webhook then points there instead. */
  proxyUrl?: string
}) {
  return (
    <div className="flex flex-col gap-5">
      <AppAddresses baseUrl={baseUrl} />

      <RequirementGroup title="Webhook">
        <Requirement label="Active">
          <Value>On</Value>
        </Requirement>
        {proxyUrl ? (
          <Requirement label="Webhook URL">
            <CopyField value={proxyUrl} />
            <Note>
              Your webhook proxy. It forwards to <code>{webhookUrl}</code>.
            </Note>
          </Requirement>
        ) : (
          <Requirement label="Webhook URL" note="Or a webhook proxy that forwards to it: enter it below.">
            <CopyField value={webhookUrl} />
          </Requirement>
        )}
        <Requirement label="Secret">
          <Value>Required</Value>
          <Note>
            A long random value, e.g. from <code>openssl rand -hex 32</code>. You enter the same one below.
          </Note>
        </Requirement>
      </RequirementGroup>

      <RequirementGroup title="Repository permissions">
        {(Object.entries(APP_PERMISSIONS) as [AppPermission, 'read' | 'write'][]).map(([key, level]) => (
          <Requirement key={key} label={PERMISSION_LABELS[key]}>
            <Value>{PERMISSION_LEVEL_LABELS[level]}</Value>
          </Requirement>
        ))}
      </RequirementGroup>

      <RequirementGroup title="Subscribe to events">
        <li className="px-3 py-2.5">
          <ul className="flex flex-wrap gap-1.5" aria-label="Events">
            {APP_EVENTS.map((event) => (
              <li key={event} className="rounded-md border bg-muted/50 px-2 py-0.5 text-sm">
                {EVENT_LABELS[event]}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-pretty text-muted-foreground">
            Some only appear once the permissions above are set.
          </p>
        </li>
      </RequirementGroup>

      <RequirementGroup title="Installation">
        <Requirement label="Where can this GitHub App be installed?">
          <Value>Your choice</Value>
          <Note>
            “Only on this account” is enough when squash reviews the account that owns the App. Choose “Any account” to
            review more than one organisation.
          </Note>
        </Requirement>
      </RequirementGroup>
    </div>
  )
}

/**
 * The "General" addresses of an App for the squash at `baseUrl`. GitHub's API can neither read nor
 * change them, so they are compared and edited by hand on the App's settings page.
 */
export function AppAddresses({ baseUrl, title = 'General' }: { baseUrl: string; title?: string }) {
  const urls = appUrls(baseUrl)
  return (
    <RequirementGroup title={title}>
      <Requirement label="Homepage URL">
        <CopyField value={urls.homepage} />
      </Requirement>
      <Requirement label="Callback URL" note="Under “Identifying and authorizing users”. squash signs people in here.">
        <CopyField value={urls.callback} />
      </Requirement>
      <Requirement label="Request user authorization (OAuth) during installation">
        <Value>Off</Value>
        <Note>When it’s on, GitHub ignores the setup URL below.</Note>
      </Requirement>
      <Requirement label="Setup URL" note="Under “Post installation”. Tick “Redirect on update” too.">
        <CopyField value={urls.setup} />
      </Requirement>
    </RequirementGroup>
  )
}

function RequirementGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2" aria-label={title}>
      <h3 className="text-sm font-medium">{title}</h3>
      <ul className="flex flex-col divide-y rounded-lg border">{children}</ul>
    </section>
  )
}

function Requirement({ label, note, children }: { label: string; note?: string; children?: ReactNode }) {
  return (
    <li className="grid gap-x-4 gap-y-1.5 px-3 py-2.5 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)] sm:items-start">
      <span className="text-sm text-pretty sm:pt-1">{label}</span>
      <div className="flex min-w-0 flex-col gap-1">
        {children}
        {note ? <Note>{note}</Note> : null}
      </div>
    </li>
  )
}

function Value({ children }: { children: ReactNode }) {
  return <span className="text-sm font-medium sm:pt-1">{children}</span>
}

function Note({ children }: { children: ReactNode }) {
  return <span className="text-xs text-pretty text-muted-foreground">{children}</span>
}
