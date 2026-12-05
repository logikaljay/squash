// Client-safe team roles (architecture §10).

/** Ordered from least to most privileged. */
export const ROLES = ['member', 'admin', 'owner'] as const
export type Role = (typeof ROLES)[number]

const RANK: Record<Role, number> = { member: 0, admin: 1, owner: 2 }

export function roleAtLeast(role: Role, min: Role): boolean {
  return RANK[role] >= RANK[min]
}

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && value in RANK
}

export const ROLE_LABELS: Record<Role, { label: string; description: string }> = {
  member: { label: 'Member', description: 'Can view everything in the team.' },
  admin: { label: 'Admin', description: 'Can also change settings, providers, rules, orgs and invites.' },
  owner: { label: 'Owner', description: 'Can also manage roles and delete the team.' },
}
