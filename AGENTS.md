# AGENTS.md

`squash` (always lowercase): a self-hostable AI code reviewer for GitHub PRs with bring-your-own
inference. **Read [`docs/architecture.md`](docs/architecture.md) first** — it is the contract. If you
change a contract, update the doc in the same change.

Stack: Bun 1.4 · TanStack Start (React 19, Vite 8) · Tailwind v4 + shadcn/ui (radix, "nova") ·
SQLite via `bun:sqlite` + Drizzle · zod 4 · Biome · `bun test`. TypeScript strict. Alias `@/*` → `src/*`.

## Commands

| Command | What it does |
| --- | --- |
| `bun install` | Install. **Don't add dependencies without asking** — parallel work shares one lockfile. |
| `bun run dev` | Dev server (`bun --bun vite dev`) on `$PORT` (3000). Boots (migrations, worker) at start. |
| `bun run build` | Production build into `dist/`. |
| `bun run start` | Production server (`serve.ts`) on `$PORT`. Needs `SQUASH_SECRET`. |
| `bun run typecheck` | Regenerates `src/routeTree.gen.ts`, then `tsc --noEmit`. Works without a dev server. |
| `bun run lint` / `bun run format` | Biome check / Biome check `--write` (format + safe fixes + import sorting). |
| `bun test` | All `*.test.ts` under `src/` (`bunfig.toml` sets `root = "src"`; never widen it: a running instance keeps pull request checkouts in `./data/work`, and their tests must not be executed). `bun test src/server/jobs` for one area. |
| `bun run e2e` | The whole product as one process: builds, starts the production server against a fake GitHub (+ real git remote) and a fake OpenAI-compatible model, drives it with signed webhooks and server functions (`scripts/e2e.ts`, ~30 s; `--no-build`, `--keep`). |
| `bun run db:generate` | Generate a SQL migration from `src/server/db/schema.ts` into `drizzle/`. |
| `bun run db:migrate` | Apply migrations to `$SQUASH_DATA_DIR/squash.db` (boot does this too). |
| `bun run routes:gen` | Regenerate the route tree only. |
| `bun run seed` | Idempotent demo data (team `acme`, user `demo`, ~70 PRs, ~140 reviews, ~300 findings). |

Before you hand work back: `bun run typecheck && bun run lint && bun test` (and `bun run build` if you
touched routes, server entry, vite config or anything imported by client code; `bun run e2e` if you
touched the webhook → review → publish path, GitHub calls, settings, rules or analytics).

## Run your own instance (parallel-safe)

Several engineers share this working tree. Use your own port **and** data dir:

```sh
export PORT=3105 SQUASH_DATA_DIR=/tmp/squash-$USER-3105 SQUASH_DEV_AUTH=1
bun run seed                      # optional: demo data
bun run dev
open "http://localhost:3105/api/auth/dev-login?login=demo"   # signs you in as the seeded owner of `acme`
```

- `SQUASH_URL` defaults to `http://localhost:$PORT`; `SQUASH_SECRET` is generated into `$SQUASH_DATA_DIR/.dev-secret`.
- Seeded users: `demo` (owner), `alice-chen` (admin), `marcus-o` (member). Any other login creates a fresh user with no teams.
- `?redirect=/t/acme` on dev-login sends you somewhere after sign-in.
- With `SQUASH_DEV_AUTH=1` the landing page (`/`) lists existing users to sign in as and no longer forces you to `/setup`: a GitHub App is only needed for real sign-in and real webhooks. Seeded users plus a real GitHub App on one instance means real GitHub logins are refused (`invite` mode) until invited.
- Production build check: `bun run build && SQUASH_SECRET=$(openssl rand -hex 32) PORT=3106 SQUASH_DATA_DIR=/tmp/x bun run start`.
- `bun run build` writes `dist/` — shared by everyone in this tree; don't run it while someone else is running `bun run start`.
- Stop what you start. `curl localhost:$PORT/api/health` tells you if it's up.

## Layout & conventions

- `src/lib/**` — client-safe only (types, enums, formatting, settings layering, errors, validators). Never import `src/server/**` from here.
- `src/server/**` — server only. Client code reaches it only via `src/server/fns/*` (server functions) or `src/routes/api/**` (server routes).
- `src/server/fns/<feature>.ts` — **only `createServerFn` exports** (plus zod input schemas). Put logic in `src/server/<feature>/…` so it's testable and so the client bundle never drags server modules in.
- `src/components/ui/*` — generated shadcn. Everything you need is already installed (`ls src/components/ui`); don't run the shadcn CLI concurrently with others. Toasts: `import { toast } from 'sonner'`. Theme: `useTheme()` from `@/components/theme-provider`.
- Enums + display labels live in `src/lib/enums.ts`; the DB schema imports them. Roles in `src/lib/roles.ts`, providers in `src/lib/providers.ts`, formatting in `src/lib/format.ts`.
- IDs: `newId('rev')` → `rev_<16 alnum>`. Timestamps are `Date` objects (stored as integer ms).
- Job handlers: declare the payload in `jobs/types.ts` (`JobPayloads`), register in your area's `jobs.ts` (`review/jobs.ts`, `github/jobs.ts`, `rules/jobs.ts`). Don't edit `jobs/registry.ts`.

## Writing a server function

```ts
// src/server/fns/teams.ts
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { input } from '@/lib/validate'
import { requireUser } from '../auth/guards'
import { createTeamForUser } from '../teams/service'

export const createTeamInput = z.object({ name: z.string().trim().min(2).max(60) })

export const createTeam = createServerFn({ method: 'POST' })
  .validator(input(createTeamInput))          // NOT .inputValidator — this version uses .validator
  .handler(async ({ data }) => {
    const user = requireUser()                // always authenticate/authorize first
    return { slug: createTeamForUser(user.id, data.name).slug }
  })
```

