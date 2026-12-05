/**
 * `bun run seed` — idempotent, deterministic demo data for UI development and screenshots.
 *
 * Writes into $SQUASH_DATA_DIR/squash.db (runs migrations first). Re-running replaces the demo
 * data (team `acme`, its two orgs, demo users) with an identical set; timestamps are relative to
 * the current hour so the dashboards always look recent. Nothing outside the demo set is touched.
 *
 *   SQUASH_DATA_DIR=/tmp/squash-ui bun run seed
 *   SQUASH_DATA_DIR=/tmp/squash-ui SQUASH_DEV_AUTH=1 PORT=3100 bun run dev
 *   open http://localhost:3100/api/auth/dev-login?login=demo
 */
import { createHash } from 'node:crypto'
import { inArray } from 'drizzle-orm'
import type { FindingResolution, ReviewStatus, ReviewTrigger, RuleStatus, Severity } from '@/lib/enums'
import type { ProviderKind } from '@/lib/providers'
import { encryptJson } from '@/server/crypto'
import { closeDb, dbPath, getDb, getDbHandle } from '@/server/db/client'
import { runMigrations } from '@/server/db/migrate'
import * as s from '@/server/db/schema'

// ── deterministic RNG ───────────────────────────────────────────────────────────────────────────

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rand = mulberry32(4) // seed chosen to give ~140 reviews, ~300 findings, ~68% resolved
const int = (min: number, max: number) => Math.floor(rand() * (max - min + 1)) + min
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T
const chance = (p: number) => rand() < p
function weighted<T>(entries: ReadonlyArray<readonly [T, number]>): T {
  const total = entries.reduce((n, [, w]) => n + w, 0)
  let r = rand() * total
  for (const [v, w] of entries) {
    r -= w
    if (r <= 0) return v
  }
  return entries[entries.length - 1]?.[0] as T
}
const SEVERITY_ORDER: Severity[] = ['critical', 'high', 'medium', 'low']
const ALPHA = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
const id = (prefix: string) => `${prefix}_${Array.from({ length: 16 }, () => pick([...ALPHA])).join('')}`
const sha = () => Array.from({ length: 40 }, () => pick([...'0123456789abcdef'])).join('')

const HOUR = 3600_000
const DAY = 24 * HOUR
const NOW = Math.floor(Date.now() / HOUR) * HOUR
const at = (ms: number) => new Date(Math.min(ms, NOW))

// ── fixed cast ──────────────────────────────────────────────────────────────────────────────────

const USERS = [
  { login: 'demo', githubId: 9_000_001, name: 'Demo User', email: 'demo@example.com' },
  { login: 'alice-chen', githubId: 9_000_002, name: 'Alice Chen', email: 'alice@example.com' },
  { login: 'marcus-o', githubId: 9_000_003, name: 'Marcus Okafor', email: null },
] as const
const INVITE_LOGIN = 'jordan-kim'
const OTHER_AUTHORS = ['sofia-r', 'dev-tomas', 'hannah-w', 'k-yamamoto', 'renovate[bot]']

const ORGS = [
  { login: 'acme-inc', installationId: 9_100_001, accountId: 9_200_001 },
  { login: 'acme-labs', installationId: 9_100_002, accountId: 9_200_002 },
] as const

type RepoKind = 'api' | 'web' | 'mobile' | 'infra' | 'data' | 'docs'
const REPOS: Array<{ org: 0 | 1; name: string; kind: RepoKind; watched: boolean; private: boolean; weight: number }> = [
  { org: 0, name: 'api', kind: 'api', watched: true, private: true, weight: 10 },
  { org: 0, name: 'web', kind: 'web', watched: true, private: true, weight: 9 },
  { org: 0, name: 'billing-service', kind: 'api', watched: true, private: true, weight: 6 },
  { org: 0, name: 'auth-service', kind: 'api', watched: true, private: true, weight: 4 },
  { org: 0, name: 'mobile', kind: 'mobile', watched: true, private: true, weight: 4 },
  { org: 0, name: 'infra', kind: 'infra', watched: false, private: true, weight: 0 },
  { org: 0, name: 'docs', kind: 'docs', watched: true, private: false, weight: 1 },
  { org: 1, name: 'ml-pipeline', kind: 'data', watched: true, private: true, weight: 4 },
  { org: 1, name: 'prototype-ui', kind: 'web', watched: false, private: false, weight: 0 },
  { org: 1, name: 'data-tools', kind: 'data', watched: false, private: true, weight: 0 },
]

const PROVIDERS: Array<{ kind: ProviderKind; label: string; credentials: object; baseUrl?: string; ok?: boolean }> = [
  { kind: 'mock', label: 'Mock (dev)', credentials: {}, ok: true },
  { kind: 'anthropic', label: 'Anthropic', credentials: { apiKey: 'sk-ant-demo-not-a-real-key' }, ok: true },
  { kind: 'openai', label: 'OpenAI', credentials: { apiKey: 'sk-demo-not-a-real-key' }, ok: true },
  { kind: 'openrouter', label: 'OpenRouter', credentials: { apiKey: 'sk-or-demo-not-a-real-key' }, ok: true },
  {
    kind: 'openai_compatible',
    label: 'Ollama (office GPU box)',
    credentials: {},
    baseUrl: 'http://gpu-box.internal:11434/v1',
    ok: false,
  },
  {
    kind: 'claude_code',
    label: 'Claude Max (Alice)',
    credentials: { oauthToken: 'sk-ant-oat01-demo-not-real' },
    ok: true,
  },
  { kind: 'codex', label: 'ChatGPT Pro (Marcus)', credentials: { authJson: '{"demo":true}' } },
]
const MODELS: Record<string, string> = {
  mock: 'mock-1',
  anthropic: 'claude-sonnet-4-5',
  openai: 'gpt-5.1',
  openrouter: 'openai/gpt-5.1',
  openai_compatible: 'qwen3-coder:30b',
  claude_code: 'sonnet',
  codex: 'gpt-5.1-codex',
}

// ── realistic findings ──────────────────────────────────────────────────────────────────────────

interface FindingTemplate {
  kinds: RepoKind[]
  severity: Severity
  category: string
  title: string
  body: string
  paths: string[]
  suggestion?: string
}

