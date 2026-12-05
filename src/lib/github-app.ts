// What squash's GitHub App must look like (architecture §6). Client-safe: the setup page shows it to
// people configuring an existing App by hand, and `server/github/manifest.ts` builds the manifest for
// a new App from the same constants, so the two can never drift.

/** Repository permissions squash needs, as GitHub names them in the API. */
export const APP_PERMISSIONS = {
  pull_requests: 'write',
  contents: 'read',
  checks: 'write',
  issues: 'write',
  metadata: 'read',
} as const

export type AppPermission = keyof typeof APP_PERMISSIONS
export type PermissionLevel = 'read' | 'write' | 'admin'

/** Webhook events squash subscribes to (the `installation*` events are always on). */
export const APP_EVENTS = [
  'pull_request',
  'issue_comment',
  'pull_request_review_comment',
  'pull_request_review_thread',
  'repository',
] as const

export type AppEvent = (typeof APP_EVENTS)[number]

/** Labels as they appear on GitHub's "Permissions & events" page. */
export const PERMISSION_LABELS: Record<AppPermission, string> = {
  pull_requests: 'Pull requests',
  contents: 'Contents',
  checks: 'Checks',
  issues: 'Issues',
  metadata: 'Metadata',
}

export const PERMISSION_LEVEL_LABELS: Record<PermissionLevel, string> = {
  read: 'Read-only',
  write: 'Read and write',
  admin: 'Admin',
}

export const EVENT_LABELS: Record<AppEvent, string> = {
  pull_request: 'Pull request',
  issue_comment: 'Issue comment',
  pull_request_review_comment: 'Pull request review comment',
  pull_request_review_thread: 'Pull request review thread',
  repository: 'Repository',
}

const LEVEL_RANK: Record<string, number> = { read: 1, write: 2, admin: 3 }

/** True when `has` grants at least `needs` (`write` covers `read`). */
export function permissionSatisfies(has: string | undefined, needs: PermissionLevel): boolean {
  return (LEVEL_RANK[has ?? ''] ?? 0) >= (LEVEL_RANK[needs] ?? 0)
}

/** The addresses an App for the squash at `baseUrl` points at. */
export function appUrls(baseUrl: string) {
  return {
    /** Homepage URL. */
    homepage: baseUrl,
    /** "Callback URL" (user authorisation, i.e. sign-in). */
    callback: `${baseUrl}/api/auth/github/callback`,
    /** "Setup URL" (post installation); "Redirect on update" on. */
    setup: `${baseUrl}/api/github/installed`,
    /** Webhook URL (unless a proxy forwards to it). */
    webhook: `${baseUrl}/api/webhooks/github`,
  }
}