Team-scoped reads: `const { team, role } = requireTeam(data.teamSlug, 'admin')`, then filter every query by
`team.id`. Calling: in a route `loader: () => getMe()`; in a component
`const fn = useServerFn(createTeam); await fn({ data: { name } })`. Use `GET` for reads, `POST` for writes.
Return plain JSON-able data (Dates are fine). Never return encrypted columns or credentials.

## Writing an API route

```ts
// src/routes/api/things.ts  →  GET /api/things
import { createFileRoute } from '@tanstack/react-router'
import { requireUser } from '@/server/auth/guards'
import { apiHandler } from '@/server/http'

export const Route = createFileRoute('/api/things')({
  server: {
    handlers: {
      GET: apiHandler(async ({ request }) => {
        const user = requireUser()            // AppError → JSON { error: { code, message } } + status
        return Response.json({ login: user.login, url: request.url })
      }),
    },
  },
})
```

Run `bun run routes:gen` (or `bun run typecheck`) after adding a route file so the route tree updates.
Cookies in routes: `getCookie/setCookie` from `@tanstack/react-start/server` work inside handlers; when you
build your own `Response` (redirects), set `Set-Cookie` yourself — see `auth/dev-login.ts` + `sessionCookieHeader()`.

## Auth & errors

- Sessions: `auth/session.ts` — `startSession(userId)` (sets cookie), `getSessionUser()`, `getCurrentSession()` (has the encrypted GitHub tokens), `destroySession()`. Pure DB variants: `createSession`, `getSessionByToken`, `destroySessionByToken`.
- Guards: `auth/guards.ts` — `requireUser()`, `requireTeam(slug, minRole = 'member')` → `{ user, team, role }`, `roleAtLeast()`. For tests or already-loaded users: `requireTeamForUser(user, slug, minRole)`.
- Errors: throw `new AppError(code, message?)` from `@/lib/errors`. Codes: `UNAUTHENTICATED` 401, `FORBIDDEN` 403 (member with too-low role), `NOT_FOUND` 404 (also for non-members — never reveal that a team exists), `BAD_REQUEST`, `CONFLICT`, `RATE_LIMITED`, `INTERNAL`.
- On the client the caught error **is** an `AppError` (adapter in `src/start.ts`): `if (isAppError(e, 'UNAUTHENTICATED')) …`, `toast.error(errorMessage(e))`. In loaders, map `NOT_FOUND` → `throw notFound()` and `UNAUTHENTICATED` → `throw redirect({ to: '/' })`.
- Plain `Error`s reach the client with only their `message` — don't put secrets in messages.
- Server functions reject cross-site calls (CSRF middleware). Calling one with curl needs `-H 'Sec-Fetch-Site: same-origin'`; easier to test the service function directly.

## Database

- `getDb()` returns the Drizzle client (call it per use; tests swap it). bun:sqlite is **synchronous**: use `.get()`, `.all()`, `.run()`; `db.transaction((tx) => { … })` takes a **sync** callback — no `await` inside.
- `.run()` is typed `void`; for affected rows use `.returning({ id }).all().length`.
- Schema: `src/server/db/schema.ts`. **Migrations are append-only**: real databases exist, so a schema change ships with a new migration from `bun run db:generate`; never regenerate, edit or delete an existing file in `drizzle/` (`0000` included). A new column breaks every running dev server that hasn't migrated (queries touching the table fail until restart), so ask before changing the schema while others are running instances, and prefer `app_config` (below) for instance-level facts.
- Instance-level facts (not per team) live in the `app_config` key/value table through `instance/store.ts` (`readInstanceValue`/`writeInstanceValue`, always encrypted). Keys in use are listed at the top of that file.
- Settings: `settings/resolve.ts` — `resolveSettings(repoId)`, `resolveSettingsForScope`, `getScopeOverrides`, `writeSettingsOverrides`. Crypto: `crypto.ts` — `encryptJson/decryptJson` for credentials, `sign/verify` for OAuth/install `state`.
- Config: `getEnv()` from `server/env.ts` — never read `process.env.SQUASH_*` directly.

## Writing a DB-backed test

```ts
// src/server/things/things.test.ts
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { makeOrg, makeRepo, makeTeam, makeUser } from '../db/fixtures'
import { repos } from '../db/schema'
import { setupTestDb } from '../db/testing'

const t = setupTestDb()                       // fresh in-memory DB before EVERY test, installed as getDb()

test('scopes by team', () => {
  const team = makeTeam(makeUser())           // makeTeam(owner) also adds the owner membership
  const repo = makeRepo(makeOrg(team), { watched: true })
  expect(t.db.select().from(repos).where(eq(repos.id, repo.id)).get()?.watched).toBe(true)
  // …or call your service, which uses getDb() and so sees the same database
})
```

Relational queries (`db.query.repos.findFirst(...)`) work too; on bun:sqlite they're thenables —
`await` them or call `.sync()`.

`bun test` preloads `src/test-setup.ts`: `NODE_ENV=test`, a fixed `SQUASH_SECRET`, a temp data dir,
worker off, no GitHub env. Change env inside a test with `process.env.X = …; resetEnv()` and restore it
after. Jobs: `runDueJobs()` runs due jobs once and returns their promises (`await Promise.all(runDueJobs())`);
call `resetWorkerForTests()` in `afterEach`.

## Runtime gotchas (learned the hard way)