const FINDINGS: FindingTemplate[] = [
  {
    kinds: ['api'],
    severity: 'critical',
    category: 'security',
    title: 'SQL query built with string interpolation',
    body: 'The `search` parameter is interpolated directly into the SQL string, so a request like `?search=%27%3B%20DROP%20TABLE%20users--` executes arbitrary SQL. Use a parameterised query.',
    paths: ['src/routes/users.ts', 'src/db/queries/search.ts', 'src/repositories/invoices.ts'],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: this is code shown to the user, not a template
    suggestion: "const rows = await db.query('SELECT * FROM users WHERE name ILIKE $1', [`%${search}%`])",
  },
  {
    kinds: ['api'],
    severity: 'critical',
    category: 'security',
    title: 'Authorization check uses the org id from the request body',
    body: '`orgId` comes from `req.body`, not from the authenticated session, so any user can update another organisation’s settings by changing the payload. Derive it from `req.auth.orgId`.',
    paths: ['src/routes/orgs/settings.ts', 'src/handlers/updateOrg.ts'],
  },
  {
    kinds: ['api'],
    severity: 'high',
    category: 'correctness',
    title: 'Missing `await` on transaction commit',
    body: '`tx.commit()` returns a promise that is never awaited. The handler responds 200 before the write is durable and errors from the commit are swallowed.',
    paths: ['src/services/payments.ts', 'src/services/refunds.ts', 'src/jobs/settle.ts'],
    suggestion: 'await tx.commit()',
  },
  {
    kinds: ['api'],
    severity: 'high',
    category: 'concurrency',
    title: 'Race between balance check and debit',
    body: 'The balance is read, checked, then debited in two separate statements without a lock. Two concurrent withdrawals can both pass the check and overdraw the account. Use `SELECT … FOR UPDATE` or a conditional `UPDATE … WHERE balance >= $1`.',
    paths: ['src/services/wallet.ts', 'src/services/credits.ts'],
  },
  {
    kinds: ['api'],
    severity: 'high',
    category: 'correctness',
    title: 'Retry loop re-sends a non-idempotent charge',
    body: 'On timeout the client retries `POST /charges` without an idempotency key, so a slow but successful first attempt results in a double charge.',
    paths: ['src/integrations/stripe.ts', 'src/services/billing/charge.ts'],
  },
  {
    kinds: ['api', 'data'],
    severity: 'medium',
    category: 'performance',
    title: 'N+1 query when loading invoice line items',
    body: 'Line items are fetched inside the `for` loop over invoices — one query per invoice. For the 500-invoice export this is 501 round trips. Batch with `WHERE invoice_id = ANY($1)`.',
    paths: ['src/services/invoices.ts', 'src/exports/csv.ts'],
  },
  {
    kinds: ['api', 'web', 'data'],
    severity: 'medium',
    category: 'correctness',
    title: 'Off-by-one in pagination cursor',
    body: 'The next cursor is built from `items[limit]`, but only `limit` items are returned, so the item at index `limit` is skipped on every page.',
    paths: ['src/lib/paginate.ts', 'src/api/list.ts'],
    suggestion: 'const nextCursor = items.length > limit ? items[limit - 1].id : null',
  },
  {
    kinds: ['api'],
    severity: 'medium',
    category: 'error-handling',
    title: 'Error from webhook signature check is ignored',
    body: '`verifySignature()` returns `false` on mismatch but the result is not checked, so unsigned payloads are processed.',
    paths: ['src/webhooks/handler.ts'],
    suggestion: "if (!verifySignature(req)) return res.status(401).send('invalid signature')",
  },
  {
    kinds: ['api', 'data'],
    severity: 'low',
    category: 'correctness',
    title: 'Timezone-naive date comparison',
    body: '`new Date(dateString)` parses `2026-03-01` as UTC midnight, but the comparison uses local time. Reports run near midnight in non-UTC regions include the wrong day.',
    paths: ['src/reports/daily.ts', 'src/utils/dates.ts'],
  },
  {
    kinds: ['api', 'infra'],
    severity: 'high',
    category: 'security',
    title: 'Secret logged on startup',
    body: 'The full config object, including `DATABASE_URL` with its password, is logged at info level during boot.',
    paths: ['src/config.ts', 'src/server.ts'],
  },
  {
    kinds: ['web'],
    severity: 'high',
    category: 'security',
    title: 'User-controlled HTML rendered without sanitisation',
    body: 'The comment body is rendered with `dangerouslySetInnerHTML`. Markdown from other users can inject `<img onerror>` and run script in the viewer’s session.',
    paths: ['src/components/CommentBody.tsx', 'src/features/notes/NoteView.tsx'],
  },
  {
    kinds: ['web', 'mobile'],
    severity: 'medium',
    category: 'correctness',
    title: 'Stale closure in effect cleanup',
    body: 'The interval callback captures `count` from the first render because it is missing from the dependency array, so the counter never advances past 1.',
    paths: ['src/hooks/usePolling.ts', 'src/components/Countdown.tsx'],
  },
  {
    kinds: ['web', 'mobile'],
    severity: 'medium',
    category: 'correctness',
    title: 'Race between two in-flight searches',
    body: 'Responses are applied in arrival order, not request order. Typing quickly can leave results for an older query on screen. Ignore responses whose query no longer matches the input.',
    paths: ['src/features/search/useSearch.ts', 'src/components/Typeahead.tsx'],
  },
  {
    kinds: ['web'],
    severity: 'low',
    category: 'accessibility',
    title: 'Icon-only button has no accessible name',
    body: 'The delete button renders only an icon, so screen readers announce it as “button”. Add `aria-label="Delete"`.',
    paths: ['src/components/FileRow.tsx', 'src/components/TableActions.tsx'],
    suggestion: '<Button variant="ghost" size="icon" aria-label="Delete file">',
  },
  {
    kinds: ['web', 'mobile'],
    severity: 'medium',
    category: 'error-handling',
    title: 'Unhandled promise rejection on save',
    body: '`onSubmit` calls `save()` without a `catch`. A 409 from the API leaves the form stuck in its submitting state with no message.',
    paths: ['src/features/settings/ProfileForm.tsx', 'src/screens/EditProfile.tsx'],
  },
  {
    kinds: ['mobile'],
    severity: 'high',
    category: 'correctness',
    title: 'Auth token read before secure storage is ready',
    body: 'On cold start `getToken()` runs before `SecureStore` has resolved, returns `null`, and the user is logged out on every launch.',
    paths: ['src/auth/session.ts', 'app/_layout.tsx'],
  },
  {
    kinds: ['infra'],
    severity: 'high',
    category: 'security',
    title: 'Security group allows 0.0.0.0/0 on the database port',
    body: 'Ingress on 5432 is open to the internet. Restrict it to the application subnets.',
    paths: ['terraform/rds.tf', 'terraform/network.tf'],
  },
  {
    kinds: ['data'],
    severity: 'high',
    category: 'correctness',
    title: 'Training and validation sets overlap',
    body: 'The split is done after `drop_duplicates()` on a column subset, so near-duplicate rows land on both sides and validation accuracy is inflated.',
    paths: ['pipelines/prepare.py', 'pipelines/split.py'],
  },
  {
    kinds: ['data'],
    severity: 'medium',
    category: 'performance',
    title: 'Whole file loaded into memory',
    body: '`pd.read_csv()` without `chunksize` loads the full 12 GB export. Stream it in chunks or use `pyarrow.dataset`.',
    paths: ['tools/export.py', 'pipelines/ingest.py'],
  },
  {
    kinds: ['data', 'api'],
    severity: 'low',
    category: 'maintainability',
    title: 'Mutable default argument',
    body: '`def collect(rows, seen=set())` shares `seen` across calls, so the second batch silently skips rows seen in the first.',
    paths: ['pipelines/dedupe.py', 'tools/collect.py'],
    suggestion: 'def collect(rows, seen=None):\n    seen = set() if seen is None else seen',
  },
  {
    kinds: ['docs'],
    severity: 'low',
    category: 'correctness',
    title: 'Code sample uses a removed API',
    body: '`client.listRepos()` was removed in v3; the sample will not run. Use `client.repos.list()`.',
    paths: ['docs/quickstart.md', 'docs/api/repos.md'],
  },
  {
    kinds: ['api', 'web', 'mobile', 'data', 'infra'],
    severity: 'medium',
    category: 'correctness',
    title: 'Null check missing after optional lookup',
    body: '`findUser()` returns `undefined` for deleted users, but `.email` is accessed unconditionally. Deleted users in the audit log crash the export.',
    paths: ['src/services/audit.ts', 'src/features/admin/UserCell.tsx', 'src/lib/notify.ts'],
  },
  {
    kinds: ['api', 'web', 'data'],
    severity: 'low',
    category: 'performance',
    title: 'Regex compiled inside a hot loop',
    body: 'The pattern is rebuilt for every line. Hoist it to module scope.',
    paths: ['src/parsers/log.ts', 'src/lib/highlight.ts', 'pipelines/parse.py'],
  },
  {
    kinds: ['api', 'infra'],
    severity: 'medium',
    category: 'reliability',
    title: 'HTTP client has no timeout',
    body: 'The upstream call uses the default (no) timeout. A hung dependency ties up a worker indefinitely; set an explicit timeout and handle it.',
    paths: ['src/integrations/geo.ts', 'src/lib/http.ts'],
  },
]

