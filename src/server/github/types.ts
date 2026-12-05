import type { EmitterWebhookEvent } from '@octokit/webhooks'

// Webhook payload types (from @octokit/webhooks → @octokit/openapi-webhooks-types).
// Each is the union over the event's actions; narrow with `payload.action === '…'`.

export type PullRequestEvent = EmitterWebhookEvent<'pull_request'>['payload']
export type IssueCommentEvent = EmitterWebhookEvent<'issue_comment'>['payload']
export type PullRequestReviewCommentEvent = EmitterWebhookEvent<'pull_request_review_comment'>['payload']
export type PullRequestReviewThreadEvent = EmitterWebhookEvent<'pull_request_review_thread'>['payload']
export type InstallationEvent = EmitterWebhookEvent<'installation'>['payload']
export type InstallationRepositoriesEvent = EmitterWebhookEvent<'installation_repositories'>['payload']
export type RepositoryEvent = EmitterWebhookEvent<'repository'>['payload']