- **Everything runs on Bun** (`bun --bun vite …`) because of `bun:sqlite`. Plain `vite`/`node` will fail to import it. `bun:*` is externalised in `vite.config.ts` (`ssr.external`, `optimizeDeps.exclude`, SSR `rolldownOptions.external`).
- **TypeScript is pinned to 6.x.** `typescript@latest` is 7 (the native Go port, no JS API); drizzle-kit, the router CLI and shadcn need the JS API.
- **Server-fn validation is `.validator(...)`**, not `.inputValidator(...)` (docs and older examples disagree).
- **Route tree**: `src/routeTree.gen.ts` is generated (by the dev server/build, or `bun run routes:gen`) and committed. `tsr.config.json` repeats the footer the Start plugin writes, so CLI and plugin produce identical files. If you add `src/start.ts`-level config types, keep that footer in sync.
- **Boot**: `src/server.ts` calls `boot()` at module load. In production `serve.ts` imports the bundle at startup; in dev a tiny Vite plugin (`squash:boot`) loads `src/server.ts` as soon as the server listens. Boot/worker/db/env state lives on `globalThis` so Vite HMR re-evaluation doesn't open a second DB or start a second worker.
- **The dev server replaces the server's code under a running worker.** Vite evaluates the server modules again on
  every reload (any edit) and, when `vite.config.ts` or `.env` changes or `r` is pressed, restarts itself in the same
  process and closes the old copies' module runner. So `boot()` binds the worker once per *copy* of the code
  (`bindWorker` in `boot.ts`; `startWorker()` takes the loop over, `jobs/worker.ts`), and the log says "server code
  reloaded: the job worker now runs the new code". Three rules keep that true: (1) `register*Jobs()` only registers;
  anything once-per-process goes in `doBoot`; (2) no `await import()` in code a job can reach: after a restart a lazy
  import on an old copy throws "Vite module runner has been closed" (a running job otherwise finishes on the code it
  started with); (3) in-process state that a job and a request must share lives on `globalThis`.
- **Vite must not watch the data directory** (`server.watch.ignored` in `vite.config.ts`): `./data` is inside the
  project, and a pull request checked out under `data/work` would otherwise reach Vite's watcher (a `tsconfig.json`
  appearing anywhere makes it drop every module and reload the browser). For the same reason `bun test` is rooted at `src`.
- **Production is detected from the build**, not only `NODE_ENV`: `import.meta.env.PROD` is baked into `vite build` output, so dev-login can't be enabled on a built server and `SQUASH_SECRET` is mandatory there.
- **Migrations are found via the working directory** (`./drizzle`, override `SQUASH_MIGRATIONS_DIR`): run the server from the repo/app root.
- `bun test` runs every file in one process: global state (env cache, db handle, worker) must be reset — the helpers above do it.
- Biome formats Markdown and YAML too; both are excluded in `biome.json` so docs keep their hand-written tables
  and deployment files (`docker-compose.yml`, `deploy/k8s/*.yaml`, workflows) keep their hand-written layout.
- **Route options order**: in `createFileRoute(...)({ … })`, put `loader` before `head`. With `head` first,
  TypeScript infers `loaderData` before it knows the loader, and `Route.useLoaderData()` is typed `undefined`.
- **A second dev server in the same tree** needs `bun --bun vite dev --bypass-lock` (otherwise Vite refuses
  to start while another dev server holds the project's lock), plus its own `PORT` and `SQUASH_DATA_DIR`.
- **Raw SQL on bun:sqlite**: drizzle's `db.get(sql…)` returns a row as an **array of values**, not an object;
  `db.all(sql…)` returns objects keyed by alias. Use `one()` from `server/analytics/sql.ts` for a single row.
- **`src/start.ts` is isomorphic** (client and server). Server-only values there go through
  `createServerOnlyFn(() => …)` so the compiler strips them from the client bundle. Typing something there
  with TanStack's default `Register` generic (e.g. `CsrfMiddlewareOptions`) creates a type cycle with the
  route tree's `Register` augmentation: pass explicit generics (`CsrfMiddlewareOptions<unknown, unknown>`).
- **GitHub writes are paced**: octokit's throttling plugin keeps ≥ 1 s between mutating requests (≥ 3 s for
  ones that notify), as GitHub asks. A review with comments takes several seconds even against a fake.
- **The `mock` provider does not exist in a build** (by design). To run a production build end to end
  without inference, use an `openai_compatible` provider pointed at a fake (`scripts/e2e/fake-model.ts`)
  with `SQUASH_ALLOW_PRIVATE_PROVIDER_URLS=1`.
- **Rule size limits** live in `src/lib/rule-limits.ts` and are enforced only by the rules module; never
  cut or drop rules elsewhere (prompt, workspace, UI).
- **Job retry delays**: throw `RetryJobError(message, { delayMs })` (or `withRetryAfter(error)` for errors
  carrying `retryAfterMs`) to pick the next attempt's delay instead of the exponential backoff.
- **Engines decide tool availability**: `AgentRequest.system` may be `({ workspaceTools }) => string`; write
  tool-dependent instructions there, never in `prompt`.
- `tsr generate` under Node prints a harmless circular-dependency warning; the script runs it under Bun.

## Where things are

- Contract & design: `docs/architecture.md`
- Server entry / prod server / Start config: `src/server.ts`, `serve.ts`, `src/start.ts`
- Health: `GET /api/health` (`src/routes/api/health.ts`); dev login: `src/routes/api/auth/dev-login.ts`
- Landing / sign-in: `src/routes/index.tsx`; UI shell and shared blocks: see "UI conventions" below

## Auth, setup & installs (notes from the auth work)