// Titles per repository, used in order and only once each (a repo that runs out starts again), so
// the lists read like real histories rather than the same five PRs on repeat.
const PR_TITLES: Record<string, string[]> = {
  api: [
    'Add org-level API tokens',
    'Paginate /v1/invoices with cursors',
    'Move session store to Redis',
    'Rate-limit password reset requests',
    'Validate request bodies with zod',
    'Refactor webhook handler into per-event modules',
    'Bump node to 22 and fix deprecations',
    'Batch invoice line-item loading',
    'Replace the hand-rolled retry/backoff in the webhook dispatcher with the shared job queue so redeliveries are deduplicated',
    'Add audit log for admin actions',
    'Return 409 on duplicate customer emails',
    'Stream large CSV exports instead of buffering',
    'Add OpenTelemetry spans to the request pipeline',
    'Drop the legacy v0 search endpoint',
    'Cache plan limits per request',
    'Soft-delete projects instead of removing rows',
    'Add a health check for the queue worker',
    'Expose usage metrics on /v1/usage',
    'Fix N+1 in the team members endpoint',
    'Support ETags on GET /v1/projects',
  ],
  'billing-service': [
    'Add idempotency keys to charge endpoint',
    'Fix currency rounding in proration',
    'Send dunning emails from the job queue',
    'Store invoice PDFs in object storage',
    'Handle Stripe invoice.payment_failed webhooks',
    'Apply coupons before tax, not after',
    'Backfill missing tax ids on customers',
    'Move pricing tables into config',
    'Retry failed payouts with backoff',
    'Show the next invoice date in the billing API',
    'Reconcile Stripe balance transactions nightly',
    'Prorate seat changes mid-cycle',
  ],
  'auth-service': [
    'Rotate refresh tokens on every use',
    'Add WebAuthn as a second factor',
    'Expire sessions after password change',
    'Lock accounts after repeated failed sign-ins',
    'Support SAML for enterprise teams',
    'Hash API tokens at rest',
    'Log sign-ins to the audit stream',
    'Shorten magic-link expiry to 15 minutes',
  ],
  web: [
    'New billing settings page',
    'Typeahead search for repositories',
    'Dark mode for dashboard charts',
    'Migrate forms to the new Field components',
    'Optimistic updates for comment reactions',
    'Fix layout shift on initial load',
    'Keyboard shortcuts for the review list',
    'Render markdown in release notes',
    'Virtualise the activity feed',
    'Empty states for the projects page',
    'Show upload progress for attachments',
    'Remember table column widths',
    'Lazy-load the code viewer',
    'Accessible names for icon buttons',
    'Move routing to file-based routes',
    'Inline editing for project names',
    'Prefetch project pages on hover',
    'Toast when a background export finishes',
  ],
  mobile: [
    'Persist auth token in secure storage',
    'Offline queue for draft notes',
    'Push notification deep links',
    'Fix crash on Android 15 back gesture',
    'Pull to refresh on the inbox',
    'Biometric unlock on launch',
    'Cache avatars on disk',
    'Haptics on swipe actions',
  ],
  'ml-pipeline': [
    'Stream CSV ingestion in chunks',
    'Deduplicate events before training split',
    'Add feature drift monitor',
    'Nightly backfill for missing partitions',
    'Pin pandas and pyarrow versions',
    'Parallelise feature extraction',
    'Track dataset versions in the run metadata',
    'Drop rows with future timestamps',
  ],
  docs: ['Update quickstart for v3 client', 'Document webhook retries', 'Add a page on rate limits'],
}
const titleIndex = new Map<string, number>()
function nextTitle(repo: string): string {
  const list = PR_TITLES[repo] ?? ['Small fixes']
  const i = titleIndex.get(repo) ?? 0
  titleIndex.set(repo, i + 1)
  return list[i % list.length] as string
}

const SUMMARIES = [
  'Adds the feature behind a flag and wires it through the service layer. Most of the change is plumbing; the risky part is the new write path.',
  'Refactors the module into smaller units without intended behaviour changes, plus a handful of bug fixes uncovered along the way.',
  'Introduces a new endpoint and its client, with tests for the happy path. Error handling around the upstream call is thin.',
  'Small, focused fix with a regression test. Low risk.',
  'Touches authentication and session handling; worth a careful look at the edge cases around expiry.',
  'Dependency bumps with the code changes needed for deprecations.',
]

// ── seed ────────────────────────────────────────────────────────────────────────────────────────

function hash(s: string) {
  return createHash('sha256').update(s).digest('hex').slice(0, 16)
}

/**
 * A GitHub-style identicon (5×5, mirrored) as an SVG data URI. Demo accounts don't exist on
 * GitHub, and real avatar URLs for made-up ids would show strangers' faces; these look like the
 * default avatars GitHub gives accounts without a photo, and need no network.
 */
