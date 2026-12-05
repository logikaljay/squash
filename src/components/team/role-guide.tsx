import { RoleBadge } from '@/components/status'
import type { Role } from '@/lib/roles'
import { cn } from '@/lib/utils'

const ROLE_GUIDE: { role: Role; body: string }[] = [
  { role: 'member', body: 'Sees reviews, findings, rules and settings. Can leave the team.' },
  {
    role: 'admin',
    body: 'Also changes settings, models, rules and organisations, invites people and removes members.',
  },
  { role: 'owner', body: 'Also changes roles, removes admins and deletes the team. A team always keeps one.' },
]

/** The three roles, once, compactly. `current` marks the viewer's own role. */
export function RoleGuide({ current, className }: { current?: Role; className?: string }) {
  return (
    <dl
      className={cn('grid gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-3', className)}
      aria-label="What each role can do"
    >
      {ROLE_GUIDE.map((r) => (
        <div key={r.role} className="flex flex-col gap-1.5 bg-background p-4">
          <dt className="flex items-center gap-2">
            <RoleBadge role={r.role} />
            {current === r.role ? <span className="text-xs text-muted-foreground">you</span> : null}
          </dt>
          <dd className="text-pretty text-muted-foreground">{r.body}</dd>
        </div>
      ))}
    </dl>
  )
}