- Auth/setup/install API routes are thin: the logic is `handle*(request, deps)` in `server/auth/signin.ts`,
  `server/github/manifest.ts`, `server/github/install.ts`, which read cookies from the `Request` and return
  redirects with explicit `Set-Cookie`s — so they are tested without a request context. Inject `fetch`
  (and `config`) via `deps`; `server/auth/testing.ts` has `fakeGitHub`, `requestWith`, `setCookies`, `must`.
- Need GitHub as the signed-in user? `currentUserAccessToken()` (or `getUserAccessToken(session)`) from
  `server/auth/github-oauth.ts` — refreshes expired tokens; `null` means "send them through `/api/auth/github` again"
  (dev-login sessions have no GitHub token).
- `safeRedirectPath()` (`server/auth/web.ts`) is the one place that validates `redirect=` targets.
- `/setup` has two paths with one gate (setup token, `CONFLICT` once configured): the manifest wizard
  (`github/manifest.ts`) and "Use an existing GitHub App" (`github/existing-app.ts`, `verifyExistingApp`
  checks credentials against GitHub with an injected `fetch`; tests sign real JWTs with a generated RSA key).
  Both finish with `saveGitHubAppConfig`, `clearSetupToken()` and `firstUserClaim(token)` (the `squash_claim`
  cookie). What an App needs (permissions, events, URLs) is `src/lib/github-app.ts`: change it there, and the
  manifest, the setup checklist and the existing-App checks follow. Blocking problems are returned as data
  (`{ ok: false, problems }`), not thrown; never put an entered secret in a problem, warning or log line.
- `syncInstallation` / the `installation` webhook must never set or clear `orgs.teamId`; linking is
  `github/install.ts`'s job (after the user-token visibility check).

## Rules (notes from the rules work)

- Server fns in `server/fns/rules.ts` are thin: every function in `server/rules/service.ts` takes `(user, { teamSlug, … })`
  and authorizes itself (member reads, admin writes), so authz/tenant tests call the service directly.
- Review pipeline: `loadRulesForReview` returns rules in apply order (general → specific). Tell the model later rules
  are more specific, and to set `ruleId` to a rule's `id` when a finding comes from it (file rules have `id: null`).
  An entry with `origin: 'squash'` means rules were omitted for size — log it. Pass `baseDir` for fork PRs.
- `rememberRule` / `enqueueLearning` throw `AppError`s with messages fit to post back on the PR (`CONFLICT` when a
  matching rule was disabled/dismissed by an admin). Call `enqueueLearning(prId)` when a PR closes; it no-ops when off.
- Learning tests swap GitHub and inference with `setLearningDeps({ commentSource, engine })` (reset with no args).
- `RuleEvidence` (schema.ts) excerpts are untrusted PR text: render as plain text. `evidence.warnings` should be
  shown prominently next to the Accept button.

## Instance admins & the GitHub connection (notes from the connection work)

- Instance-level pages (outside any team) use `FocusLayout` under `_authed/instance/`. Guard every server fn with
  `requireInstanceAdmin()` (`instance/admins.ts`); services take the user and call `requireInstanceAdminUser(user)`.
  `getMe().instanceAdmin` only decides what navigation shows. Who counts: `SQUASH_ADMINS` logins + the recorded first account.
- `/instance/github` (`github/manage.ts`, `components/instance/github-connection.tsx`): health, webhook address, secret
  rotation, credentials ("reconnect") and removal. Calls to GitHub as the App for checking/setting things go through
  `github/app-api.ts` (injectable fetch), not octokit. Tests: `github/manage.test.ts` builds a stateful fake with real JWT checks.
- Any code that saves App credentials must use `saveAppConnection` (`github/connection.ts`), never `saveGitHubAppConfig`
  directly: it records which App the data belongs to and applies an App switch (orgs marked removed, session GitHub
  tokens cleared, syncs queued).
- The webhook receiver verifies against `acceptedWebhookSecrets()` (more than one secret during a rotation).

## GitHub integration (notes from the github work)

- Call GitHub with `installationOctokit(installationId)` from `server/github/client.ts` (get the id from
  `repoContext(repoId)`); never mint tokens yourself. Catch `InstallationGoneError` / `InstallationSuspendedError`
  / `GitHubAppNotConfiguredError` where "can't reach GitHub" is an expected outcome.
- Tests that touch GitHub: `setupTestDb()` then `const gh = setupFakeGitHub()` (`server/github/testing.ts`). It saves
  the App config into the test DB and routes every octokit client to an in-memory fake (installations, repos, tokens,
  `gh.on(req => Response | undefined)` to inject failures, `gh.requests` to assert calls, `signWebhook(body, secret)`).
  Add routes for the endpoints you need via `gh.on(...)`.
- **Don't use `setSystemTime()` in tests that make octokit calls**: the throttling plugin schedules by wall clock and
  stalls after a time jump (shared, process-wide state). Use short token TTLs on the fake instead.
- Review-event handlers are awaited inside the webhook request (8 s budget, then 202): do DB + `enqueue` only.
  Webhook-router tests swap them with `setReviewHandlersForTests({...})` (`github/webhook-events.ts`), not `mock.module`.
- To queue a sync use `enqueueInstallationSync(id)` (coalesces); `syncInstallation` never writes `orgs.teamId` and
  never sets `watched = true`.
- End-to-end webhooks without GitHub: `GITHUB_APP_WEBHOOK_SECRET=… bun scripts/send-webhook.ts <sample> --url
  http://localhost:$PORT` (samples: `ping`, `installation.created`, `installation_repositories.added`,
  `repository.renamed`, `pull_request.opened`, …; `--delivery <id>` to replay). The instance needs `GITHUB_APP_*` set
  with the same secret; point `GITHUB_URL` at a dead port (e.g. `http://127.0.0.1:9`) so sync jobs never hit github.com.