function identicon(login: string): string {
  const h = createHash('sha256').update(`squash-demo:${login}`).digest()
  // Muted, mid-lightness hue from the hash (OKLCH L 0.66, C 0.11), like GitHub's own.
  const hue = ((h[0] ?? 0) / 255) * 360
  const fill = oklchHex(0.66, 0.11, hue)
  const cells: string[] = []
  for (let row = 0; row < 5; row++) {
    for (let col = 0; col < 3; col++) {
      if (((h[1 + row * 3 + col] ?? 0) & 1) === 0) continue
      for (const x of col === 2 ? [2] : [col, 4 - col])
        cells.push(`<rect x="${35 + x * 70}" y="${35 + row * 70}" width="70" height="70"/>`)
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 420"><rect width="420" height="420" fill="#f0f0f0"/><g fill="${fill}">${cells.join('')}</g></svg>`
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`
}

function oklchHex(L: number, C: number, H: number): string {
  const a = C * Math.cos((H * Math.PI) / 180)
  const b = C * Math.sin((H * Math.PI) / 180)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  const rgb = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ]
  return `#${rgb
    .map((x) => {
      const c = Math.min(1, Math.max(0, x))
      const v = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055
      return Math.round(v * 255)
        .toString(16)
        .padStart(2, '0')
    })
    .join('')}`
}

function main() {
  runMigrations()
  const db = getDb()

  let showcase: { reviewId: string; path: string } | null = null
  const counts = db.transaction((tx) => {
    // wipe previous demo data (team cascade covers members, invites, providers, settings, rules, PRs…)
    tx.delete(s.teams)
      .where(inArray(s.teams.slug, ['acme']))
      .run()
    tx.delete(s.orgs)
      .where(
        inArray(
          s.orgs.installationId,
          ORGS.map((o) => o.installationId),
        ),
      )
      .run()

    // users (upsert so existing sessions for `demo` survive a re-seed)
    const userIds: string[] = []
    for (const u of USERS) {
      const row = tx
        .insert(s.users)
        .values({
          id: id('usr'),
          githubId: u.githubId,
          login: u.login,
          name: u.name,
          email: u.email,
          avatarUrl: identicon(u.login),
          createdAt: at(NOW - 120 * DAY),
          lastLoginAt: at(NOW - int(0, 5) * DAY),
        })
        .onConflictDoUpdate({
          target: s.users.githubId,
          set: { login: u.login, name: u.name, avatarUrl: identicon(u.login) },
        })
        .returning({ id: s.users.id })
        .get()
      userIds.push(row.id)
    }
    const [demoId, aliceId, marcusId] = userIds as [string, string, string]

    // team
    const teamId = id('team')
    tx.insert(s.teams)
      .values({ id: teamId, slug: 'acme', name: 'Acme', createdById: demoId, createdAt: at(NOW - 95 * DAY) })
      .run()
    tx.insert(s.teamMembers)
      .values([
        { teamId, userId: demoId, role: 'owner', createdAt: at(NOW - 95 * DAY) },
        { teamId, userId: aliceId, role: 'admin', createdAt: at(NOW - 94 * DAY) },
        { teamId, userId: marcusId, role: 'member', createdAt: at(NOW - 60 * DAY) },
      ])
      .run()
    tx.insert(s.teamInvites)
      .values({
        id: id('inv'),
        teamId,
        githubLogin: INVITE_LOGIN,
        role: 'member',
        invitedById: demoId,
        createdAt: at(NOW - 2 * DAY),
      })
      .run()

    // orgs + repos
    const orgIds = ORGS.map((o, i) => {
      const orgId = id('org')
      tx.insert(s.orgs)
        .values({
          id: orgId,
          teamId,
          installationId: o.installationId,
          accountId: o.accountId,
          accountLogin: o.login,
          accountType: 'Organization',
          avatarUrl: identicon(o.login),
          repositorySelection: i === 0 ? 'all' : 'selected',
          createdAt: at(NOW - (93 - i * 30) * DAY),
        })
        .run()
      return orgId
    })
    const repos = REPOS.map((r, i) => {
      const repoId = id('repo')
      const org = ORGS[r.org]
      tx.insert(s.repos)
        .values({
          id: repoId,
          orgId: orgIds[r.org] as string,
          githubId: 9_300_000 + i,
          name: r.name,
          fullName: `${org.login}/${r.name}`,
          private: r.private,
          defaultBranch: 'main',
          archived: false,
          watched: r.watched,
          createdAt: at(NOW - 92 * DAY),
        })
        .run()
      return { ...r, id: repoId, fullName: `${org.login}/${r.name}` }
    })
    const repoByName = (name: string) => repos.find((r) => r.name === name) as (typeof repos)[number]

    // providers
    const providerIds: Record<string, string> = {}
    for (const p of PROVIDERS) {
      const pid = id('prov')
      providerIds[p.kind] = pid
      tx.insert(s.providers)
        .values({
          id: pid,
          teamId,
          kind: p.kind,
          label: p.label,
          credentialsEnc: encryptJson(p.credentials),
          baseUrl: p.baseUrl ?? null,
          lastTestedAt: p.ok === undefined ? null : at(NOW - int(1, 20) * DAY),
          lastTestOk: p.ok ?? null,
          lastTestError: p.ok === false ? 'connect ECONNREFUSED 10.0.4.12:11434' : null,
          createdById: pick([demoId, aliceId]),
          createdAt: at(NOW - int(30, 90) * DAY),
        })
        .run()
    }

    // settings: team defaults, an override on each org, three repo overrides
    const settingsRows: Array<typeof s.settings.$inferInsert> = [
      {
        id: id('set'),
        teamId,
        scope: 'team',
        scopeId: teamId,
        triggerMode: 'every_push',
        prSummary: true,
        riskScore: true,
        providerId: providerIds.anthropic,
        model: MODELS.anthropic,
        updatedById: demoId,
      },
      {
        id: id('set'),
        teamId,
        scope: 'org',
        scopeId: orgIds[0] as string,
        learnRules: true,
        updatedById: aliceId,
      },
      {
        id: id('set'),
        teamId,
        scope: 'org',
        scopeId: orgIds[1] as string,
        triggerMode: 'once_per_pr',
        learnRules: true,
        providerId: providerIds.openrouter,
        model: MODELS.openrouter,
        updatedById: aliceId,
      },
      {
        id: id('set'),
        teamId,
        scope: 'repo',
        scopeId: repoByName('billing-service').id,
        reviewDrafts: true,
        incremental: false,
        updatedById: aliceId,
      },
      { id: id('set'), teamId, scope: 'repo', scopeId: repoByName('docs').id, triggerMode: 'manual', riskScore: false },
      {
        id: id('set'),
        teamId,
        scope: 'repo',
        scopeId: repoByName('web').id,
        providerId: providerIds.claude_code,
        model: MODELS.claude_code,
        updatedById: demoId,
      },
    ]
    tx.insert(s.settings)
      .values(settingsRows.map((r) => ({ ...r, updatedAt: at(NOW - int(1, 40) * DAY) })))
      .run()

    // rules
    const ruleRows: Array<typeof s.rules.$inferInsert> = []
    const rule = (
      scope: 'team' | 'org' | 'repo',
      scopeId: string,
      name: string,
      content: string,
      opts: {
        globs?: string[]
        source?: 'manual' | 'learned' | 'remember'
        status?: RuleStatus
        evidence?: s.RuleEvidence
      } = {},
    ) => {
      // Suggestions waiting for review are recent: learning runs as pull requests close.
      const createdAt = at(NOW - (opts.status === 'suggested' ? int(1, 6) : int(5, 85)) * DAY)
      const ruleId = id('rule')
      ruleRows.push({
        id: ruleId,
        teamId,
        scope,
        scopeId,
        name,
        content,
        pathGlobs: opts.globs ?? [],
        source: opts.source ?? 'manual',
        status: opts.status ?? 'active',
        evidence: opts.evidence ?? null,
        createdById: opts.source === 'manual' || !opts.source ? pick([demoId, aliceId]) : null,
        createdAt,
        updatedAt: createdAt,
      })
      return ruleId
    }
    const api = repoByName('api')
    const billing = repoByName('billing-service')
    const web = repoByName('web')
    const ml = repoByName('ml-pipeline')
    rule(
      'team',
      teamId,
      'No secrets in logs',
      'Never log tokens, passwords, API keys or full connection strings. Redact before logging.',
    )
    rule(
      'team',
      teamId,
      'Parameterised SQL only',
      'All SQL must use bound parameters. Flag any query built with string concatenation or template literals.',
      { globs: ['**/*.ts', '**/*.py'] },
    )
    rule('team', teamId, 'Timeouts on outbound HTTP', 'Every outbound HTTP call must set an explicit timeout.')
    rule(
      'team',
      teamId,
      'Money is integer cents',
      'Monetary amounts are integers in minor units. Flag floating-point arithmetic on prices or balances.',
    )
    rule(
      'team',
      teamId,
      'Feature flags for risky changes',
      'New write paths in production services should be behind a feature flag.',
      { status: 'disabled' },
    )
    rule(
      'org',
      orgIds[0] as string,
      'Use the shared HTTP client',
      'Use `@acme/http` instead of raw `fetch` so retries, timeouts and tracing are consistent.',
      { globs: ['src/**'] },
    )
    rule(
      'org',
      orgIds[1] as string,
      'Notebooks are not production code',
      'Do not review `.ipynb` files for style; only flag data leaks and credentials.',
      { globs: ['**/*.ipynb'] },
    )
    rule(
      'repo',
      billing.id,
      'Idempotency keys on charges',
      'Every call that creates a charge or refund must pass an idempotency key.',
      { globs: ['src/services/billing/**', 'src/integrations/stripe.ts'] },
    )
    rule(
      'repo',
      api.id,
      'Authorize from the session',
      'Tenant ids (orgId, teamId) must come from the authenticated session, never from the request body or query.',
    )
    rule('repo', web.id, 'Accessible icon buttons', 'Icon-only buttons need an `aria-label`.', {
      globs: ['src/components/**/*.tsx'],
    })
    rule(
      'repo',
      api.id,
      'Webhook handlers must be idempotent',
      'GitHub and Stripe redeliver webhooks. Handlers must tolerate duplicates.',
      {
        source: 'remember',
        evidence: { sourceUrl: 'https://github.com/acme-inc/api/pull/412#issuecomment-1', authorLogin: 'alice-chen' },
      },
    )
    const bankersRounding = rule(
      'repo',
      billing.id,
      'Round currency with banker’s rounding',
      'Use `roundHalfEven` for currency conversions; `Math.round` biases totals upward.',
      {
        source: 'learned',
        evidence: {
          rationale: 'Two findings about rounding were fixed and a reviewer asked for half-even rounding explicitly.',
          pullRequests: [
            {
              number: 388,
              repoFullName: 'acme-inc/billing-service',
              url: 'https://github.com/acme-inc/billing-service/pull/388',
              title: 'Fix currency rounding in proration',
            },
          ],
          comments: [{ author: 'alice-chen', body: 'We always want half-even here, see finance spec §4.' }],
        },
      },
    )
    rule(
      'repo',
      ml.id,
      'Split before deduplication',
      'Deduplicate within each split after splitting, never before, to avoid leakage.',
      {
        source: 'learned',
        evidence: { rationale: 'A finding about train/validation overlap was fixed and acknowledged.' },
      },
    )
    rule(
      'repo',
      web.id,
      'Ignore requests for stale queries',
      'Search hooks must discard responses for queries that no longer match the input.',
      {
        source: 'learned',
        status: 'suggested',
        evidence: {
          rationale:
            'Race-condition findings in search hooks were resolved in 3 PRs; reviewers asked for a shared helper.',
          pullRequests: [
            {
              number: 214,
              repoFullName: 'acme-inc/web',
              url: 'https://github.com/acme-inc/web/pull/214',
              title: 'Typeahead search for repositories',
            },
            { number: 231, repoFullName: 'acme-inc/web', url: 'https://github.com/acme-inc/web/pull/231' },
          ],
          comments: [{ author: 'marcus-o', body: 'Can we make this a rule? Third time this week.' }],
        },
      },
    )
    rule(
      'team',
      teamId,
      'Verify webhook signatures before parsing',
      'Flag webhook handlers that parse or act on the body before checking its signature (`verifySignature`, `stripe.webhooks.constructEvent`). Unsigned payloads must be rejected with a 401 first.',
      {
        source: 'learned',
        status: 'suggested',
        evidence: {
          rationale:
            'Findings about unchecked webhook signatures were fixed in two repositories, and a reviewer asked for it to be checked everywhere.',
          pullRequests: [
            {
              number: 288,
              repoFullName: 'acme-inc/api',
              url: 'https://github.com/acme-inc/api/pull/288',
              title: 'Refactor webhook handler into per-event modules',
            },
            {
              number: 317,
              repoFullName: 'acme-inc/billing-service',
              url: 'https://github.com/acme-inc/billing-service/pull/317',
              title: 'Handle Stripe invoice.payment_failed webhooks',
            },
          ],
          comments: [{ author: 'alice-chen', body: 'Can squash always flag this? We have six webhook endpoints now.' }],
        },
      },
    )
    rule(
      'repo',
      api.id,
      'Await every transaction commit',
      'All `tx.commit()` and `tx.rollback()` calls must be awaited.',
      {
        source: 'learned',
        status: 'suggested',
        evidence: {
          rationale: 'A high-severity finding about an un-awaited commit was fixed in two PRs.',
          findings: [{ id: 'fnd_example', title: 'Missing `await` on transaction commit', status: 'resolved' }],
        },
      },
    )
    rule('repo', billing.id, 'Use snake_case in JSON', 'API responses use snake_case keys.', {
      source: 'learned',
      status: 'dismissed',
      evidence: { rationale: 'Inconsistent naming in two PRs.' },
    })
    tx.insert(s.rules).values(ruleRows).run()
    const activeRuleIds = ruleRows.filter((r) => r.status === 'active').map((r) => r.id as string)

    // pull requests, reviews, findings
    const watched = repos.filter((r) => r.watched && r.weight > 0)
    const authors = [...USERS.map((u) => u.login), ...OTHER_AUTHORS]
    const providerMix: Array<readonly [ProviderKind, number]> = [
      ['anthropic', 6],
      ['claude_code', 3],
      ['openrouter', 2],
      ['openai', 1],
      ['codex', 1],
    ]
    const prRows: Array<typeof s.pullRequests.$inferInsert> = []
    const reviewRows: Array<typeof s.reviews.$inferInsert> = []
    const findingRows: Array<typeof s.findings.$inferInsert> = []
    const prNumbers = new Map<string, number>()

    for (let i = 0; i < 70; i++) {
      const repo = weighted(watched.map((r) => [r, r.weight] as const))
      // skew toward recent days: more activity lately
      const ageDays = Math.floor(90 * rand() ** 1.4)
      const createdAt = NOW - ageDays * DAY - int(0, 20) * HOUR
      const number = (prNumbers.get(repo.id) ?? int(180, 420)) + int(1, 6)
      prNumbers.set(repo.id, number)
      const title = nextTitle(repo.name)
      const state =
        ageDays < 4
          ? weighted([
              ['open', 7],
              ['merged', 2],
              ['closed', 1],
            ] as const)
          : weighted([
              ['merged', 8],
              ['closed', 1],
              ['open', 1],
            ] as const)
      const author = pick(authors)
      const prId = id('pr')
      const draft = state === 'open' && chance(0.15)
      let headSha = sha()
      const closedAt = state === 'open' ? null : createdAt + int(4, 120) * HOUR
      const mergedAt = state === 'merged' ? closedAt : null

      // reviews for this PR
      const nReviews = weighted([
        [1, 31],
        [2, 36],
        [3, 21],
        [4, 12],
      ] as const)
      let t = createdAt + int(1, 8) * 60_000
      let lastReviewedSha: string | null = null
      let lastRisk: number | null = null
      const openFindingsOnPr: Array<typeof s.findings.$inferInsert> = []
      const repoProvider: ProviderKind =
        repo.org === 1 ? 'openrouter' : repo.name === 'web' ? 'claude_code' : weighted(providerMix)

      for (let r = 0; r < nReviews; r++) {
        if (closedAt && t > closedAt) break
        // No reviews from the future (they would all clamp to "now" and pile up at the top).
        if (r > 0 && t > NOW - 20 * 60_000) break
        const isLast = r === nReviews - 1
        const trigger: ReviewTrigger = r === 0 ? (draft ? 'manual' : 'opened') : chance(0.15) ? 'manual' : 'push'
        let status: ReviewStatus = weighted([
          ['completed', 88],
          ['failed', 4],
          ['skipped', 4],
          ['superseded', 4],
        ] as const)
        if (isLast && state === 'open' && ageDays === 0 && chance(0.5)) {
          status = chance(0.5) ? 'running' : 'queued'
          // In flight means just now (the real now, not the hour NOW is rounded to): a review
          // "running" for an hour would look broken.
          t = Math.max(t, Date.now() - int(2, 6) * 60_000)
        }
        const inFlight = status === 'running' || status === 'queued'
        const providerKind = status === 'skipped' ? null : repoProvider
        const reviewId = id('rev')
        const mode = r === 0 || !lastReviewedSha ? 'full' : 'incremental'
        const startedAt = status === 'queued' || status === 'skipped' ? null : t + int(5, 60) * 1000
        const durationMs = status === 'completed' || status === 'failed' ? int(35, 420) * 1000 : null
        const finishedAt =
          startedAt && durationMs
            ? startedAt + durationMs
            : status === 'skipped' || status === 'superseded'
              ? t + 2000
              : null
        const inputTokens = status === 'completed' ? int(18_000, 240_000) : null
        const outputTokens = status === 'completed' ? int(1_500, 14_000) : null
        // Only OpenRouter reports a price with its responses (architecture §8); others report tokens only.
        const costUsd =
          inputTokens && outputTokens && providerKind === 'openrouter'
            ? Math.round(((inputTokens / 1e6) * 3 + (outputTokens / 1e6) * 15) * 10_000) / 10_000
            : null
        let risk: number | null = null
        let rationale: string | null = null

        // resolve some still-open findings from earlier reviews
        if (status === 'completed') {
          for (const f of openFindingsOnPr) {
            if (f.status === 'open' && chance(0.45)) {
              f.status = 'resolved'
              f.resolution = 'fixed'
              f.resolvedAt = at(finishedAt ?? t)
              f.resolvedInReviewId = reviewId
            }
          }
        }

        let findingsCount = 0
        if (status === 'completed') {
          const n =
            mode === 'full'
              ? weighted([
                  [0, 5],
                  [1, 10],
                  [2, 18],
                  [3, 22],
                  [4, 20],
                  [5, 14],
                  [6, 11],
                ] as const)
              : weighted([
                  [0, 18],
                  [1, 28],
                  [2, 30],
                  [3, 24],
                ] as const)
          // Distinct issues per review, and nothing already open on this PR raised again.
          const stillOpen = new Set(openFindingsOnPr.filter((f) => f.status === 'open').map((f) => f.title))
          const pool = FINDINGS.filter((f) => f.kinds.includes(repo.kind) && !stillOpen.has(f.title))
          for (let i = pool.length - 1; i > 0; i--) {
            const j = Math.floor(rand() * (i + 1))
            ;[pool[i], pool[j]] = [pool[j] as FindingTemplate, pool[i] as FindingTemplate]
          }
          const raised: Severity[] = []
          let worstSeverity: Severity = 'low'
          let worstPath = ''
          for (let k = 0; k < Math.min(n, pool.length); k++) {
            const tpl = pool[k] as FindingTemplate
            raised.push(tpl.severity)
            const path = pick(tpl.paths)
            if (raised.length === 1 || SEVERITY_ORDER.indexOf(tpl.severity) < SEVERITY_ORDER.indexOf(worstSeverity)) {
              worstSeverity = tpl.severity
              worstPath = path
            }
            const line = int(12, 420)
            const fRow: typeof s.findings.$inferInsert = {
              id: id('fnd'),
              teamId,
              repoId: repo.id,
              pullRequestId: prId,
              reviewId,
              fingerprint: hash(`${repo.id}:${path}:${tpl.title}`),
              path,
              startLine: chance(0.3) ? line - int(1, 6) : null,
              line,
              side: 'RIGHT',
              severity: tpl.severity,
              category: tpl.category,
              title: tpl.title,
              body: tpl.body,
              suggestion: tpl.suggestion ?? null,
              ruleId: chance(0.12) ? pick(activeRuleIds) : null,
              status: 'open',
              githubCommentId: 9_400_000_000 + findingRows.length,
              githubThreadId: `PRRT_kwDO${hash(`thread${findingRows.length}`)}`,
              reactionsUp: chance(0.25) ? int(1, 3) : 0,
              reactionsDown: 0,
              createdAt: at(finishedAt ?? t),
            }
            findingRows.push(fRow)
            openFindingsOnPr.push(fRow)
            findingsCount++
          }
          // Risk follows what was found: a critical finding never sits under "2/10".
          const worst = raised.length ? Math.min(...raised.map((sev) => SEVERITY_ORDER.indexOf(sev))) : 4
          risk = [int(8, 9), int(6, 8), int(4, 6), int(2, 4), int(1, 3)][worst] ?? 2
          rationale = raised.length
            ? risk >= 6
              ? `The ${worstSeverity} issue in \`${worstPath}\` needs a fix before this merges; the rest is routine.`
              : risk >= 4
                ? `Moderate surface area; the change to \`${worstPath}\` deserves a second look.`
                : 'Small, well-contained change with only minor notes.'
            : 'Small, well-contained change; nothing stood out.'
          lastReviewedSha = headSha
          lastRisk = risk
        }

        reviewRows.push({
          id: reviewId,
          teamId,
          repoId: repo.id,
          pullRequestId: prId,
          trigger,
          requestedBy: trigger === 'manual' ? pick(USERS).login : null,
          status,
          skipReason:
            status === 'skipped'
              ? pick(['diff_too_large', 'no_changes', 'diff_too_large', 'cancelled'] as const)
              : null,
          mode: status === 'skipped' ? null : mode,
          baseSha: sha(),
          headSha,
          providerId: providerKind ? providerIds[providerKind] : null,
          providerKind,
          model: providerKind ? MODELS[providerKind] : null,
          summary: status === 'completed' ? pick(SUMMARIES) : null,
          riskScore: risk,
          riskRationale: rationale,
          findingsCount,
          inputTokens,
          outputTokens,
          costUsd,
          durationMs,
          error:
            status === 'failed'
              ? pick([
                  'Provider returned 529 (overloaded) after 3 retries',
                  'Timed out after 15 minutes',
                  'Model output did not match the review schema',
                ])
              : null,
          checkRunId: status === 'completed' ? 9_500_000_000 + reviewRows.length : null,
          githubReviewId: status === 'completed' && findingsCount ? 9_600_000_000 + reviewRows.length : null,
          createdAt: inFlight ? new Date(t) : at(t),
          startedAt: startedAt ? (inFlight ? new Date(startedAt) : at(startedAt)) : null,
          finishedAt: finishedAt ? at(finishedAt) : null,
        })

        headSha = sha()
        t += int(1, 16) * HOUR
      }

      // when a PR closes, most remaining findings were dealt with on GitHub. Only what the pipeline can
      // write: a human resolving the thread (`fixed` only ever comes from a later review, above).
      for (const f of openFindingsOnPr) {
        if (f.status !== 'open') continue
        const done = state === 'open' ? 0.15 : 0.6
        if (chance(done)) {
          const resolution: FindingResolution = 'thread_resolved'
          f.status = 'resolved'
          f.resolution = resolution
          f.resolvedAt = at((closedAt ?? NOW) - int(0, 3) * HOUR)
        } else if (chance(0.3)) {
          f.status = 'dismissed'
          f.resolution = 'reaction'
          f.reactionsDown = 1
          f.resolvedAt = at((closedAt ?? NOW) - int(0, 6) * HOUR)
        }
      }

      prRows.push({
        id: prId,
        teamId,
        repoId: repo.id,
        number,
        githubId: 9_700_000_000 + i,
        title,
        authorLogin: author,
        authorAvatarUrl: identicon(author),
        state,
        draft,
        baseRef: repo.kind === 'docs' ? 'main' : chance(0.1) ? 'release/2026.12' : 'main',
        headRef: `${author.replace('[bot]', '')}/${title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .slice(0, 40)}`,
        headSha,
        isFork: repo.private ? false : chance(0.3),
        lastReviewedSha,
        summaryCommentId: lastReviewedSha ? 9_800_000_000 + i : null,
        riskScore: lastRisk,
        createdAt: at(createdAt),
        updatedAt: at(Math.min(t, NOW)),
        closedAt: closedAt ? at(closedAt) : null,
        mergedAt: mergedAt ? at(mergedAt) : null,
      })
    }

    // ── the showcase: one recent pull request reviewed twice, written by hand ──────────────────────
    // A coherent story for the README's review screenshot: mixed severities, suggestions, a finding
    // fixed by the next push and one dismissed as wrong.
    {
      const repo = billing
      const number = (prNumbers.get(repo.id) ?? 400) + 3
      const prId = id('pr')
      const author = 'sofia-r'
      const title = 'Support partial refunds'
      const opened = NOW - 6 * HOUR + 12 * 60_000
      const base = sha()
      const first = sha()
      const second = sha()
      const r1 = id('rev')
      const r2 = id('rev')
      const r1Start = opened + 2 * 60_000
      const r1End = r1Start + 3 * 60_000 + 41_000
      const r2Start = NOW - 47 * 60_000
      const r2End = r2Start + 1 * 60_000 + 52_000
      const anthropic = providerIds.anthropic as string
      const finding = (
        reviewId: string,
        at_: number,
        f: Pick<
          typeof s.findings.$inferInsert,
          'path' | 'line' | 'startLine' | 'severity' | 'category' | 'title' | 'body' | 'suggestion' | 'ruleId'
        > &
          Partial<typeof s.findings.$inferInsert>,
      ) => {
        const row: typeof s.findings.$inferInsert = {
          id: id('fnd'),
          teamId,
          repoId: repo.id,
          pullRequestId: prId,
          reviewId,
          fingerprint: hash(`${repo.id}:${f.path}:${f.title}`),
          side: 'RIGHT',
          status: 'open',
          githubCommentId: 9_400_000_000 + findingRows.length,
          githubThreadId: `PRRT_kwDO${hash(`thread${findingRows.length}`)}`,
          reactionsUp: 0,
          reactionsDown: 0,
          createdAt: at(at_),
          ...f,
        }
        findingRows.push(row)
        return row
      }
      finding(r1, r1End, {
        path: 'src/services/refunds.ts',
        startLine: 84,
        line: 91,
        severity: 'critical',
        category: 'security',
        title: 'Refund amount is never checked against what was captured',
        body: '`amount` comes straight from the request body and goes to `stripe.refunds.create()`. Nothing compares it with what is left to refund on the charge, so a refund can exceed the original payment: Stripe rejects some of these, but refunds against charges with several captures go through.',
        suggestion:
          "const remaining = charge.amountCaptured - charge.amountRefunded\nif (amount <= 0 || amount > remaining) {\n  throw new HttpError(422, 'Refund must be between 1 and the amount left to refund')\n}",
        ruleId: null,
        status: 'resolved',
        resolution: 'fixed',
        resolvedAt: at(r2End),
        resolvedInReviewId: r2,
      })
      finding(r1, r1End, {
        path: 'src/repositories/charges.ts',
        startLine: 41,
        line: 48,
        severity: 'high',
        category: 'concurrency',
        title: 'Two partial refunds can both pass the balance check',
        body: '`amountRefunded` is read, compared and written back in separate statements. Two refunds submitted together both see the old balance and both succeed. Make the check part of the write with a conditional `UPDATE`.',
        suggestion:
          "const { rowCount } = await tx.query(\n  `UPDATE charges SET amount_refunded = amount_refunded + $1\n   WHERE id = $2 AND amount_refunded + $1 <= amount_captured`,\n  [amount, chargeId],\n)\nif (rowCount === 0) throw new HttpError(409, 'Refund exceeds the amount left on the charge')",
        ruleId: null,
      })
      finding(r1, r1End, {
        path: 'src/services/refunds.ts',
        startLine: null,
        line: 112,
        severity: 'high',
        category: 'correctness',
        title: 'Refund is recorded before Stripe confirms it',
        body: 'The `refunds` row is inserted before `stripe.refunds.create()` and is not rolled back when Stripe declines, so a failed refund still shows as refunded on the invoice. Insert inside the same transaction, after the Stripe call succeeds.',
        suggestion: null,
        ruleId: null,
      })
      finding(r1, r1End, {
        path: 'src/services/billing/proration.ts',
        startLine: 55,
        line: 58,
        severity: 'medium',
        category: 'correctness',
        title: 'Proration rounds every line, then adds them up',
        body: '`Math.round` on each line item drifts by up to a cent per line, and rounds halves up. Sum the exact amounts and round once, half-even, as the rule for this repository asks.',
        suggestion: 'const total = roundHalfEven(lines.reduce((sum, line) => sum + line.amount * line.ratio, 0))',
        ruleId: bankersRounding,
      })
      finding(r1, r1End, {
        path: 'src/routes/refunds.ts',
        startLine: null,
        line: 23,
        severity: 'low',
        category: 'maintainability',
        title: 'Refund reason accepts any string',
        body: 'Stripe only accepts `duplicate`, `fraudulent` or `requested_by_customer`; anything else fails at the API call with a 400. Validate it with an enum in the request schema.',
        suggestion: "reason: z.enum(['duplicate', 'fraudulent', 'requested_by_customer']).optional(),",
        ruleId: null,
        status: 'dismissed',
        resolution: 'reaction',
        reactionsDown: 1,
        resolvedAt: at(NOW - 2 * HOUR),
      })
      finding(r2, r2End, {
        path: 'src/services/refunds.ts',
        startLine: null,
        line: 97,
        severity: 'medium',
        category: 'error-handling',
        title: 'Stripe errors surface as 500s',
        body: 'The new amount check throws a 422, but a `StripeInvalidRequestError` from `refunds.create()` still escapes as an unhandled 500. Map it to a 422 with Stripe’s message so the dashboard can show why.',
        suggestion: null,
        ruleId: null,
      })
      const review = (
        rid: string,
        r: Pick<typeof s.reviews.$inferInsert, 'trigger' | 'mode' | 'baseSha' | 'headSha' | 'summary' | 'riskScore'> & {
          start: number
          end: number
          findings: number
          tokens: [number, number]
          rationale: string
        },
      ) =>
        reviewRows.push({
          id: rid,
          teamId,
          repoId: repo.id,
          pullRequestId: prId,
          trigger: r.trigger,
          requestedBy: null,
          status: 'completed',
          skipReason: null,
          mode: r.mode,
          baseSha: r.baseSha,
          headSha: r.headSha,
          providerId: anthropic,
          providerKind: 'anthropic',
          model: MODELS.anthropic,
          summary: r.summary,
          riskScore: r.riskScore,
          riskRationale: r.rationale,
          findingsCount: r.findings,
          inputTokens: r.tokens[0],
          outputTokens: r.tokens[1],
          costUsd: null,
          durationMs: r.end - r.start,
          error: null,
          checkRunId: 9_500_000_000 + reviewRows.length,
          githubReviewId: 9_600_000_000 + reviewRows.length,
          createdAt: at(r.start - 20_000),
          startedAt: at(r.start),
          finishedAt: at(r.end),
        })
      const summary =
        'Adds partial refunds: a `POST /v1/charges/:id/refunds` endpoint, a `refunds` table and proration for invoices with several line items. The Stripe call and the bookkeeping around it carry the risk; the endpoint and schema are straightforward.'
      review(r1, {
        trigger: 'opened',
        mode: 'full',
        baseSha: base,
        headSha: first,
        summary,
        riskScore: 8,
        rationale: 'Moves money, and the refund path has no tests for concurrent requests or Stripe failures.',
        start: r1Start,
        end: r1End,
        findings: 5,
        tokens: [148_212, 9_604],
      })
      review(r2, {
        trigger: 'push',
        mode: 'incremental',
        baseSha: first,
        headSha: second,
        summary,
        riskScore: 7,
        rationale: 'The amount check is in; concurrent refunds and failed Stripe calls are still unhandled.',
        start: r2Start,
        end: r2End,
        findings: 1,
        tokens: [41_380, 3_215],
      })
      prRows.push({
        id: prId,
        teamId,
        repoId: repo.id,
        number,
        githubId: 9_700_000_000 + 999,
        title,
        authorLogin: author,
        authorAvatarUrl: identicon(author),
        state: 'open',
        draft: false,
        baseRef: 'main',
        headRef: `${author}/partial-refunds`,
        headSha: second,
        isFork: false,
        lastReviewedSha: second,
        summaryCommentId: 9_800_000_999,
        riskScore: 7,
        createdAt: at(opened),
        updatedAt: at(r2Start - 60_000),
        closedAt: null,
        mergedAt: null,
      })
      showcase = { reviewId: r1, path: `/t/acme/reviews/${r1}` }
    }

    tx.insert(s.pullRequests).values(prRows).run()
    for (let i = 0; i < reviewRows.length; i += 200)
      tx.insert(s.reviews)
        .values(reviewRows.slice(i, i + 200))
        .run()
    for (let i = 0; i < findingRows.length; i += 200)
      tx.insert(s.findings)
        .values(findingRows.slice(i, i + 200))
        .run()

    return { prs: prRows.length, reviews: reviewRows.length, findings: findingRows.length }
  })

  const sqlite = getDbHandle().sqlite
  const q = (table: string, where = '') =>
    (sqlite.query(`select count(*) as n from ${table} ${where}`).get() as { n: number }).n
  const resolved = q('findings', "where status = 'resolved'")
  const dismissed = q('findings', "where status = 'dismissed'")
  const total = q('findings')
  console.log(`[squash] seeded ${dbPath()}`)
  console.table({
    users: q('users'),
    teams: q('teams'),
    team_members: q('team_members'),
    team_invites: q('team_invites', 'where accepted_at is null and revoked_at is null'),
    orgs: q('orgs'),
    repos: q('repos'),
    'repos (watched)': q('repos', 'where watched = 1'),
    providers: q('providers'),
    settings: q('settings'),
    rules: q('rules'),
    'rules (suggested)': q('rules', "where status = 'suggested'"),
    pull_requests: counts.prs,
    reviews: counts.reviews,
    findings: total,
    'findings resolved': `${resolved} (${Math.round((resolved / total) * 100)}%)`,
    'findings dismissed': dismissed,
    'findings open': total - resolved - dismissed,
  })
  console.log('[squash] sign in with SQUASH_DEV_AUTH=1: /api/auth/dev-login?login=demo')
  if (showcase) console.log(`[squash] showcase review (README screenshot): ${(showcase as { path: string }).path}`)
  closeDb()
}

main()
