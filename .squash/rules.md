# squash conventions

Contracts live in `docs/architecture.md` and `AGENTS.md`.

## Server functions and API routes
- Every `createServerFn` handler and `/api` route handler calls a guard from `src/server/auth/guards.ts` (`requireUser`, `requireTeam`, `requireTeamForUser`) before reading data. Flag one that reads or writes data without a guard, or calls a service that does not authorise itself.
- Team data is filtered by the `team.id` the guard returned, never by an id from the input alone. Flag queries on team-owned tables (`orgs`, `repos`, `providers`, `settings`, `rules`, `pull_requests`, `reviews`, `findings`) with no `teamId` condition in a user-facing path.
- Non-members get `AppError('NOT_FOUND')`, never `FORBIDDEN`.
- Inputs use `.validator(input(schema))` with zod, not `.inputValidator`.
- `src/server/fns/*` files contain only `createServerFn` exports and their zod schemas; logic belongs in `src/server/<feature>/`.

## Client and server boundary
- Nothing under `src/lib/` imports from `src/server/`, `bun:*` or `node:*`; it is bundled for the browser.
- Components and routes reach the server only through `src/server/fns/*` or `/api/*`.

## Secrets
- Error messages, log lines and return values never contain API keys, tokens, `credentialsEnc`, the App private key or `SQUASH_SECRET`. `AppError` and plain `Error` messages reach the browser.
- Provider data leaves the server as `ProviderSummary` with a masked `credentialHint`. Flag selecting `credentialsEnc` in user-facing code.
- Read config with `getEnv()`, never `process.env.SQUASH_*`.

## Untrusted PR content
- Never execute repository code. Git runs only through `git()` in `src/server/review/git.ts`, and the subscription CLIs only through `src/server/inference/cli/`. Flag any other `Bun.spawn` or `child_process` call with a checkout as its working directory or argument.
- Files in a checkout are opened only after a `realpath` check confines them to it (see `src/server/inference/workspace.ts` and `src/server/rules/files.ts`).
- Subprocesses get an environment built from an allow-list (`PATH`, locale, their own credential), never a spread of `process.env`, so `SQUASH_SECRET` cannot leak to them.
- Model or PR text posted to GitHub passes through `sanitizeMarkdown()`/`sanitizeInline()`. Posting goes through `src/server/github/publish.ts` and the `ReviewGitHub` port.
- PR text in a prompt is fenced: inside a `makeFence()` block in the review prompt (`src/server/review/prompt.ts`), inside `untrusted()` in the learning prompt (`src/server/rules/learn.ts`).
- `src/server/inference/cli/workspace-mcp.ts` runs beside attacker-controlled code: of squash's own code it imports only `../tools` and `../workspace`, never the database, `getEnv()` or secrets.
- Tool-dependent reviewer instructions go in the `system` function (`({ workspaceTools }) => …`), never in `prompt`, so a model without file tools is never told to use them.

## Database
- `bun:sqlite` is synchronous: no `await` inside a `db.transaction` callback.
- Finding status changes only via conditional updates in `src/server/review/resolution.ts`.
- `syncInstallation` and installation webhooks never write `orgs.teamId` and never set `repos.watched` to true.
- No hand edits in `drizzle/`; schema changes go in `src/server/db/schema.ts`.

## Jobs and webhooks
- Webhook handlers do database work and `enqueue` only; GitHub or model calls belong in a job.
- Job payload types are declared in `src/server/jobs/types.ts`.

## Rules and findings
- Rule size limits come from `src/lib/rule-limits.ts` and are applied only by the rules module. Flag code that cuts or drops rules anywhere else (prompt, workspace, UI).
- Policy skips (draft, manual mode, already reviewed, outside author) create no `reviews` row; only `SKIP_REASONS` from `src/lib/enums.ts` are recorded.

## UI
- Use semantic colour utilities (`text-success`, `bg-severity-high`), never `dark:` or raw palette colours like `text-red-500`.
- Mutations use `useAction`; destructive actions go through `ConfirmDialog`.
- Copy is sentence case and British English ("organisation", "colour"), and `squash` is lowercase everywhere.