## UI conventions

The shell, tokens and shared blocks are done; feature pages compose them. Live reference of every
block below, inside the real shell: **`/t/<team>/ui-kit`** (dev only, `src/routes/_authed/t/$teamSlug/ui-kit.tsx`).

### Look

Ink on paper. Monochrome UI (Geist + Geist Mono); **colour only carries meaning**: severity, status,
diffs, charts. Every coloured thing also has a shape, icon or label (colour-blind safe). The one brand
colour is "ball" yellow (the two dots on a squash ball) — the mark and text selection, nothing else.
Mono is for things that are identifiers or data: logins, `owner/repo`, SHAs, ids, numbers, paths, code.
Both themes are defined in `src/styles/app.css`; use semantic utilities and **never `dark:`** or raw
palette colours (`text-red-500`).

| Token / utility | Use |
| --- | --- |
| `text-title` / `text-heading` / `text-eyebrow` | Page title / section title / small mono line above a title |
| `bg-severity-{critical,high,medium,low}` | Severity fills (bars, legends, charts). Text stays `foreground` for contrast |
| `text-success` `text-warning` `text-info` `text-merged` `text-destructive` | Status icons |
| `bg-diff-add` / `bg-diff-del` (+ `-foreground`) | Diff lines |
| `--chart-1…5` | Categorical series in fixed order (shadcn `ChartContainer` config: `color: 'var(--chart-1)'`); `--chart-5` is the neutral "context" series. Validated with the `dataviz` skill's palette checks in both themes; re-run them if you change a value. Severity charts use the severity tokens. Charts render without entry animation (`isAnimationActive={false}`) |
| `num` | Tabular numerals for anything in a column |

### Routes, layouts and context

```
src/routes/
  index.tsx                 /            landing; redirects signed-in users to their first team (or /onboarding)
  setup.tsx                 /setup       first-run setup: create a new GitHub App, or use an existing one
  _authed.tsx               (pathless)   getMe() → context.me (user non-null); signed out → /?redirect=…
  _authed/onboarding.tsx, _authed/teams/new.tsx
  _authed/instance/github.tsx            instance admins: the GitHub connection (FocusLayout, outside any team)
  _authed/t/$teamSlug/route.tsx          team layout: context.team + context.role, renders <AppShell>
    index.tsx  reviews/{index,$reviewId}.tsx  rules.tsx  ui-kit.tsx
    orgs/index.tsx  orgs/$orgLogin/_org.tsx (tabs) → _org/{index,settings}.tsx
    orgs/$orgLogin/$repoName/route.tsx (tabs) → {index,settings,rules}.tsx
    settings/route.tsx (tabs) → {index,models,members,team}.tsx
```

