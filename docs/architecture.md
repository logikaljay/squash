# squash — architecture

`squash` (always lowercase) is an open-source, self-hostable AI code reviewer for GitHub pull
requests. It is a drop-in replacement for Cursor Bugbot with one big difference: **you bring
your own inference** (Claude or ChatGPT subscription, API keys, OpenRouter, or any
OpenAI-compatible endpoint).

This document is the source of truth for how the pieces fit together. If code and this
document disagree, fix one of them in the same change.

## 1. Product scope

| Capability | Behaviour |
| --- | --- |
| Sign in | GitHub only (via the squash GitHub App's OAuth client). |
| Teams | A user can create/belong to many teams. A team has members (owner / admin / member) and invites by GitHub login. |
| GitHub orgs | A team connects many GitHub accounts (orgs or personal) by installing the GitHub App. |
| Repos | Repos are synced from the installation. Each repo has a `watched` flag (default off). Only watched repos are reviewed. |
| Reviews | Agentic review of the PR diff inside a read-only checkout; inline comments, a sticky summary comment, a risk score, and a check run. |
| Settings | Layered: team default → org override → repo override (see §5). |
| Models | BYO inference "providers" per team; default model per team, overridable per org and per repo. |
| Rules | Team / org / repo rules in the UI, rule files in the repo, and optional *learned* rules suggested from PR feedback. |
| Analytics | PRs reviewed, reviews run, findings by severity, resolved findings, resolution rate, trends, top repos, token usage. |
| Commands | PR comment commands: `@squash review`, `@squash remember <fact>` (the `@` is optional). |

Non-goals for v1: GitLab/Bitbucket, autofix/pushing commits, billing, multi-node HA.

## 2. Stack

- **Runtime:** Bun (also the package manager and test runner).
- **App:** TanStack Start (React, file-based routes, server functions, server routes) built with Vite.
- **UI:** Tailwind CSS v4 + shadcn/ui, lucide icons, Recharts via shadcn charts.
- **DB:** SQLite through `bun:sqlite` + Drizzle ORM. WAL mode. Migrations run automatically at boot.
- **GitHub:** a GitHub App (webhooks + installation tokens + user OAuth) via octokit.
- **Inference:** `@anthropic-ai/sdk` for Anthropic, `openai` SDK for OpenAI / OpenRouter / OpenAI-compatible, and the official `claude` and `codex` CLIs for subscription auth.
- **Tooling:** TypeScript strict, Biome (lint + format), `bun test`, zod.
- **Deploy:** one container, one process, one volume. Docker Compose or a Kubernetes StatefulSet (replicas: 1).

Because of `bun:sqlite`, everything (dev server included) must run under the Bun runtime
(`bun --bun vite dev`).

## 3. Repository layout

```
docs/                     documentation
drizzle/                  generated SQL migrations
deploy/k8s/               Kubernetes manifests
scripts/                  seed + maintenance scripts
serve.ts                  production HTTP server (Bun.serve): static assets + the built Start handler
src/
  server.ts               custom server entry — calls boot() once, then hands off to TanStack Start
  start.ts                createStart(): AppError serialization adapter + CSRF middleware for server functions
  router.tsx
  styles/app.css          Tailwind + design tokens
  routes/                 file-based routes: pages and /api/* server routes
  components/ui/          shadcn components (generated)
  components/             app components
  lib/                    client-safe shared code (types, constants, formatting). NO server imports.
                          settings.ts, providers.ts, roles.ts, enums.ts, errors.ts, validate.ts, format.ts
  server/                 server-only code. Never imported at module scope by client code.
    env.ts                zod-validated environment
    boot.ts               idempotent boot(): migrate, recover jobs, start worker, setup token
    crypto.ts             AES-256-GCM encrypt/decrypt, HMAC signing, token hashing
    http.ts               apiHandler(): AppError → JSON error responses for /api routes
    db/                   client.ts, schema.ts, migrate.ts, ids.ts, testing.ts, fixtures.ts
    auth/                 sessions, guards, GitHub OAuth, dev login
    teams/                team creation, slugs, membership queries
    github/               app config, octokit clients, webhook router, sync, manifest flow, publishing
    settings/             layered settings resolver
    inference/            provider engines
    jobs/                 SQLite-backed job queue + in-process worker
    review/               review pipeline
    rules/                rule loading, learning, remember
    fns/                  createServerFn modules — the UI-facing API, one file per feature
```

Rules of the road:

- `src/lib/**` must stay importable from the browser. `src/server/**` is server-only.
- Client code only reaches the server through `src/server/fns/*` (server functions) or `/api/*` routes.
- **Every server function and API route authenticates and authorizes explicitly** with the guards in `src/server/auth/guards.ts`. Server functions are public HTTP endpoints; treat every input as hostile and validate with zod.
- Every query that touches tenant data is scoped by `teamId` derived from the guard, never from client input alone.
- Expected failures are `AppError`s (`src/lib/errors.ts`) with a `code`: `UNAUTHENTICATED`, `FORBIDDEN`,
  `NOT_FOUND`, `BAD_REQUEST`, `CONFLICT`, `RATE_LIMITED`, `INTERNAL`. Guards throw them; server functions
  just let them propagate (a serialization adapter in `src/start.ts` delivers a real `AppError` to the
  client); `/api` routes wrap handlers in `apiHandler()` to get `{ error: { code, message } }` with the
  matching HTTP status. Non-members of a team always get `NOT_FOUND`, never `FORBIDDEN`.
- Server function inputs use `.validator(input(schema))` (`src/lib/validate.ts`) so a zod failure becomes
  `AppError('BAD_REQUEST')` with a readable message. `fns/*` files contain only `createServerFn`
  exports; logic lives in the feature directory (`server/teams/service.ts`, …).
- Server functions are additionally protected by TanStack Start's CSRF middleware (`src/start.ts`):
  `Sec-Fetch-Site` must be `same-origin` when the browser sends it; otherwise the `Origin` (or, without
  one, the `Referer`'s origin) must be the public `SQUASH_URL` origin or the origin the request was
  addressed to; a request with none of the three is refused. Accepting `SQUASH_URL` is what makes it
  work behind a TLS-terminating proxy, where the server sees `http://<internal>:3000`.

## 4. Data model

SQLite, text primary keys (`newId('prefix')` → `prefix_<nanoid>`), timestamps as integer
milliseconds (`timestamp_ms`). Booleans as integers. JSON as text with `$type<>()`.

| Table | Columns (✱ = nullable) |
| --- | --- |
| `users` | id, githubId (unique), login, name✱, email✱, avatarUrl✱, createdAt, lastLoginAt |
| `sessions` | id (sha256 of the cookie token), userId, expiresAt, createdAt, ghAccessTokenEnc✱, ghRefreshTokenEnc✱, ghTokenExpiresAt✱ |
| `teams` | id, slug (unique), name, createdById✱, createdAt |
| `team_members` | teamId, userId, role (`owner`\|`admin`\|`member`), createdAt — PK (teamId, userId) |
| `team_invites` | id, teamId, githubLogin (lowercase), role, invitedById✱, createdAt, acceptedAt✱, revokedAt✱ — unique (teamId, githubLogin) |
| `orgs` | id, teamId✱ (null until claimed by a team), installationId (unique), accountId, accountLogin, accountType (`Organization`\|`User`), avatarUrl✱, repositorySelection (`all`\|`selected`), suspendedAt✱, removedAt✱, createdAt |
| `repos` | id, orgId, githubId (unique), name, fullName, private, defaultBranch, archived, watched (default false), removedAt✱, createdAt |
| `providers` | id, teamId, kind, label, credentialsEnc, baseUrl✱, lastTestedAt✱, lastTestOk✱, lastTestError✱, createdById✱, createdAt |
| `settings` | id, teamId, scope (`team`\|`org`\|`repo`), scopeId, triggerMode✱, reviewDrafts✱, prSummary✱, riskScore✱, incremental✱, learnRules✱, providerId✱, model✱, updatedById✱, updatedAt — unique (scope, scopeId) |
| `rules` | id, teamId, scope (`team`\|`org`\|`repo`), scopeId, name, content, pathGlobs (json string[]), source (`manual`\|`learned`\|`remember`), status (`active`\|`suggested`\|`disabled`\|`dismissed`), evidence✱ (json), createdById✱, createdAt, updatedAt |
| `pull_requests` | id, teamId, repoId, number, githubId, title, body✱, authorLogin, authorAvatarUrl✱, state (`open`\|`closed`\|`merged`), draft, baseRef, headRef, headSha, isFork, lastReviewedSha✱, summaryCommentId✱, riskScore✱, createdAt, updatedAt, closedAt✱, mergedAt✱ — unique (repoId, number) |
| `reviews` | id, teamId, repoId, pullRequestId, trigger (`opened`\|`push`\|`ready_for_review`\|`manual`), requestedBy✱, status (`queued`\|`running`\|`completed`\|`failed`\|`skipped`\|`superseded`), skipReason✱ (`SKIP_REASONS`: `no_model`\|`diff_too_large`\|`no_changes`\|`cancelled`\|`pr_closed`\|`repo_unavailable`), mode✱ (`full`\|`incremental`), baseSha✱, headSha, providerId✱, providerKind✱, model✱, summary✱, riskScore✱, riskRationale✱, findingsCount (default 0), inputTokens✱, outputTokens✱, costUsd✱, durationMs✱, error✱ (failure reason; on a `completed` review in parts, its "Partly reviewed: …" note, §9.3a), checkRunId✱, githubReviewId✱, createdAt, startedAt✱, finishedAt✱ |
| `findings` | id, teamId, repoId, pullRequestId, reviewId, fingerprint, path, startLine✱, line, side (`LEFT`\|`RIGHT`), severity (`critical`\|`high`\|`medium`\|`low`), category, title, body, suggestion✱, ruleId✱, status (`open`\|`resolved`\|`dismissed`), resolution✱ (`fixed`\|`thread_resolved`\|`reaction`), resolvedAt✱, resolvedInReviewId✱, githubCommentId✱, githubThreadId✱, reactionsUp (default 0), reactionsDown (default 0), createdAt |
| `jobs` | id, kind, payload (json), status (`queued`\|`running`\|`done`\|`failed`), dedupeKey✱, attempts, maxAttempts, runAt, lockedAt✱, lockedBy✱, lastError✱, createdAt, finishedAt✱ |
| `webhook_deliveries` | id (GitHub delivery GUID), event, action✱, installationId✱, status (`processing`\|`processed`\|`ignored`\|`error`), error✱, receivedAt |
| `app_config` | key, valueEnc, updatedAt — the instance-level key/value store, every value encrypted (`instance/store.ts`): `github_app` (credentials), `github_app_identity` (`{ appId, slug, name }` of the App the data belongs to), `github_webhook_proxy` (`{ url }`), `github_webhook_secret_rotation` (`{ pending?, previous? }`), `instance_admins` (`{ userIds }`). Instance-level facts go here, not in new columns |

Indexes: every foreign key, plus `reviews(teamId, createdAt)`, `findings(teamId, createdAt)`,
`findings(teamId, resolvedAt)`, `pull_requests(teamId, mergedAt)` (the analytics cohorts),
`findings(pullRequestId, status)`, `jobs(status, runAt)`, a partial unique index on `jobs(dedupeKey)`
where `status = 'queued'`, and `lower(login)` / `lower(accountLogin)` / `lower(fullName)` for
case-insensitive lookups, `orgs(accountId)`, and `repos(orgId, lower(name), id)` for keyset-paginated repo lists.

Deleting a team cascades to everything it owns; orgs are detached (teamId → null), not deleted.
Deleting a user cascades to their sessions and memberships; "created/invited/updated by" columns are
set to null. `settings.providerId` and `reviews.providerId` deliberately have **no** foreign key: a
deleted provider must stay visible so settings resolve to "no model" (§5) and review history keeps
its provider id.

The schema lives in `src/server/db/schema.ts` (enum values come from `src/lib/enums.ts`). Tests build
their database from the live schema objects, so additive schema edits work in tests before
`bun run db:generate` has been run.

## 5. Settings

```ts
// src/lib/settings.ts
export type TriggerMode = 'every_push' | 'once_per_pr' | 'manual'

export interface ReviewSettings {
  triggerMode: TriggerMode      // every push | once per PR | manual only (`@squash review`)
  reviewDrafts: boolean         // automatically review draft PRs
  prSummary: boolean            // post/refresh the PR summary
  riskScore: boolean            // post the PR risk score
  incremental: boolean          // review only changes since the previous squash review
  learnRules: boolean           // suggest learned rules when PRs close
  model: { providerId: string; model: string } | null
}

export const DEFAULT_SETTINGS: ReviewSettings = {
  triggerMode: 'every_push', reviewDrafts: false, prSummary: true,
  riskScore: true, incremental: true, learnRules: false, model: null,
}

export type SettingSource = 'default' | 'team' | 'org' | 'repo'
export type ResolvedSettings = { [K in keyof ReviewSettings]: { value: ReviewSettings[K]; source: SettingSource } }
```

Resolution is per key: `repo ?? org ?? team ?? DEFAULT_SETTINGS`. A null column means
"inherit". `providerId` + `model` are one key (`model`) and are always set or cleared together.
`src/server/settings/resolve.ts` exposes `resolveSettings(repoId)`, `resolveSettingsForScope(scope, scopeId)`
(what a scope would inherit — used by the UI to render "Inherited from team" hints) and
`flatten(resolved): ReviewSettings`, plus `getScopeOverrides(scope, scopeId)` (what a scope sets
itself) and `writeSettingsOverrides({ teamId, scope, scopeId, patch })` (`null` in the patch clears a
key back to "inherit"). The pure layering (`resolveLayers`, `flatten`) lives in `src/lib/settings.ts`
so the UI can preview changes.

A `model` whose provider has since been deleted (or belongs to another team) resolves to
`null` ("no model") with the source of the layer that set it. It does **not** fall through to a
parent layer's model: silently switching to a different, billable model would be worse than
asking the user to pick one. A row with only one of `providerId`/`model` set counts as "inherit".

Trigger semantics:

| Mode | Automatic review happens on |
| --- | --- |
| `every_push` | PR opened, reopened, marked ready for review, and every push (`synchronize`). |
| `once_per_pr` | The first qualifying event only (no completed/queued/running review exists yet for the PR). |
| `manual` | Never. |

`@squash review` always works regardless of mode or draft state. Drafts are skipped by automatic
triggers unless `reviewDrafts` is on; `ready_for_review` then triggers the review.

**Large PRs wait for a request** (`review/large.ts`, instance-wide `SQUASH_REVIEW_LARGE_PRS`, default
`request`; `auto` restores automatic reviews of them). A PR whose whole reviewable diff plans to more than one
part (§9.3a) is not reviewed by automatic triggers (`opened`, `reopened`, `ready_for_review`, `synchronize`),
in every mode, however small the push; `@squash review` / "Review now" always reviews it (up to
`SQUASH_REVIEW_MAX_LINES_MANUAL`), incrementally when `incremental` is on and it was reviewed before. The
webhook handler cannot know the size (it needs the diff, and handlers do DB + enqueue only), so the trigger
matrix still queues the review and the `review.run` job decides after the fetch and diff, before any review call
(§9.3a; the first look, §9.3b, is the one model call a held-back PR gets); the PR follows the rule again at every
trigger as it grows or shrinks.
Automatic reviews on **public** repos only run for PR authors with association
`OWNER`, `MEMBER` or `COLLABORATOR` (it is your inference bill); anyone else needs a maintainer
to comment `@squash review`. Commands are only honoured from `OWNER` / `MEMBER` / `COLLABORATOR`.

The whole matrix is one pure function, `decideReview()` in `review/trigger.ts` (exhaustively tested).
Refinements:

- Closed/merged PRs are never reviewed, not even by `@squash review` (squash replies saying so).
- `every_push` does not re-review a head it already completed (e.g. *reopened* at the same commit).
- A queued/running review of the **same** head absorbs duplicates (racing deliveries, a second
  `@squash review`). `@squash review` on a head whose pending review is automatic makes that one
  explicit instead (`upgrade` → `upgradeToManual`), so it is not held back as a large PR; the job
  re-reads the trigger before holding back. A push replaces queued/running reviews of **older** heads — and
  the replacement keeps their trigger/requester whatever the mode, so a pending manual or once-per-PR
  review is not lost to a push. The exception is a review in parts that is **running** (marked in-process
  once its parts are planned, `PendingReview.large`): a push never aborts, supersedes or carries it
  (`TriggerDecision.alongside`); the push's own review is queued beside it (dedupe key
  `pr:<id>:alongside`) and held back (`large_review_running`). Only an explicit request, a cancel, the PR
  closing or shutdown stop it. A queued large review has spent nothing and follows the head as before.
- **Skip visibility.** Policy skips are silent and create no `reviews` row: PR not open, `manual`
  mode, draft, already reviewed, already pending, untrusted author on a public repo. Skips a user
  would wonder about and can act on get a `skipped` row with a `skipReason`: `no_model` (decided at
  event time, only when a review would otherwise run; repeated ones on a PR refresh the latest row
  instead of piling up), `large_pr` / `large_review_running` (held back, decided in the job; one row
  per PR, refreshed, `reviews.error` holds a plain note on the size), `diff_too_large`, `no_changes`
  (only lockfiles/generated files, or a push that only merged the base branch), `cancelled`,
  `pr_closed`, `repo_unavailable`. Provider and other
  failures are `failed` with `error`.
- The author-association rule uses `pull_request.author_association` as GitHub reports it. GitHub
  reports org members with *private* membership as `CONTRIBUTOR`, so on public repos they need a
  `@squash review` (or public membership).

## 6. GitHub integration

One GitHub App provides sign-in, installation access and webhooks.

- **Config:** `src/server/github/config.ts` → `getGitHubAppConfig()` reads `GITHUB_APP_*` env vars
  first, otherwise the encrypted `app_config` row written by first-run setup (either path). `null` means
  "not configured" and the UI sends everyone to `/setup`.
- **First-run setup (`/setup`):** a choice between **Create a new GitHub App** (the wizard: the GitHub
  App **manifest flow**, so a self-hoster gets a correctly configured App in two clicks; recommended)
  and **Use an existing GitHub App** (the operator enters an App's credentials; below). Both are
  protected by a one-time setup token printed to the server log at boot while unconfigured (`boot.ts`:
  only its hash is kept, in memory; a restart prints a new one; `verifySetupToken(token)`,
  `clearSetupToken()`), refused once configured (`CONFLICT`, including env config), and end with the
  same `saveAppConnection(config, { proxy })` (`github/connection.ts`: saves the credentials, remembers
  the webhook proxy, and applies an App switch if the data belonged to another App) + `clearSetupToken` + first-user cookie (`firstUserClaim(token)` in
  `manifest.ts`) and `/?setup=done`. `/setup?app=existing` preselects the second path. What an App
  must look like (`APP_PERMISSIONS`, `APP_EVENTS`, labels, `appUrls(base)`) lives in the client-safe
  `src/lib/github-app.ts`; the manifest and the setup page's checklist are both built from it.
- **Permissions:** `pull_requests: write`, `contents: read`, `checks: write`, `issues: write`, `metadata: read`.
  **Events:** `pull_request`, `issue_comment`, `pull_request_review_comment`,
  `pull_request_review_thread`, `repository` (+ the always-on `installation*` events). Review bodies
  (for learned rules) are read through the API when a PR closes, so `pull_request_review` is not
  subscribed; an App created before that change may still send it, and it is acknowledged as `ignored`.
  Implementation (`github/manifest.ts`): `startSetup` checks the token, refuses once configured, and
  returns `{ action, manifest, warnings }`; the browser POSTs a form field `manifest` to `action`
  (`<GITHUB_URL>/settings/apps/new?state=…` or `/organizations/<org>/settings/apps/new?state=…`). It
  also sets an HttpOnly `squash_setup` cookie (path `/api/setup`, 1 h) holding the encrypted setup token
  + a nonce; the signed `state` carries the nonce. `GET /api/setup/callback?code&state` requires state ↔
  cookie, re-verifies the setup token (a restart invalidates in-flight setups), converts the code with
  `POST <api>/app-manifests/{code}/conversions`, calls `saveGitHubAppConfig` and `clearSetupToken`, and
  redirects to `/?setup=done` (failures: `/setup?error=setup_state_invalid|setup_token_invalid|already_configured|missing_code|conversion_failed`).
  Manifest: `url` = `SQUASH_URL`, `hook_attributes.url` = `${SQUASH_URL}/api/webhooks/github` (or the
  proxy URL), always `active` (GitHub only issues a webhook secret for an active hook);
  `redirect_url` `/api/setup/callback`; `callback_urls` `[/api/auth/github/callback]`; `setup_url`
  `/api/github/installed` with `setup_on_update: true`; `request_oauth_on_install: false` (it would
  disable `setup_url`). For a localhost/private `SQUASH_URL` without a proxy the wizard gets a warning:
  sign-in and installs work, webhooks can't arrive until the App's webhook URL points somewhere public.
- **Existing App** (`github/existing-app.ts`, server fn `connectExistingApp` in `fns/setup.ts`):
  input App ID, client ID, client secret, private key (PEM, pasted or read from the `.pem` in the
  browser), webhook secret, plus optional `webhookProxyUrl` (the App's webhook is then expected at
  the proxy, not at this instance) and `updateWebhook` (opt-in, default off: after the checks pass
  and the gate is re-checked, `PATCH <api>/app/hook/config` sets `url` to the expected URL,
  `content_type: json`, `insecure_ssl: 0` and `secret` to the entered webhook secret; on success the
  webhook warnings it resolves are dropped, on failure a warning says what to set by hand and the App
  is still saved; an App shared with another squash would lose its events, hence opt-in);
  slug/name/URL come from GitHub. `connectExistingApp(args, deps)` checks the
  setup token (`FORBIDDEN`) and config (`CONFLICT`), runs `verifyExistingApp`, re-checks both, saves and
  returns `{ ok: true, app, warnings, webhook: { url, set }, cookie }` (the server fn sets the `squash_claim` cookie; the page
  then goes to `/?setup=done`) or `{ ok: false, problems: { fields, message }[] }` (nothing saved).
  `verifyExistingApp` (no DB writes; `deps.fetch` injectable): parses the key locally (RSA private,
  unencrypted), signs an App JWT (`@octokit/auth-app`, PKCS#1 → PKCS#8) and calls `GET <api>/app`
  (401/404 → App ID + key rejected; id/slug/html_url, `client_id`, `permissions`, `events`,
  `owner` for the settings link) and `GET <api>/app/hook/config` (`url`, `content_type`,
  `insecure_ssl`, `secret` masked), and checks the client secret by `POST <web>/login/oauth/access_token`
  with a random code: `incorrect_client_credentials` → blocked, `bad_verification_code` → not rejected
  (GitHub doesn't document the check order, so a right secret is only proven by the first sign-in).
  **Blocks:** bad/missing fields, unusable key, App ID + key rejected, client ID of another App, client
  secret rejected, GitHub unreachable / non-2xx / incomplete. **Warns (saves):** permissions below
  `APP_PERMISSIONS`, events missing from `APP_EVENTS`, webhook URL empty / elsewhere / unreachable
  localhost, no webhook (404), no secret, `form` content type, SSL verification off, unreadable hook
  config, client secret not testable. **Never verifiable:** the webhook secret's value, the callback
  and setup URLs. Secrets never appear in problems, warnings, logs or URLs.
- **Managing the connection** (`/instance/github`; logic `github/manage.ts`, state `github/connection.ts`,
  server fns `fns/github-connection.ts`): instance admins only (§12, `instance/admins.ts`); every
  function takes the user and calls `requireInstanceAdminUser` first. All GitHub calls are as the App
  (JWT) through `github/app-api.ts` (plain injectable fetch, 10 s timeout): `GET /app`,
  `GET|PATCH /app/hook/config`, `GET /app/hook/deliveries?per_page=20` (newest first: `id`,
  `delivered_at`, `status`, `status_code`, `event`, `action`, `redelivery`), and the client-secret probe.
  - `getConnectionOverview` (no GitHub calls): App, source (`env`|`database`), this server's webhook,
    callback and setup URLs, the remembered proxy and expected webhook URL, what squash received
    (`webhook_deliveries`), what a switch would affect, the admins. `{ configured: false }` → the page
    redirects to `/setup`.
  - `checkConnection`: checks with `group` (credentials, permissions, webhook, deliveries), `status`
    (`ok`|`warning`|`error`|`unknown`), plain-words `detail` and a `fix` (`webhook_address`,
    `rotate_secret`, `credentials`, `app_settings`). Rejected App credentials stop the rest (`unknown`).
    The latest GitHub delivery is diagnosed by status code (401 secret mismatch, 404/405 wrong address,
    0/5xx unreachable, 503 no App at the time); with a proxy, a GitHub success newer than squash's last
    receipt means the forwarder is down.
  - `setWebhookAddress({ target: 'server'|'proxy', proxyUrl })`: `PATCH /app/hook/config` with url, JSON,
    `insecure_ssl: 0` and squash's own webhook secret; on 2xx remembers/forgets the proxy and settles an
    undecided rotation; failures are `{ ok: false, message }` and change nothing. Works for env Apps.
  - `rotateWebhookSecret` (database Apps only): new random secret saved as `pending` (accepted by the
    receiver) → `PATCH` the secret only → save it as the App's secret and keep the old one accepted for
    10 min (`previous`). GitHub refuses → pending dropped (`unchanged`); no answer → both stay accepted
    (`unknown`); save fails → `github_only`. `acceptedWebhookSecrets()` (`github/webhook-secret.ts`)
    is what `handleGitHubWebhook` verifies against.
  - `reconnectApp` (database Apps only): `verifyExistingApp` (expected webhook = remembered proxy), then
    for a different App ID returns `{ ok: false, problems: [], confirm: { from, to, impact } }` and saves
    nothing until called again with `confirmSwitch`; optional `updateWebhook` as in setup.
  - `removeConnection({ confirm: slug })` (database Apps only): records the identity, deletes the
    credentials and rotation state, resets clients, and returns `/setup?token=…` from a fresh
    `issueSetupToken()` (also logged) for this admin. Orgs, sessions and history are untouched.
  - **App switch** (`adoptApp`, used by setup, `reconnectApp` and boot for env Apps): compared with
    `github_app_identity` (falling back to the saved credentials). Same App ID: nothing changes. A
    different one: every non-removed org is `markInstallationRemoved` (team, watched flags, settings,
    history kept; repos move to the new App's installations via sync's reinstall rule), every session's
    GitHub tokens are cleared (still signed in; `currentUserAccessToken()` → `null` → re-auth), and
    `installation.sync` is queued for every org a team claimed, so switching back revives them.
  - The callback and setup URLs can't be read or set through GitHub's API; the page only lists them.
- **Sign in:** `/api/auth/github?redirect=/path` → GitHub → `/api/auth/github/callback`. `state` is
  HMAC-signed, expires after 10 min, carries the (re-validated, same-origin, relative) redirect and the
  SHA-256 of a nonce kept in an HttpOnly `squash_oauth` cookie (path `/api/auth/github`); the nonce is
  also the PKCE verifier. The callback exchanges the code, fetches `GET /user`, applies
  `SQUASH_SIGNUPS` (`invite`: the first user — only with the one-time *first-user token*, see below —,
  existing users by `githubId`, or a login with a pending invite), upserts `users` by `githubId`, accepts every pending invite for the login (case-insensitive),
  and stores the user access/refresh tokens encrypted on the session. Failures redirect to
  `/?error=oauth_denied|oauth_state_invalid|oauth_failed|signup_closed|first_user_token_required`; an
  unconfigured App → `/setup`.
  **First user** (`auth/first-user.ts`, `invite` mode only): while no user exists, the first sign-in
  must present a one-time token that only someone who can read the server log has, so a stranger
  cannot win the race to own a fresh internet-facing instance. Unconfigured instance: the wizard's
  setup token is also the first-user token, and `/api/setup/callback` puts it in an HttpOnly
  `squash_claim` cookie (path `/api/auth/github`, 1 h), so the browser that ran the wizard just signs
  in. Configured (env `GITHUB_APP_*`, or a restart after the wizard) with no users: boot logs
  `<SQUASH_URL>/api/auth/github?claim=<token>`; `?claim=` sets the same cookie. Only the hash is
  kept, in memory; a restart prints a new token; it is cleared once the first user exists.
  `auth/github-oauth.ts` → `getUserAccessToken(session)` / `currentUserAccessToken()` returns a valid
  user token, refreshing (once, even under concurrency) when expired; `null` means "sign in again".
  `POST /api/auth/logout` (HTML form) deletes the session and redirects to `/`; cross-site posts are ignored.
  Sessions are opaque random
  tokens in an `HttpOnly; SameSite=Lax; Secure` cookie (`squash_session`; `Secure` when `SQUASH_URL`
  is https); only the SHA-256 is stored. Sessions last 30 days and slide forward once half used.
- **Dev login:** `GET /api/auth/dev-login?login=<github login>[&redirect=/path]` finds or creates that
  user (synthetic negative `githubId`) and signs in. Only when `SQUASH_DEV_AUTH=1` and the process is
  not production — a `vite build` bundle always counts as production, whatever `NODE_ENV` says.
- **Connecting an org:** `/api/github/install?team=<slug>` redirects to the App's install page with a
  signed `state`. GitHub returns to `/api/github/installed`; squash verifies with the *user's* token
  (`GET /user/installations`) that this user can really see the installation before linking it to the team.
  Implementation (`github/install.ts`): the install `state` is signed `{ teamId, userId }` (1 h) and only
  valid for the same signed-in user, who must still be an admin. The `orgs` row is upserted in one
  transaction: insert if missing, claim if `teamId` is null (the `installation` webhook may have created
  it first), refuse if another team holds it; then `installation.sync` is enqueued
  (`dedupeKey: installation.sync:<id>`). **`syncInstallation` must never overwrite `orgs.teamId`.**
  An installation on a *personal* account can only be linked (or listed as claimable) by that account
  itself: GitHub shows it to every collaborator on one of its repos.
  Outcomes: `/t/<slug>/orgs?connected=<login>`, `?pending=request` (`setup_action=request`, awaiting an
  org owner), or `?error=forbidden|missing_installation|installation_not_visible|installation_linked_elsewhere|github_reauth_required|github_unavailable`;
  `/?error=install_state_invalid|team_not_found`. Not signed in → `/api/auth/github?redirect=<same URL>`.
  Installs started on github.com (no `state`): already linked to one of the user's teams → back there
  (re-sync); exactly one admin team → verified and linked to it; none → `/onboarding?installation_id=<id>`;
  several → `/t/<first>/orgs?claim=<id>`, where the UI calls `linkInstallation` (`fns/orgs.ts`, logic in
  `orgs/installations.ts`; `listUnlinkedInstallations` lists what the user can see and nobody has
  linked). A missing or expired GitHub user token is a `reauth` result (`{ status: 'reauth' }` /
  `{ ok: false, error: 'reauth' }`), never `UNAUTHENTICATED` (which means "no squash session").
  Onboarding's `?installation_id=` uses the same pair.
- **Webhooks:** `POST /api/webhooks/github`. Verify `X-Hub-Signature-256` against the raw body
  (constant-time), dedupe on `X-GitHub-Delivery` via `webhook_deliveries`, respond fast, and do slow
  work in jobs.
  Implementation (`github/webhook.ts` → `handleGitHubWebhook(request)`, routing in
  `github/webhook-events.ts`): body capped at 25 MB (413); no/invalid signature → 401 and nothing is
  recorded; App not configured → 503; bad delivery id / event name / non-object JSON → 400. A delivery
  is claimed as `processing` before it runs: one already `processed`/`ignored` (or `processing` for
  < 5 min) is answered `200 { ok, duplicate: true }` and not re-run; an `error` (or stale claim) runs
  again. Outcome → `200 { ok, status: 'processed'|'ignored' }`; a throwing handler is logged, stored in
  `webhook_deliveries.error` and answered `500 { ok: false, error: 'Webhook processing failed.' }` (no
  details); work still running after 8 s is answered `202` and recorded when it finishes. Deliveries
  older than 30 days are pruned (at most hourly).
  Routing: `installation` (`created` → org + repo stubs inline, then a sync job; `deleted` → org + repos
  `removedAt`; `suspend`/`unsuspend` → `suspendedAt` (+ sync); `new_permissions_accepted` → sync),
  `installation_repositories` (added → upsert, removed → `removedAt`; then a sync debounced 5 s),
  `repository` (renamed/edited/archived/unarchived/privatized/publicized → refresh the row; `created`
  only for `repository_selection = all`; `deleted` → `removedAt`; `transferred` → kept if the new owner
  is this installation's account, else `removedAt`, plus a sync). `pull_request`, `issue_comment`,
  `pull_request_review_comment`, `pull_request_review_thread` → the `review/events.ts` handlers, awaited
  inline (keep them fast: DB + enqueue). Everything else (`ping`, `pull_request_review`, …) → `ignored`.
  A late event never resurrects an uninstalled org.
- **Sync** (`github/sync.ts`): `syncInstallation(id)` reads `GET /app/installations/{id}` (404 → org and
  repos marked removed), upserts the org, and — unless suspended — pages `GET /installation/repositories`
  (100/page), upserting every repo and marking `removedAt` on repos it knew before paging that are no
  longer listed (a failed page changes nothing). Calls for the same installation are serialized
  in-process; webhooks and syncs share the upsert helpers and converge via the follow-up sync.
  Invariants: `orgs.teamId` is never written by sync/webhooks; `repos.watched` is never set to true,
  and is reset to false only when a repo moves to an org of a different (or no) team (transfers must
  not spend another team's inference). Rows are never deleted. A **reinstall** gets a new installation
  id and therefore a new, unclaimed org row; the old removed row keeps its team/settings/history and its
  repos move to the new row (same repo ids) — unwatched unless the same team claimed the new row first.
  Enqueue with `enqueueInstallationSync(id, delayMs?)` (dedupe key
  `installation.sync:<id>`); the job handler fails permanently when the App is not configured or its
  credentials are rejected.
- **Clients** (`github/client.ts`): App JWT via `@octokit/auth-app` (PKCS#1 keys converted to PKCS#8).
  Installation tokens live in a process-wide cache keyed by API host + App id + key hash, re-minted
  5 min before expiry, concurrent callers share one mint; `installationOctokit` re-mints and retries
  once on a 401. Typed errors: `GitHubAppNotConfiguredError`, `GitHubAppAuthError` (GitHub rejected
  the App JWT / unparseable key), `InstallationGoneError` (404), `InstallationSuspendedError` (403
  suspended). Rate limits: octokit's throttling retries primary/secondary limits at most twice and only
  when the wait is ≤ 60 s (otherwise the call fails and the job's backoff takes over); 5xx/network errors
  get octokit's 3 retries. Tests use `github/testing.ts` (`setupFakeGitHub()`, a fake GitHub reached
  through `setGitHubTestOverrides({ fetch })` — no network).
- **Orgs API** (`orgs/service.ts`, `fns/orgs.ts`, schemas in `orgs/schemas.ts`): member reads, admin
  writes, all scoped by the guard's `team.id`; other teams' orgs/repos are `NOT_FOUND`. Repo lists are
  keyset-paginated on `(lower(name), id)` (index `repos_org_id_name_idx`). "Disconnect" detaches the
  org (`teamId` → null) and unwatches its repos; it cannot uninstall the App and returns the GitHub
  installation settings URL instead. Org/repo-scoped `settings` and `rules` rows are left in place.
- **GitHub Enterprise Server:** `GITHUB_URL` switches web/API base URLs. Best effort.

### Internal contracts

```ts
// src/server/github/types.ts — webhook payload types from @octokit/webhooks
export type PullRequestEvent = EmitterWebhookEvent<'pull_request'>['payload']   // etc.

// src/server/github/config.ts
export interface GitHubAppConfig {
  appId: number; slug: string; name: string; htmlUrl: string
  clientId: string; clientSecret: string; privateKey: string; webhookSecret: string
}
export function getGitHubAppConfig(): Promise<GitHubAppConfig | null>
export function saveGitHubAppConfig(config: GitHubAppConfig): Promise<void>
export function githubUrls(): { web: string; api: string; graphql: string }

// src/server/github/existing-app.ts — "Use an existing GitHub App"
export function verifyExistingApp(input: ExistingAppInput, deps?: { fetch?; env? }): Promise<
  { ok: false; problems: ExistingAppProblem[] }
  | { ok: true; config: GitHubAppConfig; warnings: string[]; settingsUrl: string; webhook: { expectedUrl: string; fixable: string[]; jwt: string } }>
export function connectExistingApp(args: ExistingAppInput & { token: string }, deps?): Promise<ConnectExistingAppResult>

// src/server/github/client.ts
export function appOctokit(): Promise<Octokit>                                  // authenticated as the App (JWT)
export function installationOctokit(installationId: number): Promise<Octokit>   // cached installation token
export function installationToken(installationId: number): Promise<string>      // for git over HTTPS
export function userOctokit(accessToken: string): Octokit

// also: GitHubAppNotConfiguredError, GitHubAppAuthError, InstallationGoneError, InstallationSuspendedError,
//       invalidateInstallationToken(id, token?), isRequestError(e, ...statuses)

// src/server/github/sync.ts
export function syncInstallation(installationId: number): Promise<void>         // upsert org + repos
export function enqueueInstallationSync(installationId: number, delayMs?: number): Promise<string>

// src/server/github/webhook.ts
export function handleGitHubWebhook(request: Request): Promise<Response>        // the whole receiver

// src/server/github/context.ts — the one place that turns a repo into "how do I call GitHub for it"
export interface RepoContext { repo: Repo; org: Org; teamId: string | null; installationId: number; owner: string; name: string }
export function repoContext(repoId: string): RepoContext | null
export function repoContextByGithubId(githubRepoId: number): RepoContext | null

// src/server/review/events.ts — called by the webhook router, must never throw for "not ours" events
export function handlePullRequestEvent(payload: PullRequestEvent): Promise<void>
export function handleIssueCommentEvent(payload: IssueCommentEvent): Promise<void>
export function handleReviewCommentEvent(payload: PullRequestReviewCommentEvent): Promise<void>
export function handleReviewThreadEvent(payload: PullRequestReviewThreadEvent): Promise<void>
```

## 7. Jobs

`src/server/jobs` is a small SQLite queue: `enqueue(kind, payload, { dedupeKey?, runAt?, maxAttempts? })`,
`registerHandler(kind, fn)`, `startWorker()`. The worker runs in-process (started by `boot()`),
claims jobs atomically, retries with exponential backoff, and re-queues jobs left `running` by a
crashed process. `SQUASH_WORKER=off` disables it; `SQUASH_REVIEW_CONCURRENCY` (default 2) bounds parallelism.

- Kinds and payload types are declared once in `jobs/types.ts` (`JobPayloads`). Each owner registers its
  handler from its own module (`review/jobs.ts`, `github/jobs.ts`, `rules/jobs.ts`), all called by
  `jobs/registry.ts` at boot. A kind without a handler simply stays queued.
- The worker's state is one per process (on `globalThis`); the code it runs is bound once per copy of
  the server code. Production has one copy. The dev server makes a new one on every reload and on
  every in-process restart, so `boot()` re-registers the handlers and `startWorker()` takes the loop
  over each time; a job already running finishes on the copy that started it. This is why job code
  never uses a lazy `import()`: after a dev-server restart it fails on the old copy.
- Concurrency is per kind: `review.run` ≤ `SQUASH_REVIEW_CONCURRENCY`, every other kind ≤ 4.
- **Long lane.** A handler that turns out to be long (a review in parts, §9.3a) calls
  `ctx.enterLongLane({ signal?, onWait? })`. A kind's long jobs may hold all but one of its slots
  (`longLimitFor` = max(1, limit − 1)), so a long review never leaves the short ones waiting: with the
  default 2, one large review runs at a time and one slot is always left for everything else. When that
  share is full the job hands its slot back (a new job may take it), `onWait` runs, and the promise
  resolves when its turn comes: waiting long jobs go oldest first, before any new claim. It rejects if
  the job's signal or `signal` aborts meanwhile. State is in-process; a restart re-queues the job.
- `dedupeKey`: while a job with that key is still **queued**, `enqueue` replaces its payload/runAt/
  maxAttempts (and resets attempts) instead of adding a second job. A running job is untouched; the
  new job queues behind it.
- A handler can choose its retry delay by throwing `RetryJobError(message, { delayMs })` (clamped to
  1 s – 1 h; still counts as an attempt). `withRetryAfter(error)` wraps an error that carries
  `retryAfterMs` (a rate-limited `InferenceError`); `review.run` and `pr.learn` use it, so a provider's
  `Retry-After` decides when the job runs again.
- Retries: default `maxAttempts` 5, backoff 5 s · 2^(attempt−1) capped at 10 min, ±20 % jitter.
  Throw `PermanentJobError` to fail without retrying. Handlers get `{ job, attempt, signal }`.
- Shutdown (SIGTERM/SIGINT): stop claiming, wait up to 25 s for in-flight jobs, then abort them and put
  them back in the queue without counting the attempt. Done/failed jobs are pruned after 14 days.

| Kind | Payload | Owner |
| --- | --- | --- |
| `review.run` | `{ reviewId }` | review |
| `installation.sync` | `{ installationId }` | github |
| `pr.learn` | `{ pullRequestId }` | rules |
| `review.pr_closed` | `{ pullRequestId }` | review — sync reactions, then `enqueueLearning` |

## 8. Inference (BYO)

```ts
// src/lib/providers.ts (client-safe)
export type ProviderKind =
  | 'anthropic'          // Anthropic API key
  | 'openai'             // OpenAI API key
  | 'openrouter'         // OpenRouter API key
  | 'openai_compatible'  // any OpenAI-compatible base URL (+ optional key)
  | 'claude_code'        // Claude subscription via the `claude` CLI + `claude setup-token`
  | 'codex'              // ChatGPT subscription via the `codex` CLI + auth.json
  | 'mock'               // deterministic fake, dev/test only

// src/server/inference/index.ts
export interface ModelInfo {
  id: string; name: string; contextWindow?: number
  pricing?: { input: number; output: number }   // USD per token, only when the provider's list reports it (OpenRouter)
}
export interface AgentRequest<T> {
  model: string
  system: string | ((caps: { workspaceTools: boolean }) => string)   // see "System prompt" below
  prompt: string
  schema: z.ZodType<T>          // the final answer must validate against this
  workspaceDir?: string         // read-only checkout the agent may explore
  maxSteps?: number
  timeoutMs?: number
  effort?: 'low'                // the answer is wanted in seconds: see "Effort" below
  signal?: AbortSignal
  mockOutput?: () => T | Promise<T>   // what the `mock` engine returns; other engines ignore it
}
export interface AgentResult<T> {
  output: T
  usage: { inputTokens: number; outputTokens: number; costUsd?: number }
  steps: number
  durationMs: number
}
export interface InferenceEngine {
  kind: ProviderKind
  listModels(): Promise<ModelInfo[]>
  test(model?: string): Promise<{ ok: true } | { ok: false; error: string }>
  run<T>(req: AgentRequest<T>): Promise<AgentResult<T>>
}
export function getEngine(providerId: string): Promise<InferenceEngine>
export function engineFromCredentials(kind: ProviderKind, credentials: unknown, baseUrl?: string | null): InferenceEngine
```

```ts
// src/server/inference/errors.ts (re-exported from inference/index.ts)
export type InferenceErrorKind =
  | 'auth' | 'rate_limited' /* retryAfterMs? */ | 'model_not_found' | 'refused' | 'timeout' | 'aborted'
  | 'invalid_output' | 'unavailable' | 'bad_request' | 'not_configured'
export class InferenceError extends Error { kind; status?; retryAfterMs?; get retryable(): boolean }
// retryable: rate_limited, timeout, invalid_output, unavailable. Everything an engine throws from
// run() is an InferenceError. humanMessage(e) gives a sentence for the UI.
```

Layout: `inference/{index,errors,output,tools,workspace,run-context,url-guard,credentials}.ts`, one file
per engine (`anthropic.ts`, `openai.ts`, `mock.ts`, `cli/claude-code.ts`, `cli/codex.ts`), CLI plumbing in
`cli/{process,common,mcp}.ts`, the workspace MCP server in `cli/workspace-mcp.ts`. Provider management: `server/providers/service.ts` (+ `fns/providers.ts`).

- **System prompt.** `system` may be a function of what the run can really do: every engine calls it
  (`systemFor()` in `tools.ts`) with `workspaceTools: true` only when the model actually gets the file
  tools for `workspaceDir`, and `false` when there is no workspace or the OpenAI-compatible engine fell
  back to JSON mode (no tools). The reviewer uses this so a model is never told to explore a checkout
  it cannot read.
- **Final answer.** Every engine ends with output validated by the caller's zod schema. API engines
  expose a `submit_result` tool whose input schema is `z.toJSONSchema(schema)` (non-object schemas are
  wrapped as `{ value }`); a text answer containing valid JSON is also accepted. One repair turn on
  invalid output, then `InferenceError('invalid_output')`. `tool_choice` stays `auto` (current Claude
  models reject forced tool use and prefill).
- **Run limits.** `maxSteps` (default 40) caps model turns; workspace tool calls are capped at
  4 × maxSteps and 600 KB of tool output per run. On the last turn (or when the budget is spent) the
  model is told to submit; the tool list never changes mid-run. `timeoutMs` default 15 min.
- **Effort.** `effort: 'low'` says the answer is wanted in seconds (the first look, §9.3b), and every
  engine then asks for the lightest reasoning its model offers; left out, the engine reasons as it
  does for a review. Anthropic: no `thinking` parameter and `output_config.effort: low` (never
  `thinking: disabled`, which current models reject). OpenAI: `reasoning_effort: low`; OpenRouter:
  `reasoning: { effort: low }`; a 400/404/422 naming "reasoning" drops it for that base URL + model
  and sends the request again. `openai_compatible`: nothing (unknown servers reject unknown fields).
  `claude_code`: `--effort low`. `codex`: `-c model_reasoning_effort="low"`. `mock` ignores it.
- **Workspace tools** (`workspace.ts`, a security boundary — the checkout is attacker-controlled):
  `read_file` (line-numbered, ≤ 2000 lines / 48 KB per call, scans ≤ 32 MB, binary detection),
  `list_dir` (depth ≤ 3, ≤ 500 entries), `grep` (literal by default; regex mode rejects
  backreferences/lookarounds, any quantified group and more than two unbounded quantifiers, cuts lines
  to 1000 chars, 3 s deadline checked every line, ≤ 200 matches — API engines run it in squash's own
  process, so a catastrophic regex would stall everything). Paths must be relative; the target's `realpath` must stay inside the workspace's
  `realpath` (so `..`, absolute paths and symlinks out are refused); walks never follow symlinks; only
  regular files are opened; credential-looking paths are refused on both the requested and the
  resolved path (`.env*` except `.env.example|sample|template|dist|defaults`, `*.pem|key|p12|pfx|jks|
  keystore|tfstate|ovpn`, `id_rsa*`/`id_ed25519*`…, `.npmrc`, `.netrc`, `.git-credentials`,
  `credentials(.json)`, `auth.json`, anything under `.git/ .ssh/ .aws/ .gnupg/ .docker/ .kube/`). Nothing
  is executed.
- **Anthropic** (`@anthropic-ai/sdk`, beta Messages API): streamed manual loop, `thinking: adaptive` +
  `output_config.effort: high` on 4.6+/Fable/Mythos (and unknown ids), neither on older models; a 400
  naming one of these features drops it for that model and retries. `fallbacks: "default"` (beta
  `server-side-fallback-2026-07-01`) lets the API re-run a policy decline on the model's default
  fallback; a final `refusal` is `refused`. Top-level `cache_control` auto-caching. The conversation
  is append-only (thinking blocks passed back unchanged). Usage `inputTokens` includes cache reads and
  writes; no `costUsd` (no price table).
- **OpenAI / OpenRouter / compatible** (`openai` SDK): Chat Completions + function tools — the most
  widely implemented surface. No `max_tokens`, `parallel_tool_calls` or `json_schema` response format
  are sent. If tools are rejected on the first turn, the run restarts in JSON mode (schema in the
  system prompt, `response_format: json_object`, then plain text if that is rejected too); the
  decision is cached per base URL + model. OpenRouter requests `usage: { include: true }` and its
  `usage.cost` becomes `costUsd`.
- **SSRF guard** (`url-guard.ts`) for `openai_compatible` base URLs: http(s) only, no userinfo;
  every resolved address is checked at save time and again before every request (redirects are not
  followed). Link-local/metadata/reserved/multicast are always refused; loopback, RFC 1918, CGNAT and
  ULA only with `SQUASH_ALLOW_PRIVATE_PROVIDER_URLS=1`. Changing a stored base URL requires re-entering
  the API key.
- **CLI engines** (`claude_code`, `codex`) run the official CLIs headless with `cwd = workspaceDir`, an
  isolated temporary HOME (removed afterwards), and an environment built from scratch (locale +
  absolute-only PATH + the CLI's own credential) — none of squash's env reaches them. The child runs in
  its own process group; abort/timeout kills the whole group. Output is validated with zod; usage is
  taken from the CLI's report; no `costUsd` (subscriptions are not billed per token). A `timeout`
  says how far the CLI had got (`timeoutWithProgress` in `cli/common.ts`, from
  `describeCodexProgress` / `describeClaudeProgress`): counts of event types and the CLI's own
  notices only, never model or repository text, e.g. "timed out after 25 s (codex was waiting for the
  model: nothing had come back; 1 CLI notice, last: Reconnecting... 1/5)".
  - **Repository access = squash's own tools, over MCP.** Both CLIs run with every built-in file and
    shell tool OFF and read the checkout only through `cli/workspace-mcp.ts`, a stdio MCP server
    (hand-written, spec 2025-11-25; accepts 2025-06-18/2025-03-26/2024-11-05 clients) that exposes the
    same `read_file` / `list_dir` / `grep` through the same `ToolRunner` + `Workspace` code as the API
    engines — identical confinement, limits and per-run budget (4 × maxSteps calls, 600 KB). It imports
    only `inference/{tools,workspace}.ts` (no DB, env or secrets). `cli/mcp.ts` builds the launch line:
    `/usr/bin/env -i HOME=<empty dir> TMPDIR=<same> PATH=/usr/bin:/bin [LANG] <bun> --config=/dev/null
    --cwd=<script dir> --no-env-file --no-install <app>/src/server/inference/cli/workspace-mcp.ts <ws>
    --max-tool-calls <n>` — `env -i` because both CLIs hand their own env (with the subscription token) to
    MCP servers; `--cwd`/`--config=/dev/null`/`--no-env-file` because Bun otherwise loads `bunfig.toml`
    (its `preload` runs code), `.env*` and `tsconfig.json` from its cwd, and the CLIs start servers in the
    attacker-controlled checkout. `<bun>` is squash's own `process.execPath`; the script is found next
    to `cli/mcp.ts` (source) or at `./src/server/inference/cli/workspace-mcp.ts` under the cwd (built
    bundle, run from the app root with the source tree + `node_modules` alongside). A missing piece is
    `not_configured`; a run with a checkout never silently goes without tools.
  - **Fail closed.** After each run the engine checks what the CLI reported: Claude's `init` message
    must list exactly `StructuredOutput` + our three tools with the server `connected`; Codex must show
    no `command_execution`/`file_change` items and no MCP calls to other servers. Anything else discards
    the output with `not_configured` (built-in/foreign tools) or `unavailable` (our server missing).
  - `claude_code`: `claude -p --output-format stream-json --verbose --json-schema … --model …
    --system-prompt-file … --max-turns <maxSteps> --restricted --tools "" --strict-mcp-config
    --mcp-config '{"mcpServers":{"squash":{"type":"stdio",command,args,"env":{},"alwaysLoad":true,
    "timeout":60000}}}' --allowedTools mcp__squash__read_file,mcp__squash__list_dir,mcp__squash__grep
    --disable-slash-commands --no-session-persistence --permission-mode dontAsk --permission-prompts none
    --settings '{"disableAllHooks":true,"permissions":{"blockReadsOutsideWorkingDirectories":true,
    "deny":["Bash","PowerShell","Read","Grep","Glob","Edit","Write","NotebookEdit","WebFetch","WebSearch",
    "Agent","ToolSearch","Skill"]}}'`, prompt on stdin, `CLAUDE_CODE_OAUTH_TOKEN` from `claude
    setup-token`, CLAUDE.md loading disabled, `ENABLE_TOOL_SEARCH=false` (tools upfront),
    `MCP_CONNECTION_NONBLOCKING=0`, `CLAUDE_CODE_MCP_ALLOWLIST_ENV=1`, `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`.
    (`--tools ""` removes built-ins only; MCP tools are governed by `--strict-mcp-config` and the allow
    list. Deny beats allow, so no `mcp__*` deny rule.)
  - `codex`: `codex exec --json --ephemeral --skip-git-repo-check --ignore-user-config --ignore-rules
    --sandbox read-only -C <ws> -m … --output-schema <strict schema> -o <file> -c approval_policy="never"
    -c web_search="disabled" -c cli_auth_credentials_store="file" -c project_doc_max_bytes=0
    -c tool_output_token_limit=25000 … -c mcp_servers.squash.{command,args,cwd,env={},required=true,
    enabled_tools,omit_tools_from=["deferred","code_mode"],supports_parallel_tool_calls=true,
    default_tools_approval_mode="approve",tools.<t>.approval_mode="approve",tools.<t>.output_token_limit}
    --disable shell_tool … -` (keys from codex-rs `config/src/mcp_types.rs` @ rust-v0.171.0). The shell
    stays off (its read-only sandbox can still read the whole disk). `approve` is required: under
    `approval_policy=never` an MCP call needing approval is refused; `omit_tools_from` keeps our tools in
    the first tool list instead of behind Codex's `tool_search`. The model sees them as namespace
    `mcp__squash`; `--json` reports calls as `mcp_tool_call` items (`server` `squash`). `auth.json` is
    written into `$CODEX_HOME`, read back after every run (success or not) and, if Codex refreshed it and
    it parses, re-encrypted onto the provider row. Runs are serialised per provider (`KeyedLock`, so
    refreshes never race), in order, except that `background` runs (`AgentRequest.background`: the parts of
    a review in parts) let every other waiting run go first, so a first look or a single-pass review waits
    at most for the run in progress. A run's timeout starts when its turn comes (`RunContext` with
    `{ start: false }`, started inside the lock), not while it waits; the caller's signal takes it out of
    the queue; `AgentResult.queuedMs` says how long it waited.
  - Both engines append a short "Reading the repository" section to the system prompt naming the
    `squash` server's tools. Verified without inference: both real CLIs, pointed at a local fake model
    API, load the server, offer exactly these tools, run them without prompting and keep confinement
    (`SQUASH_CLI_E2E=1 bun test src/server/inference/cli/cli-e2e.test.ts`). Real-subscription check:
    `scripts/try-engine.ts`.
- **mock**: returns `req.mockOutput()` validated, usage ≈ chars/4, `costUsd: 0`. Creatable and
  constructible only when `NODE_ENV=test` or dev auth is enabled, never in a production process/build.
- **Models / test.** Anthropic, OpenAI, OpenRouter and compatible endpoints list models live
  (`/v1/models`); `codex` lists the catalog bundled with the installed CLI (`codex debug models`, no
  network); `claude_code` returns a curated alias list. `test()` uses free endpoints where they exist
  (Anthropic/OpenAI `models.retrieve`, OpenRouter `/key`), a 1-token completion for compatible servers
  without `/models`, and a tiny real prompt for the CLIs (uses a little subscription quota). Errors say
  which: bad key, no access to the model, unreachable host, CLI not installed (with the fix).
- **Providers API** (`fns/providers.ts`, policy in `providerActions`): `listProviders`,
  `getProviderReferences`, `listProviderModels` (member); `createProvider`, `updateProvider`,
  `deleteProvider`, `testProvider`, `testProviderCredentials` (admin). Providers come back as
  `ProviderSummary` with a masked `credentialHint` (`sk-ant-…4f2a`), never credentials. Delete returns
  the team/org/repo settings that still reference the provider; they are left to resolve to "no model".
- **Residual risks (CLI engines).** The checkout is read only through squash's MCP server, so file
  confinement no longer rests on the vendor's path rules; but the CLIs themselves still run as the
  squash user, unsandboxed by us, and decide which tools exist. A CLI bug that re-enabled a built-in
  file/shell tool despite `--tools ""` / `--disable shell_tool` would expose whatever that user can read
  (the SQLite DB holds encrypted credentials; on Linux `/proc/<squash pid>/environ` holds
  `SQUASH_SECRET` when passed as an env var). The post-run checks discard such output but cannot undo a
  read. Codex still offers `apply_patch` (from its model catalog; no config switch) — the read-only
  sandbox refuses it and any `file_change` fails the run. Run squash as a dedicated user/container
  and prefer API-key providers when serving untrusted PRs. Both CLIs talk to their vendor over the
  network; their own web tools are disabled. The SSRF check can be raced by DNS rebinding between the
  check and the connection.
- Credentials are encrypted at rest with a key derived from `SQUASH_SECRET` and never returned to the client.

## 9. Review pipeline

1. **Event → decision** (`review/events.ts`, `review/trigger.ts`, `review/schedule.ts`): look up the
   repo (one indexed query; anything not watched / not claimed by a team / archived / removed /
   suspended returns immediately), upsert the `pull_requests` row, resolve settings, `decideReview()`
   (§5), then in one transaction supersede queued reviews of older heads, insert the `reviews` row and
   enqueue `review.run` with `dedupeKey = pr:<id>` (`pr:<id>:alongside` beside a running review in
   parts; 4 attempts). Running reviews being replaced are aborted in-process; a running review in parts
   is never replaced by a push (§5). `pull_requests.updatedAt` mirrors GitHub's `updated_at`, so an out-of-order
   delivery cannot roll the head back. `closed` stops pending work (queued → `skipped/pr_closed`,
   running → aborted, their check runs `cancelled`) and enqueues `review.pr_closed` (reaction sync,
   then `enqueueLearning`). Comment commands (`issue_comment` and `pull_request_review_comment`,
   action `created`) are parsed by `review/commands.ts`: the handle is `squash` or the App's slug, the
   `@` is optional only on the first line, quotes/code/HTML comments never count, bots never count,
   and only trusted associations are honoured. squash reacts 👀; `remember` replies with the rule (in
   the thread for review comments); `review` without a model replies with a link to the settings.
   Thread `resolved`/`unresolved` events update findings (§9.7).
2. **Workspace** (`review/workspace.ts`, `review/git.ts`): cached bare, blob-less partial clone per repo
   under `$SQUASH_DATA_DIR/repos/<repoId>.git`; each review fetches `refs/heads/<base>` and
   `refs/pull/<n>/head` (works for forks and deleted head branches; a force-pushed-away head is fetched
   by sha, and if it is gone the review is `superseded`), then `git worktree add --detach` at
   `$SQUASH_DATA_DIR/work/<reviewId>`, removed in a `finally`. Fork PRs also get
   `work/<reviewId>.base/` holding only the base branch's rule files (passed to rules as `baseDir`).
   Every git call ignores system/global config, disables hooks, fsmonitor, LFS smudge, submodule
   recursion, `ext::`/ssh transports, prompts and credential helpers, and checks symlinks out as plain
   files. The token goes only into the git process environment (`GIT_CONFIG_*` → `http.extraheader`),
   never argv or disk. One in-process lock per repo serialises fetch/worktree operations. Stale
   workspaces are removed at boot (`registerReviewJobs`). The remote URL comes from
   `deps().remoteUrl(ctx)` so tests use a local bare repo. **PR code is never executed.**
3. **Diff** (`review/diff.ts`): two diffs. The *PR diff* `merge-base(base tip, head)..head` is what
   GitHub accepts comments on; `AnchorIndex` is built from it and answers "is (path, side, line
   [, startLine]) commentable?" (RIGHT = added/context lines, new numbering; LEFT = deleted/context,
   old numbering; a range must be in one hunk on one side; renames use the new path). The
   *model-facing diff* is the PR diff (full) or `lastReviewedSha..head` (incremental, when that commit
   still exists and is an ancestor of head, otherwise fall back to full) restricted to hunks that
   overlap the PR diff, so merging the base branch into the PR doesn't get reviewed. Excluded from
   the model (listed in the prompt instead): lockfiles, vendored/generated paths (incl. `*.gen.*` such as
   TanStack's `routeTree.gen.ts`, `*.g.dart`, `generated/`, `.pnp.cjs`) and banners (`@generated`, `DO NOT
   EDIT`, "file was automatically generated"; on an added file in its first lines, on an existing file only
   in lines that were already in the base, so a PR cannot hide a file by adding a banner),
   `linguist-generated`/`linguist-vendored` attributes, binaries, deleted files, and files over the
   per-file limit (`fileLineLimit`: 10,000 changed lines, 1,500 for data formats — JSON/CSV/SVG/XML/SQL/
   YAML/TOML/txt). `linguist-*` attributes are read from the merge base (`check-attr --source`), never from
   the PR, so a PR cannot mark its own changes generated. Files over the per-file limit are found with
   `--numstat` and left out of the diff before it is read; raw diff output is capped at 16 MB
   (`DIFF_LIMITS.maxDiffBytes`, then `diff_too_large`), so a huge file never reaches memory. Size is
   otherwise not a reason to skip: see 3a. The diff is shown to the model with every line numbered
   (`R  12 +`, `L   9 -`).
3a. **Large reviews** (`review/split.ts`, `review/parts.ts`, `review/ceiling.ts`, `review/large.ts`, wired in `run.ts`).
   - *On request* (§5): an automatic trigger while a review in parts of an earlier commit of the PR is running
     here is held back first, without a fetch (`large_review_running`: check run on its commit `skipped`
     "Not reviewed: an earlier commit was still being reviewed", sticky notice "squash is still reviewing
     `abc1234`", no invitation to ask). Otherwise, after the fetch and diff, `planParts(diff.prFiles)` (the
     whole PR's reviewable files, whatever the mode) > 1 holds an automatic trigger back (`large_pr`): check run
     `skipped` "Not reviewed automatically: large PR (n lines, k parts)", sticky notice
     `renderLargePrNotice` (size, "only when asked", `@squash review`, and the increment's size when asking
     would be incremental). The ceiling is then checked against the explicit-request limit, so a PR asking
     could not help gets the over-the-limit note instead; `no_changes` still wins. No review call either way:
     a `large_pr` hold comes after the first look (3b), whose risk and summary go under the notice in a freshly
     rendered sticky comment and lead the check run's summary (its title stays); `large_review_running` and
     the over-the-limit skips make no model call at all. Without a first look (both settings off, or the call
     failed) the notice is spliced into the existing sticky comment between `<!-- squash:notice -->` markers
     (`withSummaryNotice`: an earlier summary, risk, counts and footer stay; an earlier notice is replaced).
     An unchanged body is not re-sent, so pushes edit one comment and notify nobody. `recordHeldBack` keeps one
     row per PR: a held review whose previous row is held is folded into it (that row takes the new commit,
     check run id and time; the check run's `details_url` is re-pointed at it) and deleted. The row keeps the
     first look's summary, risk, provider and model (all null when there was none), and a folded row adds up
     the tokens of every first look of the held-back pushes.
   - *Ceiling* (cost, not capability): changed lines of the model-facing diff (reviewable files only)
     over `SQUASH_REVIEW_MAX_LINES` (40,000) — `SQUASH_REVIEW_MAX_LINES_MANUAL` (100,000, never below the
     former) for `trigger = 'manual'` — skip as `diff_too_large`: sticky notice (`renderOverCeilingNotice`:
     "configured limit", PR size, env var, whether `@squash review` would go ahead), check run `skipped`
     "Over the review limit (n of m lines)". No model call.
   - *Split* (`planParts`, pure, deterministic): `PART_BUDGET` = 2,500 changed lines, 150,000 rendered
     chars (~40k tokens, sized for a 128k-window model with room to explore), 150 files. One part →
     the single-pass review, byte-for-byte as before. Otherwise a directory tree: a directory within
     budget is one unit; one over budget recurses into its files and subdirectories; units are packed
     first-fit in path order and then evened out (smallest line target that needs no more parts). A
     file over budget is cut by `sliceFile` (hunk boundaries first, then line boundaries) into
     consecutive single-file parts; slices are real sub-diffs (anchors unchanged) and carry a note
     ("only lines a–b are in this part"). Nothing reviewable is dropped by the splitter.
   - *Each part's prompt* = the normal prompt with only its files' diff, plus "You are reviewing part k
     of N" (read anything in the checkout; report only on your files; a break elsewhere caused here is
     reported here; summarise/score your part), and a fenced map of the whole PR (every part, its label
     and files with +/−; past `MAP_MAX_FILES` = 400 files only the current part's files are listed).
     Rules are loaded per part for its paths. Open findings go to the part owning their path, else the
     part with the longest common directory (`partForPath`). No previous summary (parts describe
     themselves).
   - *Its turn* (§7, long lane): before its first part a review in parts calls `enterLongLane`, so large
     reviews never take the last review slot. If earlier large reviews fill their share it hands its slot
     back and waits (log "waiting for an earlier large review to finish …"; check run "Waiting for another
     large review", with the first look); the time budget below starts only when its turn comes.
   - *Running* (`runParts`): at most `SQUASH_REVIEW_PART_CONCURRENCY` (3; `codex` → 1) at a time, in part
     order, each with `AGENT_LIMITS` and `background: true` (§8: on Codex, other reviews' calls go first). Per part up to 3 attempts in process for retryable failures
     (Retry-After honoured, else 15 s / 45 s); any `rate_limit` drops concurrency to 1. `auth`/`config`
     failures, or a Retry-After over 5 min, abort every running part and throw (the review then fails or
     is re-queued exactly like a single pass). Whole-review budget 2 h (`PART_RUN.timeBudgetMs`): running
     parts are aborted and unstarted ones reported as not reviewed. The review's `AbortSignal`
     (a newer explicit request, cancel, close, shutdown; never a push) aborts all parts. The check run shows "Reviewing… (d of N parts
     done)" (at most every 20 s, chained so no progress update lands after the final one).
   - *Honesty rule*: if parts failed and they hold more than half of the changed lines (or every part
     failed), nothing is posted: the error (classified as the first failure) goes through the normal
     failure path. Otherwise the review is published with `coverage.unreviewed`: the sticky comment always
     shows a "Partly reviewed" notice listing those paths and reasons (regardless of `prSummary`/
     `riskScore`), the check run title starts "Partly reviewed:" and never concludes `success`, the review
     body's footer says how many parts were not reviewed, `reviews.error` holds a "Partly reviewed: …"
     note (status stays `completed`), and `pull_requests.lastReviewedSha` is **not** advanced, so the next
     review covers the missing files again.
   - *Combining*: findings outside the part's own files (another part owns them) are dropped; rule cite
     ids are prefixed per part; then everything goes through `processReviewOutput` once (dedupe across
     parts, anchors, confidence) with `findingCap(N)` = min(20, 8 + 2·(N−1)). Summary and risk come from
     one extra tool-less call (`COMBINE_SYSTEM`, `combinedSummarySchema`, `COMBINE_LIMITS` 3 steps /
     5 min) given the parts' summaries and risks (fenced), the posted findings' titles and, incremental,
     the previous summary; if it fails, `fallbackCombinedSummary` (one line per part, the riskiest part's
     score). Tokens/cost are summed over every part and the combine call (`sumUsage`; cost only if some
     run reported one) on the one `reviews` row. `ReviewContext.coverage` makes the sticky footer, review
     body footer and check run say "in N parts" and what was not sent to the model.
   - Incremental reviews split the same way (the model-facing diff is the increment).
   - *Behind the head*: once its parts are planned the review is marked large in-process
     (`markRunningReviewLarge`). If the PR's head moved by the time it publishes, it is published anyway on
     the commit it reviewed, with `ReviewContext.behind` (`renderBehindNotice` in the review body, the sticky
     comment and its check run's summary; footer "Reviewed `abc1234` in N parts, not the latest commit"):
     `commit_id` = the reviewed commit (GitHub marks comments on lines changed since as outdated); if
     `Workspace.stillInPr` (fetch `refs/pull/<n>/head`, `merge-base --is-ancestor`) says the commit left the
     PR (force-push), everything goes in the body and `commit_id` is left out (GitHub uses the head); if GitHub
     refuses the commit anyway (422), inline → body on the commit → body without `commit_id`. The check run
     stays on the reviewed commit. `lastReviewedSha` is advanced to the reviewed commit (unless partial), so the
     next request is incremental from it (or full, if it left the PR). A single pass whose head moved is still
     discarded (`superseded`).
3b. **First look** (`review/first-look.ts`, wired in `run.ts`): the PR's risk and summary, on the PR before the
   review proper. When `prSummary` or `riskScore` is on, right after the diff checks (over the ceiling, over
   16 MB and `no_changes` return first, with no model call) and before a large PR is held back, one call
   without file tools (`FIRST_LOOK_SYSTEM`, `firstLookSchema` = `{ summary, risk: { score, rationale } }`,
   `FIRST_LOOK_LIMITS` 3 steps / 25 s per attempt / 2 attempts, `effort: 'low'` (§8), the review's provider
   and model) is given the PR title/description (cut at 3,000 characters),
   every reviewable file of the **whole PR** (`diff.prFiles`, whatever the review's mode) with its +/−, the
   excluded files, the diff, and the latest earlier summary/risk of the PR (any review row with a risk) to
   update. The diff is capped at `FIRST_LOOK_BUDGET.diffChars` (40,000): `renderFirstLookDiff` gives every
   file the same cap, the largest that fits (small files stay whole), cuts at line boundaries with a note,
   leaves out files there is no room for (under 400 chars) and tells the model; the file list is always
   complete (named up to 400). Everything from the PR is fenced. `mockOutput` is `mockFirstLook`.
   - *Wanted in seconds*: it is the first thing anyone sees of squash on a PR, so the call is kept small
     (the budget above, a system prompt that says to skim and answer at once, the lightest reasoning the
     model offers) and short: an attempt that gets no answer in 25 s is given up and tried **once** more with
     the same prompt (`runFirstLook`; only a `timeout` is retried, never another error or an abort), so a
     model that never answers holds the review up for at most 50 s. On Codex the 25 s start when the call's
     turn comes (§8): it waits for the run in progress (at most one part of a review in parts, since parts
     let it go first) without using up its time. `run.ts` logs what it cost in time:
     "first look in 6.2 s on codex gpt-… (attempt 1; … tokens), 9.8 s after the review started (check run
     0.6 s, checkout 3.1 s, diff 0.1 s)" (with "; 4.0 s of it queued behind another run on this provider"
     when it waited) and "first look posted 10.9 s after the review started".
   - *Never fails the review*: any error but an abort is logged and the review goes on without it (its own
     summary and risk arrive at the end, as before). It runs **before** the review, not beside it: Codex
     serialises runs per provider, and the reviewer is given the result.
   - *Recorded at once*: `reviews.summary`/`riskScore`/`riskRationale` and the call's tokens/cost, and
     `pull_requests.riskScore`, are written while the row is `running`, so squash's pages show them during the
     review. A non-`completed` row with a summary therefore holds a first look (the review page says so). Before
     completion only the first look writes those columns, which is how a retry or a resumed job recognises it
     (`storedFirstLook`): the call is not repeated, and its tokens are added to the review's at the end.
   - *Posted at once* (best effort; skipped when the review is held back): the sticky comment is rendered with
     `SummaryArgs.reviewing`: risk, summary, then "**Review in progress** on `abc1234`…" between
     `<!-- squash:progress -->` markers, the counts of earlier findings only if there are any, and a footer with
     the details link; and the check run's in-progress output leads with it (`withFirstLook`: title
     "Medium risk (5/10) · reviewing…", also on retries and parts progress). Each half follows its own setting.
   - *Refined, not reworded*: the single-pass prompt and the combine prompt get a fenced "Summary and risk
     already posted" section (`PromptInput.firstLook`, `CombineInput.firstLook`) in place of the previous
     review's summary; parts do not (they describe themselves). The review's summary and risk replace the
     first look on the row and in the comment when it publishes.
   - *Truthful endings* (`settleStickyComment`, called from the failure/abort path and from
     `concludeAbandonedCheckRuns`): a review that took a first look and ended without publishing (failed for
     good, cancelled, superseded, PR closed, also while queued for a retry) has its progress line replaced by
     how it ended (`withReviewEnded`; only if the line is still this commit's). A retry leaves it alone. The
     same edit replaces a large review's "still reviewing" notice (3a), and then drops the progress line.
   - Risk in words is `src/lib/risk.ts` (`riskLevel`: 1–3 low, 4–6 medium, 7–10 high), used by `render.ts`
     (`renderRisk`: "**Medium risk** (5/10). Why.") and the UI.
4. **Rules** (`rules/index.ts`): active DB rules whose scope and `pathGlobs` match, plus rule files from
   the repo: `.squash/rules.md` at the root and in any ancestor directory of a changed file. Existing
   `.cursor/BUGBOT.md` files are honoured the same way so migrating from Bugbot is free. Rule files are
   read from the PR head, or from the base branch for fork PRs.
5. **Agent** (`review/prompt.ts`, `review/schema.ts`, `review/run.ts`): one agentic pass (one per part, 3a) producing `ReviewOutput`:
   ```ts
   interface ReviewOutput {
     summary: string
     risk: { score: number /* 1–10 */; rationale: string }
     findings: Array<{
       path: string; startLine?: number; line: number; side: 'LEFT' | 'RIGHT'
       severity: 'critical' | 'high' | 'medium' | 'low'
       category: string; title: string; body: string
       suggestion?: string; ruleId?: string; confidence: number /* 0–1 */
     }>
     resolved: Array<{ findingId: string; reason: string }>   // previously open findings fixed by these commits
   }
   ```
   The prompt optimises for precision ("bugs that get fixed"): real, verifiable defects introduced or
   exposed by this change, investigated in the checkout before reporting; no style nits, praise or
   restating the diff; zero findings is the expected answer for good changes. It gets the PR
   title/description, the numbered diff, the files not shown, the applicable rules with citable ids
   (`ruleId` = DB rule id, or `file:<path>` for rule files), the open findings (with ids, to report as
   resolved or leave alone), the first look to refine (3b) and, in incremental mode without one, the previous
   summary/risk to update. Everything
   from the PR — description, diff, repo rule files — sits in `<untrusted-…-<nonce>>` blocks the content
   cannot close. The system prompt's "Investigate before you report" section is only given to runs
   that really have the file tools; a tool-less run (OpenAI-compatible endpoint without tool calling)
   is told it has only the diff and to be conservative. Agent limits: 40 steps, 15 min (per part, 3a). `mockOutput` (`review/mock.ts`) is deterministic and
   diff-derived (flags `debugger`, `eval(`, hard-coded secrets, `console.log`; reports earlier findings
   resolved once their pattern is gone).
   **Post-processing** (`review/postprocess.ts`): drop confidence < 0.6 (< 0.75 for `low` severity and
   for findings that can't be anchored); drop anything matching an existing finding of the PR (same
   fingerprint unless that one was `fixed`; same path/side/category within 3 lines of an open one; or a
   similar title on the same file); dedupe within the answer; snap anchors (rename old path → new,
   shrink a range to its commentable part, move ≤ 3 lines, never switch sides — otherwise the finding
   goes in the review body); keep a `suggestion` only for an exact (unsnapped) RIGHT-side anchor whose
   text it actually changes without duplicating the neighbouring line; keep only real DB rule ids as
   `ruleId`; keep `resolved` ids that were passed in as open; cap at 8 (`findingCap(N)` for a review in
   N parts, 3a), most severe first.
6. **Publish** (`github/publish.ts`, copy in `review/render.ts`, GitHub calls behind the
   `ReviewGitHub` port in `review/github.ts`): one `COMMENT` review on the reviewed head with inline
   comments (each carries `<!-- squash:finding:<id> -->`, a severity badge, title, explanation, a
   ```` ```suggestion ```` block when valid, and a "👎 if this is wrong" footer); unanchorable findings
   go into the review body. No findings → no GitHub review at all. If GitHub still answers 422, the
   review is re-posted with everything in the body. Model text is sanitised (no HTML comments, no
   @-mentions, no raw HTML). Comment and thread ids are stored on the findings. A single sticky
   comment (`<!-- squash:summary -->`, id in `pull_requests.summaryCommentId`, found by marker if the
   id is lost, recreated if deleted) shows the risk if `riskScore` (level first), then the summary if
   `prSummary`, plus the open/resolved counts — or nothing if both are off; a too-large / over-the-limit
   notice and a partial review's "Partly reviewed" list show regardless. It is first written by the first
   look (3b) and rewritten here. The
   `squash` check run is created `in_progress` when the job starts (reused across retries, with a
   retry note; parts progress for 3a; the first look's risk in the title once known) and completes `success` (nothing open, complete review), `neutral`
   (open findings, a partial review, or "Review failed" — squash never blocks a merge on its own
   failure), `skipped` (over the ceiling or over 16 MB, or held back as a large PR), or `cancelled`
   (superseded / cancelled / PR closed). A single-pass result whose head has moved, or whose PR closed, is
   discarded (`superseded`), never posted; a review in parts is published behind the head (3a). Findings, resolutions, the review row and
   `pull_requests.lastReviewedSha`/`riskScore` are written in one transaction right after the review
   is posted; later steps (thread ids, replies, sticky comment, check run) are best effort so a
   GitHub hiccup can never cause a duplicate review via a retry.
7. **Resolution** (`review/resolution.ts`): every transition is a conditional update, so replays are
   no-ops. `open → resolved/fixed` when the agent reports it fixed (squash replies "Fixed in `abc1234`,
   resolving." and resolves the thread); `open → resolved/thread_resolved` when a human resolves the
   thread (matched by thread node id or any comment id); `resolved → open` when a thread is
   unresolved; `open → dismissed/reaction` when 👎 outnumber 👍 on the comment, and back to `open` if
   the 👎 goes away (a fix is never undone by reactions). Reactions are synced before each review (so
   dismissed findings are not fed back as open) and when the PR closes.

**Failures** (`review/errors.ts`): failures are classified from the inference error's
`kind`/`code`, HTTP status, name and message. Retried through the job queue (row back to `queued`
with `error`, check run stays `in_progress` with a note): rate limits, timeouts, provider
unavailability, unusable model output, git and GitHub errors. Failed immediately: bad credentials,
refusals, configuration errors (unknown model, stubs). The final state is always `failed` + a
completed check run; the job fails with `PermanentJobError`. Worker shutdown re-queues the job and
the review resumes. `fns/reviews.ts`: `requestReview({ teamSlug, pullRequestId })` and
`cancelReview({ teamSlug, reviewId })` (admin; logic in `review/service.ts`).

```ts
// src/server/rules/index.ts
export interface AppliedRule {
  id: string | null      // DB rule id (cite it as ReviewOutput.findings[].ruleId); null for rule files
  origin: string         // 'Team rule' | 'Org rule (acme)' | 'Repo rule' | '.squash/rules.md' | 'services/api/.cursor/BUGBOT.md' | 'squash' (omission notice)
  name: string
  content: string
  truncated?: boolean    // content was cut to fit the size limits (a visible marker is in the text)
}
export function loadRulesForReview(args: { repoId: string; changedPaths: string[]; workspaceDir: string; baseDir?: string }): Promise<AppliedRule[]>
export function loadRulesDetailed(args): Promise<{ rules; omitted; skippedFiles; totalChars; filesFrom: 'head' | 'base' }>  // same, for logs/UI
export function rememberRule(args: { repoId: string; text: string; authorLogin: string; sourceUrl: string }): Promise<{ id: string; name: string }>
export function enqueueLearning(pullRequestId: string): Promise<void>   // no-op unless learnRules is on AND a model is set
```

**Rule order** (general → specific; the prompt should say later rules are more specific): active DB
rules team → org → repo (oldest first within a scope), then rule files from the root down (by depth,
then alphabetically), `.squash/rules.md` before `.cursor/BUGBOT.md` in the same directory. DB rules
apply when they have no `pathGlobs` or any changed path matches any glob (Bun.Glob, case-sensitive;
a glob without `/` also matches the basename anywhere, a trailing `/` means everything below; no
negation, no `..`, no absolute paths — validated on write).

**Rule files** are read from `baseDir` when given (fork PRs), never from the PR head, so an outside
contributor cannot rewrite the rules that judge their PR. Reads are confined to the checkout after
`realpath` (symlinks pointing outside are skipped and reported in `skippedFiles`), only regular files,
at most 256 KB per file (a larger file is read up to that and counts as truncated); frontmatter is
stripped; empty files are ignored. For fork PRs the workspace extracts the base branch's rule files
(regular files only, never symlinks) into `work/<reviewId>.base/` without applying any limit of its own.

**Limits** (as Bugbot): 30,000 chars per rule, 100,000 total, 256 KB read per rule file — one set, in
`src/lib/rule-limits.ts`, shared by the loader, the rules API/editor and the workspace. Nothing
downstream cuts rules further: the prompt passes every loaded rule through in full. The budget is spent in rule order, so
admin-curated DB rules beat repo files and the root file beats nested ones. An oversize rule is
truncated with a visible `[squash: rule truncated …]` marker; the first rule that no longer fits is
truncated to the remainder (or omitted if < 200 chars remain) and every later rule is omitted. When
anything was omitted, `loadRulesForReview` appends a final `{ id: null, origin: 'squash' }` entry
listing what was left out; the prompt shows it as a fenced note (not a citable rule) and the review
job logs it.

**`@squash remember <fact>`** creates an `active` repo rule (`source: 'remember'`, evidence =
`{ sourceUrl, authorLogin }`, `createdById` = the squash user with that login, if any) with a name
derived from the first sentence. 3–2,000 chars; ≤ 200 remembered rules per repo. Duplicates (same or
near-same text anywhere in the repo's team → org → repo chain): an active match is returned as is, a
matching suggestion is accepted, a disabled/dismissed match at any level is a `CONFLICT` (a PR comment
must not undo an admin's decision, not even by shadowing a team rule with a repo rule).
Errors are `AppError`s whose messages can be posted back on the PR.

**Learned rules:** `enqueueLearning` queues `pr.learn` (dedupe `learn:<prId>`, runs `SQUASH_LEARN_DELAY_SECONDS` (60) later so
the close-time reaction/resolution sync lands first, 3 attempts). The handler (`rules/learn.ts`)
re-checks the settings, then numbers the PR's signals (`s1`, `s2`, …): dismissed or net-👎 findings,
fixed findings, human replies in squash threads, and top-level human review comments / review bodies
that squash did not raise (not by the PR author, not within 3 lines of a squash finding; bots and
`@squash` commands ignored). Only comments whose `author_association` is `OWNER`/`MEMBER`/`COLLABORATOR`
count: on a public repo anyone can comment, and their text must neither steer suggestions nor cost a
model call. No signals → no model call. Otherwise one `getEngine(providerId).run`
call with all PR text wrapped in `<untrusted>` and every existing rule of the scope chain (any status)
listed; `mockOutput` is a deterministic heuristic so it works with the `mock` provider. Candidates
must cite real signal ids, have valid globs and sane lengths, and must not duplicate an existing rule
of any status (so a dismissed rule never comes back); at most 3 are stored, as `suggested` repo rules
with `source: 'learned'`. Evidence is built by squash from the cited signals (PR link, finding
titles/links, ≤ 280-char comment excerpts, the model's one-line rationale), never taken from the
model, and rules that read as weakening reviews get `evidence.warnings`. **Suggested rules never
affect reviews**; only an admin accepting them in the UI does. GitHub reads go through
`rules/github.ts` (`PrCommentSource`) so tests use a fake.

**Rules API** (`src/server/fns/rules.ts` → `src/server/rules/service.ts`): `listRules`, `getRule`,
`pendingSuggestionCount`, `repoRules` (GET, member) and `createRule`, `updateRule`, `setRuleEnabled`,
`deleteRule`, `acceptSuggestion`, `dismissSuggestion` (POST, admin). Each returns a `RuleView` with a
scope label, creator and finding stats (`findings`/`open`/`resolved`/`dismissed` attributed via
`findings.ruleId`). A rule's `scopeId` must be the team, or an org/repo of the team that is not
removed. Dismissed suggestions are kept so learning won't re-suggest them; deleting one forgets it.

### Analytics definitions

`server/analytics/queries.ts` (`teamAnalytics`), served by `fns/analytics.ts` → `getTeamAnalytics({ teamSlug,
days: 7|30|90, org?, repo? })` (member). A **window** of N days ends at the next UTC midnight (today is the last,
partial day); the comparison window is the N days before it. Buckets are UTC days (weekly for 90 days, counted
back from the end). Filters are the URL values `org` (account login) and `repo` (`owner/name`), resolved against
the team's own orgs; unknown values are dropped, so another team's names match nothing. Every query is scoped by
the guard's `team.id`.

| Number | Definition |
| --- | --- |
| PRs reviewed | Distinct PRs with at least one `completed` review created in the window. |
| Reviews run | Reviews created in the window that ran: `completed` + `failed`. Outcomes also count `skipped`, `superseded` and pending (`queued`/`running`). Policy skips have no row (§5) and never count. |
| Findings found | Findings created in the window, whatever their status now. Severity and open/resolved/dismissed splits are over this set, by current status. |
| Findings resolved | Findings with `status = 'resolved'` (`fixed` or `thread_resolved`) whose `resolvedAt` is in the window, whenever they were raised. Dismissed (👎) findings are never "resolved". The time series uses the same two definitions per bucket. |
| **Resolution rate** | Over findings on PRs **merged** in the window (by `mergedAt`): `resolved / all`. Dismissed findings and findings still open at merge are in the denominator (a false positive or an ignored flag counts against squash). PRs still open are left out until they merge (their outcome isn't known yet, and counting them would make recent periods look worse and drift); PRs closed without merging are left out (the code never shipped). `null` when no merged PR in the window had findings. Change vs the previous window is in percentage points. |
| Median time to resolve | Median of `resolvedAt − createdAt` over the "findings resolved" set. |
| Median review time | Median `durationMs` of completed reviews created in the window. |
| Tokens / cost | Sums of `inputTokens`/`outputTokens` over reviews in the window, also per (provider kind, model). Cost is the sum of `costUsd` only over reviews whose provider reported one (OpenRouter; mock reports 0), shown with how many reviews that covers; never estimated. |
| Most active repos | Repos by reviews run, then findings; each with its own merged-PR resolution rate. |

Queries are plain aggregates over `reviews(teamId, createdAt)`, `findings(teamId, createdAt)`,
`findings(teamId, resolvedAt)` (resolved in the window) and `pull_requests(teamId, mergedAt)` →
`findings(pullRequestId, status)` (the merged cohort); medians are computed in JS. `analytics.test.ts`
("query plans") checks that SQLite picks them. At 100× the seed (14k reviews, 30k findings) a 90-day
Overview is ~120 ms in total, 30 days ~60 ms (measured before the cohort indexes existed).

`getTeamReadiness({ teamSlug })` (`analytics/readiness.ts`, member) drives the Overview's first-run checklist and the
team-wide "no model" notice: org connected, a watched (active, unarchived) repo, a provider, a model (team default
with a live provider, or every watched repo covered by overrides), a completed review, plus `watchedWithoutModel`
(same per-key layering as §5, deleted provider = no model). Review activity reads: `fns/reviews.ts` →
`listReviews({ teamSlug, q?, status?, findings?: 'with'|'without', org?, repo?, page?, pageSize? })` and
`getReview({ teamSlug, reviewId })` (member; logic in `review/queries.ts`).

## 10. Routes

| Path | Purpose |
| --- | --- |
| `/` | Landing + sign in. Redirects signed-in users to their team (or `/onboarding`); unconfigured instances to `/setup`. |
| `/setup` | First-run setup: create a new GitHub App (manifest wizard) or use an existing one. |
| `/onboarding` | Create the first team, then connect an org. |
| `/instance/github` | Instance admins: the GitHub connection (health, webhook address, webhook secret, credentials, removal). Others get an explanation. |
| `/teams/new` | Create another team. |
| `/t/$teamSlug` | Overview — analytics dashboard. |
| `/t/$teamSlug/reviews`, `/t/$teamSlug/reviews/$reviewId` | Review activity and detail. |
| `/t/$teamSlug/orgs` | Connected GitHub accounts. |
| `/t/$teamSlug/orgs/$orgLogin` | Repositories + watch toggles. Tab: `/settings` (org overrides). |
| `/t/$teamSlug/orgs/$orgLogin/$repoName` | Repo overview. Tabs: `/settings` (repo overrides), `/rules`. |
| `/t/$teamSlug/rules`, `/t/$teamSlug/rules/suggestions` | Rules (any scope), and learned-rule suggestions waiting for an admin. |
| `/t/$teamSlug/settings` | Team review defaults. Sub-pages: `/models` (providers + default model), `/members`, `/team`. |
| `/api/auth/*`, `/api/setup/*`, `/api/github/*` | Auth, the setup wizard's callback and install redirects. |
| `/api/webhooks/github` | Webhook receiver. |
| `/api/health` | Liveness/readiness: `{ ok, db: 'ok'\|'error', worker: { running, inFlight } }`, 503 when the db is down. |

Roles: **member** can view everything; **admin** can also change settings, providers, rules, orgs
and invites; **owner** can also manage roles and delete the team.
Precisely (`teams/members.ts`): admins invite as member or admin (owner invites need an owner), revoke
invites, remove *members*, and rename the team (the slug never changes); owners change roles, remove
admins/owners and delete the team (typing the slug back). A team always keeps at least one owner: the
last owner can't be demoted, removed or leave (`CONFLICT`). Inviting a login that already has a squash
account adds them at once; otherwise the invite is accepted at their first sign-in.

## 11. Configuration

| Variable | Default | Notes |
| --- | --- | --- |
| `SQUASH_URL` | `http://localhost:$PORT` | Public base URL (OAuth callback, webhook URL, links). |
| `SQUASH_SECRET` | — (required in production) | ≥ 32 chars. Encrypts secrets at rest and signs state. Outside production, if unset, one is generated once and kept in `$SQUASH_DATA_DIR/.dev-secret`. |
| `SQUASH_DATA_DIR` | `./data` | SQLite database (`squash.db`), repo cache, workspaces. Mount a volume here. |
| `PORT` | `3000` | Used by both `bun run dev` and `bun run start`. |
| `HOST` | `0.0.0.0` | Bind address of the production server. |
| `SQUASH_ADMINS` | unset | GitHub logins (comma/space separated) that are always instance admins (§12). |
| `SQUASH_SIGNUPS` | `invite` | `invite`: only the first user and invited GitHub logins may sign in. `open`: anyone. |
| `SQUASH_WORKER` | `on` | `off` stops this process from running jobs (reviews, syncs, learning): they stay queued. There is no separate worker process; squash is one process (§2), so `off` is only for maintenance or debugging — webhooks are still accepted and queued. |
| `SQUASH_REVIEW_CONCURRENCY` | `2` | Parallel reviews. Reviews in parts take at most all but one of them (one when this is 1 or 2), §7. |
| `SQUASH_REVIEW_LARGE_PRS` | `request` | `request`: PRs of more than one part are reviewed only on `@squash review` / "Review now" (§5, §9.3a). `auto`: automatic triggers review them too. |
| `SQUASH_REVIEW_MAX_LINES_MANUAL` | `100000` | Review ceiling (changed lines in reviewable files) for `@squash review` / "Review now" (§9.3a); never below `SQUASH_REVIEW_MAX_LINES`. |
| `SQUASH_REVIEW_MAX_LINES` | `40000` | The same for automatic reviews; only matters with `SQUASH_REVIEW_LARGE_PRS=auto` (otherwise automatic reviews are single-part). |
| `SQUASH_REVIEW_PART_CONCURRENCY` | `3` | Parts of one large review running at once (1–16; Codex always 1). |
| `SQUASH_LEARN_DELAY_SECONDS` | `60` | Delay between a PR closing and rule learning (`pr.learn`), so late reactions and thread webhooks land first. `bun run e2e` sets `0`. |
| `SQUASH_DEV_AUTH` | unset | `1` enables a dev-only login bypass. Ignored when `NODE_ENV=production` and in any `vite build` output. |
| `SQUASH_ALLOW_PRIVATE_PROVIDER_URLS` | unset | `1` lets `openai_compatible` providers use loopback/private-network base URLs (local Ollama, vLLM). Link-local/metadata addresses are always refused. |
| `SQUASH_CLAUDE_BIN`, `SQUASH_CODEX_BIN` | `claude`, `codex` | CLI used by the subscription providers: a name on `PATH` or an absolute path. |
| `SQUASH_MIGRATIONS_DIR` | `./drizzle` | Where boot() finds the SQL migrations (resolved from the working directory). |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_WEBHOOK_SECRET` | unset | Optional: skip the wizard and configure the App from the environment. |
| `GITHUB_URL` | `https://github.com` | GitHub Enterprise Server base URL. |

## 12. Security model

- Webhooks are authenticated by HMAC; everything else by session cookie + team role, or instance admin.
- **Instance admins** (`instance/admins.ts`) manage what belongs to the whole instance, today the GitHub
  connection; a team role never implies it. Who: every login in `SQUASH_ADMINS` (case-insensitive;
  the operator's recovery path, needs only a restart), plus the user ids recorded under
  `instance_admins` in `app_config`. When nothing is recorded and a user exists, the oldest account
  (`createdAt`, then rowid) is recorded on first use: on a fresh instance that is the first-user-token
  holder, on an older instance the operator's first account. A deleted recorded admin is not replaced.
  `getMe().instanceAdmin` drives navigation only; every function checks again (`FORBIDDEN` otherwise).
- **Who gets in.** First-run setup (either path) needs the one-time setup token from the server log; in `invite`
  mode the first user needs the first-user token from the same log (§6), then only invited logins
  and existing users. Dev login does not exist in a build.
- **Tenancy.** Every server function authorizes with the guards and filters by the guard's team id.
  Org/repo-scoped `rules` and `settings` rows survive a disconnect, so the same org/repo ids can later
  belong to another team: every read of them also filters by `teamId` (raw SQL `OR` chains must be
  parenthesised — drizzle's `and()` does not wrap its operands), and a settings write replaces another
  team's leftover row for the same scope instead of merging into it.
- Secrets (provider credentials, App private key, user tokens) are AES-256-GCM encrypted with a key
  derived from `SQUASH_SECRET`; they are write-only from the UI's point of view.
- PR content is untrusted input to an LLM. The reviewer can only read files inside its checkout (minus
  credential-looking paths), and squash only turns its answer into review comments, a sticky summary,
  a check run and rows in its own UI (rendered as text, never HTML). Model text is sanitised before
  it is posted (no markers, @-mentions or raw HTML). What remains: a prompt-injected model can write
  misleading or false comments, and can repeat anything it was shown — the PR, files of the checkout,
  and the team/org/repo rules that apply — on the PR, where everyone who can see the PR reads it.
  Don't put secrets in rules, and remember a public repo's PRs are public.
- Spend: automatic reviews on public repos only run for trusted authors (§5), commands are only
  honoured from trusted associations, and learning only reads trusted commenters, so an outsider can
  cause a model call only through a maintainer.
- The reviewer never executes repository code, and git runs with hooks and filters disabled. Diff and
  file-tool sizes are bounded (§8, §9) because everything runs in one process.
- **HTTP.** Every response carries `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: same-origin` (setup/first-user links carry tokens), `Cross-Origin-Opener-Policy`
  and `Cross-Origin-Resource-Policy: same-origin`, a restrictive `Permissions-Policy`, and HSTS when
  `SQUASH_URL` is https. HTML gets `Cache-Control: no-store` and, in production, a CSP
  (`src/server/security-headers.ts`): `script-src 'self'` + a per-request nonce (the router stamps it
  on its inline scripts via `ssr.nonce`) + the hash of the static theme script, no `unsafe-inline`
  or `unsafe-eval` for scripts; `style-src 'unsafe-inline'` (React style attributes, chart styles);
  `img-src https:` (GitHub avatars); `form-action 'self' <GITHUB_URL>` (the manifest POST);
  `frame-ancestors 'none'`. Request bodies are capped at 26 MB (`serve.ts`).
- Subscription providers (`claude_code`, `codex`) drive the vendors' official CLIs with the user's own
  token. That is intended for people running squash for themselves; anyone operating squash as a
  service for third parties should use API-key providers and check the vendor's terms.