- **Team and role** in a component: `const { team, role, user, can } = useTeam()` (`@/hooks/use-team`).
  Hide admin-only controls with `can('admin')` / `can('owner')` — and still enforce on the server. When a
  member sees a page whose controls they can't use, say so once at the top with `<ViewOnlyNote>Only team
  admins can …</ViewOnlyNote>` (always that wording); section descriptions use the same "Only team admins can …".
  In `beforeLoad`/`loader`: `({ context }) => context.team.id`, `roleAtLeast(context.role, 'admin')`.
- **Page skeleton**: a top-level page returns `<Page><PageHeader …/> <Section …>…</Section></Page>`.
  A tab child (org/repo/settings tabs) renders only `<Section>`s — the layout owns `Page`, header and tabs.
- **Use the monitor.** This is a developer tool on a big screen: `Page` is left-aligned and as wide as
  the window (never a narrow centred column). Dashboards, lists and tables take the default width;
  pages that are mostly prose (a review and its findings) take `width="reading"`; forms keep a
  readable measure with `PAGE_WIDTHS.narrow` *under* a full-width header and tabs (see
  `settings/route.tsx`), because a switch a metre from its label helps nobody.
- **Tables show what fits.** One fact per cell, on one line; the main column takes the spare width
  (`w-full max-w-0` + `truncate`). Hide the less important columns by the table's own width with
  container queries (`DataTableFrame className="@container"`, cells `hidden @4xl:table-cell`) rather
  than cramming two facts into a cell or forcing a sideways scroll; `reviews/review-table.tsx` is
  the pattern. Whatever is hidden must be on the row's own page.
- **Breadcrumbs** come from `staticData: { crumb: { label: 'Reviews' } }` on layout routes, or
  `{ label: ({ params, loaderData }) => …, mono: true }` for identifiers. Index routes usually need none.
- **Titles**: `head: ({ params }) => ({ meta: [{ title: pageTitle('Reviews', params.teamSlug) }] })`.
- **Boundaries are global** (`src/router.tsx` → `src/components/boundaries.tsx`): every route gets the
  pending skeleton, error and 404 screens in place, inside the shell (the team layout also sets
  `notFoundComponent`, so an unknown address under `/t/<team>/` keeps the sidebar). Don't add per-route
  ones unless the page needs something specific.
- **Shell data** (the "no model" notice, the Rules badge for admins) comes from the team layout's loader,
  which re-runs on every navigation and `router.invalidate()`: server-rendered, no client fetch popping in.

### Data: loaders, mutations, errors, toasts

```ts
// read: in the route
export const Route = createFileRoute('/_authed/t/$teamSlug/reviews/')({
  validateSearch: z.object({ q: z.string().optional(), status: z.enum(REVIEW_STATUSES).optional(), page: z.number().int().min(1).optional() }),
  loaderDeps: ({ search }) => search,
  loader: async ({ params, deps }) => {
    try { return await listReviews({ data: { teamSlug: params.teamSlug, ...deps } }) }
    catch (e) { if (isAppError(e, 'NOT_FOUND')) throw notFound(); throw e }   // errors → global boundary
  },
})
// write: in a component — useAction toasts errors (AppError message), invalidates loaders, toasts success
const save = useAction(updateSettings, { success: 'Settings saved' })
<Button disabled={save.pending} onClick={() => save.run({ data: { teamSlug: team.slug, patch } })}>Save</Button>
```

- Use `useAction` (`@/hooks/use-action`) for every mutation. `run` never throws; it resolves `undefined`
  on failure. Pass `onError` to show the message inline instead (forms), `invalidate: false` to skip refetch.
- Toast copy repeats the verb in past tense: button "Remove provider" → toast "Provider removed".
  Errors toast the server's message; don't wrap it in "Error: …". Use `toast` from `sonner` directly only
  for client-only events.
- Destructive actions go through `<ConfirmDialog>` (add `confirmText={team.slug}` for irreversible ones).
- List state (search, filters, page) lives in the URL via `validateSearch`; debounce the search box with
  `useDebouncedValue` before navigating.
- Forms: shadcn `FieldGroup`/`Field`/`FieldLabel`/`FieldDescription`/`FieldError`, `data-invalid` on
  `Field` + `aria-invalid` on the control; validate with the same zod schema the server fn exports.
- Links to `/api/*` (sign-in, install, logout) are plain `<a>`/`<form>`, not router `Link`.

### Shared building blocks

| Component | Where | Use |
| --- | --- | --- |
| `Page`, `PageHeader`, `Section` | `components/page.tsx` | Page column; title/description/actions; titled block. Counts in a title go in `Section count={n}` ("Members 3"), never "(3)" or "· 3" |
| `NavTabs` | `components/page.tsx` | Link tabs for layout routes (`items: { label, to, params, exact? }[]`) |
| `PlaceholderPanel` | `components/page.tsx` | Placeholder stand-in. **Delete it** when your page is real |
| `StatGrid`, `StatTile` | `components/stat-tile.tsx` | Row of numbers; `delta` + `tone` for comparisons, `loading` skeleton |
| `EmptyState` | `components/empty-state.tsx` | Icon, title, what to do next, an action |
| `SeverityBadge` (`compact` = pips only), `SeverityPips`, `severityBg()` | `components/status.tsx` | Finding severity: 4/3/2/1 pips + label |
| `ReviewStatusBadge`, `FindingStatusBadge`, `PrStateBadge`, `PrStateIcon`, `RiskScore`, `RoleBadge` | `components/status.tsx` | Status semantics; labels from `lib/enums.ts` |
| `FindingCard` | `components/finding-card.tsx` | A finding as posted on the PR (severity, title, body, suggestion, status) |
| `SettingRow`, `SettingsList`, `SourceTag` | `components/setting-row.tsx` | Layered settings at team/org/repo: label, description, control, provenance only when the value comes from elsewhere ("Inherited from team" / "Inherited from acme-labs" / "squash default"; nothing for a value set at this scope, and nothing at all on team settings), Reset on overridden rows (tooltip shows `resetTo`) and "Saving"/"Saved" beside the label. Pass `scope`, `source` and `sourceName` from `resolved[key]`, plus `saving`/`saved` from `useSettingsSave`. `layout`: `responsive` (default), `inline` (switches) or `stacked` (wide controls); `footer` for warnings |
| `OrgIdentity`, `RepoIdentity`, `UserIdentity`, `GitHubAvatar` | `components/identity.tsx` | Avatar + login / `owner/name` (lock when private). Pass `accountType` so personal accounts get round avatars (`accountAvatarShape()`). Truncates by default; `wrap` in page titles. No links inside; wrap them |
| `InlineCode` | `components/inline-code.tsx` | Text where `backtick spans` render as code: finding titles and bodies, summaries, rule text, copy with commands. Never render such text raw |
| `ModelSelect` | `components/model-select.tsx` | **The** model selector (agenthub's design): searchable combobox, a rail of model companies with logos, prices per 1M tokens where the provider reports them, and a typed id always accepted. Use it wherever a model is chosen; `settings/model-picker.tsx` pairs it with the provider select and loads the list lazily |
| `ProviderLogo`, `companyLabel` | `components/provider-logo.tsx` | Brand mark for a model company or provider kind (`KIND_LOGO` in `lib/model-catalog.ts`), monogram fallback. SVGs are vendored in `public/provider-logos` (see `THIRD_PARTY_NOTICES.md`); never hot-link a CDN |
| `ViewOnlyNote` | `components/view-only.tsx` | "Only team admins can …" with an eye, at the top of a read-only block for members |
| `RelativeTime`, `useNow`, `useMounted` | `components/relative-time.tsx` | "5 minutes ago", exact time on hover, live. Anything else that depends on "now" reads `useNow()` (and `useMounted()` if it changes markup); never call `Date.now()` during render, or server and browser disagree |
| `DiffBlock` (+ `parseUnifiedDiff`), `CodeBlock`, `CopyField`, `CopyButton` | `components/code.tsx` | Diffs with `annotations={{ R42: <FindingCard/> }}` (`L<n>` for the left side); code with `highlight` |
| `DataTableToolbar`, `FilterSelect`, `DataTableFrame`, `DataTablePagination`, `TableSkeleton`, `TableEmptyRow` | `components/data-table.tsx` | Tables: search + filters, framed shadcn `Table`, "21–40 of 137" pager |
| `ConfirmDialog` | `components/confirm-dialog.tsx` | Async confirm for destructive actions. With `confirmText` the input takes focus and Enter confirms |
| `FocusLayout`, `Step` | `components/focus-layout.tsx` | Single-column flows outside a team; numbered steps for real sequences |
| `CreateTeamForm` | `components/team-form.tsx` | Team creation (onboarding, /teams/new) |
| `SquashMark`, `Wordmark`, `GitHubIcon` | `components/brand.tsx` | Brand; lucide has no GitHub icon |
| `useTeam`, `useAction`, `useDebouncedValue`, `useCopy` | `hooks/` | See above |
| `pageTitle`, `shortSha` (+ existing `formatRelativeTime`, `formatNumber`, `formatUsd`, …) | `lib/format.ts` | Formatting. Deterministic on server and browser: fixed English month names, `formatDate` in UTC by default (`zone: 'local'` only after hydration), numbers with explicit `en-US` |

### Voice

- Write from the user's side: "Watch a repository", not "Enable repo sync". Sentence case everywhere.
- Buttons say what happens ("Create GitHub App", "Remove provider"); the toast echoes it ("Provider removed").
- Errors say what happened and what to do, without apology: "That sign-in link expired. Start again from this page."
- Empty states invite the next action. One dry line of wit is allowed there and in 404s ("Nothing to review
  here"); controls, labels and errors stay plain.
- British spelling in copy ("organisation", "colour"); `squash` is always lowercase, even at the start of a sentence.

### Do / don't

- **Do** compose shadcn components (`Badge`, `Alert`, `Card`, `Field`, `Skeleton`, `Empty`) before writing styled divs; `gap-*` not `space-y-*`; icons in buttons get `data-icon="inline-start"`.
- **Do** keep phones in mind: tables live in `DataTableFrame` (scrolls sideways), toolbars wrap, actions wrap under titles. Check 390px wide.
- **Do** keep severity order critical → low (`SEVERITY_RANK`) everywhere, including charts and legends.
- **Don't** add colour for decoration, gradients, or new font sizes; use `text-title`/`text-heading`/`text-sm`/`text-xs`.
- **Never** draw an accent bar down the left edge of anything: no `border-l-2`/`border-l-4` stripes, no `before:` bars, no blockquote rules, to mark a row as selected, overridden, quoted, warned or otherwise special. The owner hates them. Say it in words or with an icon, or give the block a quiet background (`bg-muted/50`).
- **Don't** label the obvious. A status tag has to tell the reader something they could not already see: "Inherited from team" does, "Set here" on the control they are looking at does not (the owner called it pointless).
- **Don't** render secrets or provider credentials back; forms for them are write-only.
- **Don't** hand-roll status pills, avatars, relative times or confirm dialogs — the blocks above exist so every page reads the same.
- **Do** use one name for one thing across pages, buttons and toasts: "Connect organisation", "Add provider",
  "Suggest rules" (the setting; "suggestions" for what it makes). Settings save inline ("Saved" on the row);
  other mutations toast.
- **Do** keep non-text contrast at 3:1 (status icons, severity pips, switch and checkbox outlines) and text
  at 4.5:1 in both themes; the tokens in `app.css` are tuned for it, so use them rather than opacity tricks.

## Inference (notes from the inference layer)

- Call models only through `getEngine(providerId)` from `@/server/inference`; `run()` resolves to a zod-validated
  `output` or throws `InferenceError` (`kind`, `retryable`, `retryAfterMs`). Branch on `kind`, never on messages.
  `humanMessage(e)` is safe to show users.
- Pass `mockOutput` in every `AgentRequest`: it is what the `mock` provider returns in dev, tests and the seed demo.
  Mock providers only work when `NODE_ENV=test` or `SQUASH_DEV_AUTH=1` (never in a build).
- A call whose answer is wanted in seconds passes `effort: 'low'` (architecture §8): each engine then asks for
  the lightest reasoning its model has. Don't send provider-specific reasoning settings from outside the engines.
- A CLI engine's `timeout` says how far the CLI had got (`timeoutWithProgress` / `stopOr` in `cli/common.ts`):
  event counts and CLI notices only. Never put model or repository text in an error message.
- Never make real inference calls in tests. `src/server/inference/testing.ts` has a scripted fake HTTP server plus
  recorded-shape Anthropic SSE / OpenAI responses; CLI engines take a `binary` path, so a shell script works as a fake.
- Provider credentials are write-only: use `providerActions` / `ProviderSummary` (masked `credentialHint`), never
  select `credentialsEnc` for anything user-facing.
- Subscription CLIs (`claude_code`, `codex`) read the checkout ONLY through squash's stdio MCP server
  `inference/cli/workspace-mcp.ts` (same `ToolRunner`/`Workspace` as the API engines); their built-in file and
  shell tools are off. Keep that file's imports to `../tools` + `../workspace`: it runs beside attacker code and
  must never touch the DB, `getEnv()` or secrets. Launch line lives in `cli/mcp.ts` (`env -i`, Bun with
  `--cwd`/`--config=/dev/null`/`--no-env-file`: Bun otherwise runs a checkout's `bunfig.toml` preload).
- Runtime needs for the CLI engines: `/usr/bin/env` (or `/bin/env`), the `bun` running squash, and
  `src/server/inference/cli/workspace-mcp.ts` + `src/server/inference/{tools,workspace}.ts` + `node_modules/zod`
  under the cwd (run the built server from the app root). Missing → `not_configured`, never a tool-less review.
- After a CLI upgrade: `SQUASH_CLI_E2E=1 bun test src/server/inference/cli/cli-e2e.test.ts` drives the real
  binaries against a fake model API (no inference, no credentials). With real credentials (costs a little):
  `SQUASH_TRY_CLAUDE_TOKEN=… bun scripts/try-engine.ts claude_code --model sonnet --dir .` — every kind and its
  env var is listed in the script header.

## Review pipeline (notes from the review area)

- Entry points: `review/events.ts` (webhook handlers), `review/jobs.ts` (`review.run`, `review.pr_closed`),
  `review/service.ts` (UI actions behind `fns/reviews.ts`). Everything the pipeline needs from other areas goes
  through `review/deps.ts`; tests swap pieces with `installHarness()` (`review/testing/harness.ts`), which also
  gives you a recording `FakeGitHub`. `GitFixture` (`review/testing/git-fixture.ts`) is a local "GitHub" repo
  with `refs/pull/<n>/head`; `review/testing/scenario.ts` builds webhook payloads.
- Never post on GitHub outside `github/publish.ts` + the `ReviewGitHub` port; all comment copy is in
  `review/render.ts` and model text must go through `sanitizeMarkdown()` (no markers, mentions or HTML).
- `reviews.skipReason` values are `SKIP_REASONS` in `src/lib/enums.ts` (with labels). Policy skips (draft,
  manual mode, already reviewed, outside contributor) create **no** row — don't count them in analytics.
- Finding status changes only through `review/resolution.ts` (conditional updates; idempotent). "Resolved"
  for metrics = `status = 'resolved'` (`fixed` or `thread_resolved`); `dismissed` is a false positive.
- `pull_requests.updatedAt` mirrors GitHub's `updated_at` (used to ignore out-of-order deliveries); don't
  touch it from other code. `pull_requests.body` holds the PR description for the prompt.
- Git for reviews only via `review/git.ts` (`git()`): hardened config, token via env only. Don't shell out to
  git elsewhere with repository content.
- Large PRs are reviewed in parts (architecture §9.3a): `review/split.ts` (`planParts`, pure and deterministic;
  one part = the single-pass review, unchanged), `review/parts.ts` (`runParts`: concurrency, per-part retries,
  time budget, fatal errors), `review/ceiling.ts` (the cost ceiling, `SQUASH_REVIEW_MAX_LINES[_MANUAL]`). Size is
  not a skip reason any more except over the ceiling or the 16 MB raw-diff cap; don't add size checks to
  `diff.ts`. Every comment about a review in parts takes its "in N parts" / "Partly reviewed" wording from
  `ReviewContext.coverage` in `review/render.ts`; a partial review must never conclude `success` or advance
  `lastReviewedSha`. Tests that need in-process part retries to be fast shorten `PART_RUN.backoffMs` (restore it).
- Large PRs wait for an explicit request (`review/large.ts`, `SQUASH_REVIEW_LARGE_PRS`, default `request`): an
  automatic trigger on a PR whose **whole** diff plans to more than one part is held back in the `review.run` job
  after the fetch, the diff and the first look, before any review call (`skipReason` `large_pr`;
  `large_review_running` when a large review of an earlier commit is still running, decided without a fetch or
  a model call). Held rows go through `recordHeldBack` (one refreshed row per PR, re-reads the trigger so a racing
  `@squash review` wins; keeps the first look's summary, risk and tokens); the notice goes above the first look, or
  without one is spliced into the sticky comment with `withSummaryNotice` (keeps an earlier summary). `@squash review` on a head
  whose automatic review is pending upgrades it (`upgradeToManual`) instead of being absorbed. E2E tests of large
  PRs ask for the review (`askForReview` in `review/e2e.test.ts`), or set `SQUASH_REVIEW_LARGE_PRS=auto`.
- The first look (`review/first-look.ts`, architecture §9.3b) is one tool-less call right after the diff whose
  risk and summary are written on the `reviews` row and posted (sticky comment with a "review in progress" line,
  check run title) before the review proper; the review's own replace them at publish. It must never fail a
  review (errors are logged; aborts propagate) and is not repeated on a retry (`storedFirstLook`). It is wanted
  within seconds: `effort: 'low'`, a small prompt (`FIRST_LOOK_BUDGET`) and `FIRST_LOOK_LIMITS` (25 s an attempt,
  two attempts, only a timeout is tried again); keep anything you add to it that cheap. The log line "first look
  in … s … (check run …, checkout …, diff …)" says where the seconds went. Any path that
  ends a review without publishing goes through `settleStickyComment`, so that line never outlives the review.
  Risk levels and their wording come from `src/lib/risk.ts` and `renderRisk`; don't format a risk elsewhere.
  In tests the harness keeps first-look calls apart: `h.firstLooks` / `h.firstLookRun`, so `h.requests` and
  `h.engineRun` stay the review's own.
- A review in parts enters the job queue's long lane (`JobContext.enterLongLane`, passed in as
  `RunOptions.enterLongLane`) before its first part: large reviews hold at most all but one `review.run` slot,
  and one that finds that share full hands its slot back and waits its turn (check run "Waiting for another large
  review"). Its part calls set `AgentRequest.background`: Codex runs one at a time per provider, and every other
  call (first looks, single-pass reviews) goes before queued background runs. On Codex a call's timeout starts
  when its turn comes, never while it queues. Tests that run a large review from inside another large review's
  engine call deadlock on the lane: run the second beside it (see "a newer explicit request stops it").
- A running review in parts is marked in-process (`markRunningReviewLarge`): a push never aborts, carries or
  supersedes it (`PendingReview.large`, `TriggerDecision.alongside`; the new review gets the `pr:<id>:alongside`
  dedupe key). At publish it is posted on its own commit with `ReviewContext.behind` (all wording in
  `render.ts`), body-only on the PR head when the commit left the PR (`Workspace.stillInPr`, or GitHub's 422), and
  still advances `lastReviewedSha`. Single-pass reviews are still discarded when the head moved.
