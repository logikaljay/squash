#!/usr/bin/env bun
/**
 * `bun run e2e` — squash as one running system.
 *
 * Builds the app (skip with --no-build), starts the PRODUCTION server (`bun serve.ts`, NODE_ENV=
 * production) on a spare port with a temporary data dir, configured only through environment
 * variables, against:
 *   - a fake GitHub (scripts/e2e/fake-github.ts): App JWT + installation tokens, OAuth with PKCE,
 *     the REST/GraphQL endpoints squash uses, and the repository as a real git remote over smart
 *     HTTP (`git http-backend`) that the review workspace clones and fetches;
 *   - a fake OpenAI-compatible model (scripts/e2e/fake-model.ts) behind squash's real
 *     `openai_compatible` engine. The `mock` provider is (by design) unavailable in a production
 *     build, so this is the honest way to run a model there; it also runs the real tool loop.
 *
 * Then it drives squash only from the outside: GitHub sign-in (OAuth), server functions over HTTP
 * (the way the browser calls them), the App install redirect, and signed webhooks. It asserts on
 * what squash posted to "GitHub" and on what the server functions report.
 *
 *   bun run e2e              # build + run (≈ 30 s)
 *   bun run e2e --no-build   # reuse dist/
 *   bun run e2e --keep       # keep the temp dir (data dir, logs, git repos) for inspection
 *
 * Needs `git` (with `git http-backend`). No network, no credentials, no real inference.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type CheckRun, FakeGitHub, gitEnv, type ReviewComment } from './e2e/fake-github'
import { FakeModel } from './e2e/fake-model'
import { ServerFns, serverFnIds } from './e2e/rpc'

const ROOT = path.resolve(import.meta.dir, '..')
const args = new Set(process.argv.slice(2))
const started = Date.now()

// ── tiny test harness ───────────────────────────────────────────────────────────────────────────

let checks = 0
function check(cond: unknown, what: string, detail?: unknown): asserts cond {
  checks++
  if (!cond) {
    const extra = detail === undefined ? '' : `\n    ${JSON.stringify(detail, null, 2)?.split('\n').join('\n    ')}`
    throw new Error(`✗ ${what}${extra}`)
  }
}
function eq<T>(actual: T, expected: T, what: string): void {
  check(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  )
}
function step(name: string): void {
  console.log(`\n▸ ${name}  (${((Date.now() - started) / 1000).toFixed(1)}s)`)
}
function ok(what: string): void {
  console.log(`  ✓ ${what}`)
}
async function until<T>(
  what: string,
  fn: () => T | undefined | Promise<T | undefined>,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  for (;;) {
    try {
      const v = await fn()
      if (v !== undefined && v !== false && v !== null) return v as T
    } catch (error) {
      last = error
    }
    if (Date.now() > deadline)
      throw new Error(`✗ timed out waiting for: ${what}${last ? ` (last error: ${String(last)})` : ''}`)
    await Bun.sleep(100)
  }
}

// ── environment ─────────────────────────────────────────────────────────────────────────────────

const tmp = mkdtempSync(path.join(tmpdir(), 'squash-e2e-'))
const dataDir = path.join(tmp, 'data')
const gitRoot = path.join(tmp, 'remote')
const work = path.join(tmp, 'work')
const home = path.join(tmp, 'home')
for (const d of [dataDir, gitRoot, work, home]) mkdirSync(d, { recursive: true })
process.env.E2E_GIT_HOME = home

const OWNER = 'acme-e2e'
const REPO = { id: 6001, name: 'shop', private: true }
const USER = { id: 9001, login: 'octo-owner' }
const gh = new FakeGitHub({ gitRoot, owner: OWNER, repo: REPO, installationId: 777, user: USER })
const model = new FakeModel()
let server: ReturnType<typeof Bun.spawn> | null = null
const logFile = path.join(tmp, 'server.log')
let serverLog = ''

function cleanup(): void {
  if (args.has('--keep')) {
    const dump = {
      requests: gh.requests,
      checkRuns: [...gh.checkRuns.values()],
      reviews: [...gh.reviews.values()],
      reviewComments: [...gh.reviewComments.values()],
      issueComments: [...gh.issueComments.values()],
      threads: [...gh.threads.values()],
      reactions: gh.reactions,
      deliveries,
      modelCalls: model.calls,
    }
    writeFileSync(path.join(tmp, 'github-state.json'), JSON.stringify(dump, null, 2))
  }
  if (server && server.exitCode === null) server.kill('SIGTERM')
  gh.stop()
  model.stop()
  if (!args.has('--keep')) rmSync(tmp, { recursive: true, force: true })
}
process.on('SIGINT', () => {
  cleanup()
  process.exit(130)
})

function git(cwd: string, ...a: string[]): string {
  const r = Bun.spawnSync(['git', ...a], { cwd, env: gitEnv() })
  if (r.exitCode !== 0) throw new Error(`git ${a.join(' ')} failed: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
  const port = s.port as number
  s.stop(true)
  return port
}

// ── the repository ──────────────────────────────────────────────────────────────────────────────

const FILES_BASE: Record<string, string> = {
  '.squash/rules.md': '# Shop rules\n\nMoney is always integer cents; never use floating point for prices.\n',
  'src/auth.ts': [
    "export interface User { id: string; role: 'admin' | 'member' }",
    '',
    'export function canDelete(user: User): boolean {',
    '  return false',
    '}',
    '',
  ].join('\n'),
  'src/pricing.ts': [
    'export function discount(price: number, percent: number): number {',
    '  return price - Math.round((price * percent) / 100)',
    '}',
    '',
  ].join('\n'),
}
const AUTH_BUGGY = FILES_BASE['src/auth.ts']?.replace(
  '  return false',
  "  if (user.role = 'admin') return true\n  return false",
)
const AUTH_FIXED = FILES_BASE['src/auth.ts']?.replace(
  '  return false',
  "  if (user.role === 'admin') return true\n  return false",
)
const PRICING_EVAL = `${FILES_BASE['src/pricing.ts']}\nexport function discountFromRequest(price: number, expr: string): number {\n  const percent = eval(expr)\n  return discount(price, percent)\n}\n`

function commit(message: string, files: Record<string, string>): string {
  for (const [p, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(work, p)), { recursive: true })
    writeFileSync(path.join(work, p), content)
  }
  git(work, 'add', '-A')
  git(work, 'commit', '--quiet', '-m', message)
  return git(work, 'rev-parse', 'HEAD')
}

/** Push the current branch and point refs/pull/<n>/head at it, like GitHub does for a PR. */
function publish(branch: string, pr?: number): string {
  git(work, 'push', '--quiet', '--force', gh.bareRepo, `HEAD:refs/heads/${branch}`)
  const sha = git(work, 'rev-parse', 'HEAD')
  if (pr) git(gh.bareRepo, 'update-ref', `refs/pull/${pr}/head`, sha)
  return sha
}

function setupRepository(): void {
  mkdirSync(path.dirname(gh.bareRepo), { recursive: true })
  git(tmp, 'init', '--quiet', '--bare', '--initial-branch=main', gh.bareRepo)
  git(gh.bareRepo, 'config', 'uploadpack.allowFilter', 'true')
  git(gh.bareRepo, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
  git(gh.bareRepo, 'config', 'http.receivepack', 'false')
  git(tmp, 'init', '--quiet', '--initial-branch=main', work)
  commit('Initial shop service', FILES_BASE)
  publish('main')
}

// ── webhooks, cookies, HTTP ─────────────────────────────────────────────────────────────────────

let squashUrl = ''
const deliveries: Array<{ event: string; action?: string; status: number; body: string }> = []

async function webhook(event: string, payload: Record<string, unknown>): Promise<{ status: number; body: string }> {
  const raw = JSON.stringify(payload)
  const signature = `sha256=${createHmac('sha256', gh.webhookSecret).update(raw).digest('hex')}`
  const res = await fetch(`${squashUrl}/api/webhooks/github`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': randomUUID(),
      'x-hub-signature-256': signature,
      'user-agent': 'GitHub-Hookshot/e2e',
    },
    body: raw,
  })
  const body = await res.text()
  deliveries.push({ event, action: payload.action as string | undefined, status: res.status, body })
  check(res.status === 200, `webhook ${event}.${String(payload.action)} answered 200`, { status: res.status, body })
  return { status: res.status, body }
}

const jar = new Map<string, string>()
function remember(res: Response): void {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(';')
    const i = (pair ?? '').indexOf('=')
    if (i > 0) jar.set((pair as string).slice(0, i).trim(), (pair as string).slice(i + 1).trim())
  }
}
const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ')

async function browse(url: string): Promise<Response> {
  const res = await fetch(url, {
    redirect: 'manual',
    headers: url.startsWith(squashUrl) ? { cookie: cookieHeader() } : {},
  })
  if (url.startsWith(squashUrl)) remember(res)
  return res
}
/** Follow redirects like a browser, across squash and the fake GitHub. Returns the final URL. */
async function navigate(url: string): Promise<string> {
  let current = url
  for (let i = 0; i < 10; i++) {
    const res = await browse(current)
    const loc = res.headers.get('location')
    if (res.status < 300 || res.status >= 400 || !loc) return current
    current = new URL(loc, current).toString()
  }
  throw new Error(`too many redirects from ${url}`)
}

// ── payloads ────────────────────────────────────────────────────────────────────────────────────

const base = () => ({
  repository: gh.repository(),
  installation: { id: 777, node_id: 'I_777' },
  organization: { login: OWNER, id: 5001 },
})
const prPayload = (action: string, n: number, extra: Record<string, unknown> = {}) => ({
  action,
  number: n,
  pull_request: gh.pullRequest(n),
  sender: { login: gh.mustPr(n).author, type: 'User' },
  ...base(),
  ...extra,
})

function openPr(n: number, branch: string, headSha: string, opts: { draft?: boolean; title: string }) {
  const now = new Date().toISOString()
  gh.prs.set(n, {
    number: n,
    id: 880_000 + n,
    title: opts.title,
    body: 'Lets admins delete items and lets the storefront send a discount expression.',
    author: 'dev-alice',
    association: 'MEMBER',
    state: 'open',
    draft: !!opts.draft,
    merged: false,
    baseRef: 'main',
    headRef: branch,
    headSha,
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    mergedAt: null,
  })
}

// ── assertions on what squash posted ────────────────────────────────────────────────────────────

const runsFor = (sha: string): CheckRun[] => [...gh.checkRuns.values()].filter((r) => r.headSha === sha)
const completedRun = (sha: string) => runsFor(sha).find((r) => r.status === 'completed')
const findingComments = (): ReviewComment[] =>
  [...gh.reviewComments.values()].filter((c) => c.inReplyToId == null && c.user.type === 'Bot')
const stickyComments = (n: number) =>
  [...gh.issueComments.values()].filter((c) => c.issueNumber === n && c.body.includes('<!-- squash:summary -->'))

async function main(): Promise<void> {
  step('build and start')
  if (!args.has('--no-build')) {
    const b = Bun.spawnSync(['bun', 'run', 'build'], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' })
    if (b.exitCode !== 0) throw new Error(`build failed:\n${b.stderr.toString()}`)
    ok('production build')
  }
  const ids = serverFnIds(path.join(ROOT, 'dist/server'))
  check(ids.size > 20, 'server function ids found in dist/server')

  gh.start()
  model.start()
  setupRepository()
  const port = await freePort()
  squashUrl = `http://127.0.0.1:${port}`
  gh.squashUrl = squashUrl

  server = Bun.spawn([process.execPath, 'serve.ts'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      TMPDIR: tmp,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(port),
      SQUASH_URL: squashUrl,
      SQUASH_SECRET: randomBytes(32).toString('hex'),
      SQUASH_DATA_DIR: dataDir,
      GITHUB_URL: gh.url,
      GITHUB_APP_ID: String(gh.appId),
      GITHUB_APP_SLUG: gh.appSlug,
      GITHUB_APP_CLIENT_ID: gh.clientId,
      GITHUB_APP_CLIENT_SECRET: gh.clientSecret,
      GITHUB_APP_PRIVATE_KEY: gh.privateKeyPem,
      GITHUB_APP_WEBHOOK_SECRET: gh.webhookSecret,
      // The fake model listens on loopback; squash refuses private provider URLs unless told.
      SQUASH_ALLOW_PRIVATE_PROVIDER_URLS: '1',
      // Learn right after a PR closes instead of 60 s later.
      SQUASH_LEARN_DELAY_SECONDS: '0',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  for (const stream of [server.stdout, server.stderr] as ReadableStream<Uint8Array>[]) {
    ;(async () => {
      const decoder = new TextDecoder()
      for await (const chunk of stream) {
        serverLog += decoder.decode(chunk)
        writeFileSync(logFile, serverLog)
      }
    })()
  }
  const health = await until('GET /api/health', async () => {
    if (server?.exitCode !== null) throw new Error(`server exited (${server?.exitCode})`)
    const r = await fetch(`${squashUrl}/api/health`).catch(() => null)
    return r?.ok ? ((await r.json()) as { ok: boolean; worker: { running: boolean } }) : undefined
  })
  check(health.ok && health.worker.running, 'health ok, worker running', health)
  ok(`production server on ${squashUrl}`)
  for (let i = 0; i < 3; i++) {
    const page = await fetch(`${squashUrl}/`)
    const csp = page.headers.get('content-security-policy') ?? ''
    const html = await page.text()
    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1]
    check(
      nonce && !csp.includes("'unsafe-inline' 'self'") && /script-src 'self' 'nonce-/.test(csp),
      'HTML has a nonce-based CSP',
      { csp },
    )
    const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>/g)].map((m) => m[1] ?? '')
    check(
      inline.filter((attrs) => !attrs.includes(`nonce="${nonce}"`)).length <= 1, // the hashed theme script
      'every inline script but the hashed theme script carries the nonce',
      { inline },
    )
    eq(page.headers.get('x-frame-options'), 'DENY', 'X-Frame-Options')
  }
  ok('security headers + CSP on pages')
  const fns = new ServerFns(squashUrl, ids, cookieHeader)

  // ── sign in with GitHub ─────────────────────────────────────────────────────────────────────
  step('sign in with GitHub (OAuth + PKCE against the fake)')
  // A fresh invite-mode instance only admits the first user with the token from the server log.
  const refused = await navigate(`${squashUrl}/api/auth/github?redirect=/`)
  check(
    refused.includes('error=first_user_token_required') && !jar.has('squash_session'),
    'first sign-in without the first-user token is refused',
    { refused },
  )
  const claimLink = /\/api\/auth\/github\?claim=([A-Za-z0-9_-]+)/.exec(serverLog)?.[1]
  check(!!claimLink, 'first sign-in link printed in the server log')
  const landed = await navigate(`${squashUrl}/api/auth/github?claim=${claimLink}&redirect=/`)
  check(jar.has('squash_session'), 'session cookie set', { landed, cookies: [...jar.keys()] })
  const me = await fns.call<{ user: { login: string } | null }>('getMe', 'GET', undefined)
  eq(me.user?.login, USER.login, 'signed-in user')
  ok(`signed in as ${USER.login}`)

  step('create a team, connect the org, add a model, watch the repo')
  const team = await fns.call<{ slug: string }>('createTeam', 'POST', { name: 'Acme E2E' })
  const teamSlug = team.slug
  // GitHub sends `installation.created` while the browser goes through the setup URL.
  const repoPayload = { id: REPO.id, name: REPO.name, full_name: gh.fullName, private: REPO.private, node_id: 'R' }
  await webhook('installation', {
    action: 'created',
    installation: gh.installation(),
    repositories: [repoPayload],
    sender: { login: USER.login, type: 'User' },
  })
  const connected = await navigate(`${squashUrl}/api/github/install?team=${teamSlug}`)
  check(connected.includes(`/t/${teamSlug}/orgs?connected=${OWNER}`), 'install redirect links the org', connected)
  check(
    gh.requests.some((r) => r.path === '/api/v3/user/installations' && r.status === 200),
    'install verified with the user token',
  )
  const repoRow = await until('installation sync lists the repo', async () => {
    const page = await fns.call<{ repos: Array<{ id: string; name: string; watched: boolean }> }>('listRepos', 'GET', {
      teamSlug,
      orgLogin: OWNER,
    })
    return page.repos.find((r) => r.name === REPO.name)
  })
  await until('sync job called GET /installation/repositories', () =>
    gh.requests.some((r) => r.path === '/api/v3/installation/repositories' && r.status === 200),
  )
  ok(`org ${OWNER} connected and synced`)

  const provider = await fns.call<{ id: string }>('createProvider', 'POST', {
    teamSlug,
    kind: 'openai_compatible',
    label: 'Fake model',
    credentials: { apiKey: 'sk-e2e-not-a-real-key' },
    baseUrl: model.url,
  })
  await fns.call('updateSettings', 'POST', {
    teamSlug,
    patch: { model: { providerId: provider.id, model: 'fake-reviewer' }, learnRules: true },
  })
  await fns.call('setRepoWatched', 'POST', { teamSlug, repoId: repoRow.id, watched: true })
  ok('provider created, team model + learnRules set, repo watched')

  // ── PR opened → full review ────────────────────────────────────────────────────────────────
  step('pull_request.opened → full review')
  git(work, 'checkout', '--quiet', '-b', 'feature/admin-delete')
  commit('Let admins delete; discount from request', {
    'src/auth.ts': AUTH_BUGGY as string,
    'src/pricing.ts': PRICING_EVAL,
  })
  const head1 = publish('feature/admin-delete', 1)
  openPr(1, 'feature/admin-delete', head1, { title: 'Admin delete and request discounts' })
  await webhook('pull_request', prPayload('opened', 1))
  const run1 = await until('check run for head 1 completed', () => completedRun(head1))
  eq(runsFor(head1).length, 1, 'one check run for head 1')
  eq(run1.name, 'squash', 'check run name')
  eq(run1.history[0]?.status, 'in_progress', 'check run created in progress')
  eq(run1.conclusion, 'neutral', 'check run concludes neutral with open findings')
  check(run1.detailsUrl?.startsWith(`${squashUrl}/t/${teamSlug}/reviews/`), 'check run links to the review', run1)

  check(gh.gitTokens.length > 0, 'git fetched over HTTP with an installation token')
  const reviewCall = model.calls.find((c) => c.kind === 'review')
  check(reviewCall, 'the model was called for the review')
  check(
    reviewCall.tools.includes('read_file') && reviewCall.tools.includes('submit_result'),
    'tools offered',
    reviewCall.tools,
  )
  const toolResult = model.calls
    .flatMap((c) => c.messages)
    .find((m) => m.role === 'tool' && String(m.content).includes("user.role = 'admin'"))
  check(toolResult, 'read_file returned the PR head from the checkout')
  const promptText = String(reviewCall.messages.find((m) => m.role === 'user')?.content ?? '')
  check(promptText.includes('Money is always integer cents'), 'repo rule file reached the prompt')
  const systemText = String(reviewCall.messages.find((m) => m.role === 'system')?.content ?? '')
  check(systemText.includes('Investigate before you report'), 'tool-using run gets the investigate instructions')

  const reviews1 = [...gh.reviews.values()].filter((r) => r.pullNumber === 1)
  eq(reviews1.length, 1, 'one GitHub review posted')
  eq(reviews1[0]?.event, 'COMMENT', 'review event')
  const inline = findingComments()
  eq(inline.length, 2, 'two inline finding comments')
  for (const c of inline) {
    check(/<!-- squash:finding:fnd_[A-Za-z0-9]+ -->/.test(c.body), 'inline comment carries the finding marker', c.body)
    check(gh.commentableLines('main', head1).has(`${c.path}:${c.side}:${c.line}`), 'anchored on a diff line', c)
  }
  const assignComment = inline.find((c) => c.path === 'src/auth.ts')
  const evalComment = inline.find((c) => c.path === 'src/pricing.ts')
  check(
    assignComment && evalComment,
    'one finding per planted bug',
    inline.map((c) => c.path),
  )
  eq(assignComment.line, 4, 'assignment finding on src/auth.ts:4')
  const sticky1 = stickyComments(1)
  eq(sticky1.length, 1, 'one sticky summary comment')
  const stickyBody = sticky1[0]?.body ?? ''
  check(stickyBody.includes('Adds an admin-only delete check'), 'sticky comment has the summary', stickyBody)
  check(stickyBody.includes('**High risk** (7/10).'), 'sticky comment has the risk, level first', stickyBody)
  check(!stickyBody.includes('Review in progress'), 'the finished review no longer says it is running', stickyBody)

  // the first look: one call without file tools before the review, posted while the review ran
  const kinds1 = model.calls.map((c) => c.kind)
  check(
    kinds1.indexOf('first_look') !== -1 && kinds1.indexOf('first_look') < kinds1.indexOf('review'),
    'the first look went to the model before the review',
    kinds1,
  )
  const firstLookCall = model.calls.find((c) => c.kind === 'first_look')
  eq(firstLookCall?.tools, ['submit_result'], 'the first look has no file tools')
  const firstPosted = sticky1[0]?.versions[0] ?? ''
  check(
    firstPosted.includes('**High risk** (8/10).') &&
      firstPosted.includes('A first look: this pull request changes 2 files') &&
      firstPosted.includes(`**Review in progress** on \`${head1.slice(0, 7)}\``),
    'the comment was first posted with the first look, saying the review was still running',
    firstPosted,
  )
  check(
    run1.history.some((x) => x.status === 'in_progress' && x.title === 'High risk (8/10) · reviewing…'),
    'the check run said the risk while the review ran',
    run1.history,
  )
  ok('check run, 2 anchored inline comments with markers, sticky summary with risk, first look posted first')

  const list1 = await fns.call<{ items: Array<{ id: string; status: string; findingsCount: number }> }>(
    'listReviews',
    'GET',
    { teamSlug },
  )
  eq(list1.items.length, 1, 'one review row')
  const review1Id = list1.items[0]?.id as string
  eq(list1.items[0]?.status, 'completed', 'review 1 completed')

  // ── second push fixes the planted assignment bug → incremental review ──────────────────────
  step('pull_request.synchronize (fix) → incremental review resolves the finding')
  commit('Compare the role instead of assigning it', { 'src/auth.ts': AUTH_FIXED as string })
  const head2 = publish('feature/admin-delete', 1)
  gh.mustPr(1).headSha = head2
  gh.touch(1)
  await webhook('pull_request', prPayload('synchronize', 1, { before: head1, after: head2 }))
  const run2 = await until('check run for head 2 completed', () => completedRun(head2))
  eq(run2.conclusion, 'neutral', 'head 2: eval finding still open → neutral')
  const thread1 = gh.threadOf(assignComment.id)
  check(thread1?.resolved, 'the fixed finding’s thread was resolved on GitHub', thread1)
  check(!gh.threadOf(evalComment.id)?.resolved, 'the other thread stays open')
  const replies = [...gh.reviewComments.values()].filter((c) => c.inReplyToId === assignComment.id)
  check(
    replies.length === 1 && replies[0]?.body.includes(head2.slice(0, 7)),
    '"Fixed in <sha>" reply in the thread',
    replies,
  )
  eq(findingComments().length, 2, 'no duplicate inline comments')
  eq([...gh.reviews.values()].length, 1, 'no second GitHub review (nothing new to report)')
  const sticky2 = stickyComments(1)
  eq(sticky2.length, 1, 'still one sticky comment')
  check((sticky2[0]?.versions.length ?? 0) >= 2, 'sticky comment edited in place', sticky2[0]?.versions.length)
  const list2 = await fns.call<{ items: Array<{ id: string; mode: string | null; status: string }> }>(
    'listReviews',
    'GET',
    { teamSlug },
  )
  const review2 = list2.items.find((r) => r.id !== review1Id)
  eq(review2?.mode, 'incremental', 'second review is incremental')
  const detail1 = await fns.call<{ findings: Array<{ path: string; status: string; resolution: string | null }> }>(
    'getReview',
    'GET',
    { teamSlug, reviewId: review1Id },
  )
  const assignFinding = detail1.findings.find((f) => f.path === 'src/auth.ts')
  eq([assignFinding?.status, assignFinding?.resolution], ['resolved', 'fixed'], 'assignment finding resolved/fixed')
  ok('incremental review: finding fixed, thread resolved, sticky edited, nothing duplicated')

  // ── a human resolves the other thread ──────────────────────────────────────────────────────
  step('pull_request_review_thread.resolved by a human → finding resolved')
  const evalThread = gh.threadOf(evalComment.id)
  check(evalThread, 'thread for the eval finding exists')
  // A human explains in the thread first (learning evidence), then resolves it.
  const reply = gh.addReviewComment({
    ...evalComment,
    body: 'Intended for the internal admin tool only; the expression is validated upstream.',
    user: { login: USER.login, type: 'User' },
    inReplyToId: evalComment.id,
    reviewId: null,
  })
  await webhook('pull_request_review_comment', {
    action: 'created',
    comment: { ...gh.reviewCommentJson(reply), author_association: 'OWNER' },
    pull_request: gh.pullRequest(1),
    sender: { login: USER.login, type: 'User' },
    ...base(),
  })
  evalThread.resolved = true
  await webhook('pull_request_review_thread', {
    action: 'resolved',
    thread: {
      node_id: evalThread.nodeId,
      comments: [gh.reviewCommentJson(evalComment), gh.reviewCommentJson(reply)],
    },
    pull_request: gh.pullRequest(1),
    sender: { login: USER.login, type: 'User' },
    ...base(),
  })
  const detail1b = await fns.call<{ findings: Array<{ path: string; status: string; resolution: string | null }> }>(
    'getReview',
    'GET',
    { teamSlug, reviewId: review1Id },
  )
  const evalFinding = detail1b.findings.find((f) => f.path === 'src/pricing.ts')
  eq([evalFinding?.status, evalFinding?.resolution], ['resolved', 'thread_resolved'], 'eval finding thread_resolved')
  ok('finding resolved by the human thread resolution')

  // ── draft PR with reviewDrafts off → nothing ───────────────────────────────────────────────
  step('draft PR (reviewDrafts off) → nothing happens')
  git(work, 'checkout', '--quiet', 'main')
  git(work, 'checkout', '--quiet', '-b', 'feature/draft')
  commit('WIP: discount from request', { 'src/pricing.ts': PRICING_EVAL })
  const draftHead = publish('feature/draft', 2)
  openPr(2, 'feature/draft', draftHead, { draft: true, title: 'WIP discounts' })
  const requestsBefore = gh.requests.length
  await webhook('pull_request', prPayload('opened', 2))
  await Bun.sleep(2500)
  eq(runsFor(draftHead).length, 0, 'no check run for the draft')
  eq(stickyComments(2).length, 0, 'no comment on the draft')
  check(
    gh.requests.slice(requestsBefore).every((r) => !r.path.includes('/pulls/2') && !r.path.includes('/issues/2')),
    'squash did not touch the draft PR',
  )
  const afterDraft = await fns.call<{ items: unknown[] }>('listReviews', 'GET', { teamSlug })
  eq(afterDraft.items.length, 2, 'policy skip creates no review row')
  ok('draft ignored')

  // ── a repo-level setting changes behaviour ─────────────────────────────────────────────────
  step('repo setting triggerMode=manual (server function) → a push is not reviewed')
  const repoSettings = await fns.call<{
    settings: { triggerMode: { value: string; source: string } }
  }>('updateSettings', 'POST', {
    teamSlug,
    orgLogin: OWNER,
    repoName: REPO.name,
    patch: { triggerMode: 'manual' },
  })
  eq(
    [repoSettings.settings.triggerMode.value, repoSettings.settings.triggerMode.source],
    ['manual', 'repo'],
    'repo override saved',
  )
  git(work, 'checkout', '--quiet', 'feature/admin-delete')
  commit('Document the delete rule', { 'docs/admin.md': '# Admin\n\nAdmins can delete items.\n' })
  const head3 = publish('feature/admin-delete', 1)
  gh.mustPr(1).headSha = head3
  gh.touch(1)
  await webhook('pull_request', prPayload('synchronize', 1, { before: head2, after: head3 }))
  await Bun.sleep(2500)
  eq(runsFor(head3).length, 0, 'manual mode: no automatic review of the push')
  ok('push ignored in manual mode')

  step('@squash review comment → review')
  const commentId = 424_242
  await webhook('issue_comment', {
    action: 'created',
    issue: { number: 1, pull_request: { url: `${gh.url}/api/v3/repos/${gh.fullName}/pulls/1` } },
    comment: {
      id: commentId,
      body: '@squash review',
      author_association: 'OWNER',
      user: { login: USER.login, type: 'User' },
      html_url: `${gh.url}/${gh.fullName}/pull/1#issuecomment-${commentId}`,
    },
    sender: { login: USER.login, type: 'User' },
    ...base(),
  })
  const run3 = await until('check run for head 3 completed', () => completedRun(head3))
  eq(run3.conclusion, 'success', 'head 3: nothing open → success')
  check(
    gh.reactions.some((r) => r.target === 'issue_comment' && r.commentId === commentId && r.content === 'eyes'),
    '👀 on the command',
  )
  eq(stickyComments(1).length, 1, 'still one sticky comment')
  eq(runsFor(head3).length, 1, 'only the requested review ran on head 3 (the push itself was not reviewed)')
  const list3 = await fns.call<{
    items: Array<{ trigger: string; requestedBy: string | null; pullRequest: { number: number } }>
  }>('listReviews', 'GET', { teamSlug })
  eq(
    list3.items.map((r) => [r.pullRequest.number, r.trigger, r.requestedBy]).reverse(),
    [
      [1, 'opened', null],
      [1, 'push', null],
      [1, 'manual', USER.login],
    ],
    'review rows (oldest first)',
  )
  ok('manual review ran')

  // ── PR merged → learning ───────────────────────────────────────────────────────────────────
  step('pull_request.closed (merged) → learning suggests a rule')
  const pr1 = gh.mustPr(1)
  pr1.state = 'closed'
  pr1.merged = true
  pr1.closedAt = pr1.mergedAt = new Date().toISOString()
  gh.touch(1)
  await webhook('pull_request', prPayload('closed', 1))
  const suggested = await until(
    'a suggested rule',
    async () => {
      const rules = await fns.call<Array<{ name: string; status: string; source: string; scopeLabel: string }>>(
        'listRules',
        'GET',
        { teamSlug, status: 'suggested' },
      )
      return rules.length ? rules : undefined
    },
    20_000,
  )
  eq(suggested.length, 1, 'one suggestion')
  eq([suggested[0]?.source, suggested[0]?.scopeLabel], ['learned', gh.fullName], 'learned repo rule')
  check(
    model.calls.some((c) => c.kind === 'learn'),
    'the model was asked to learn',
  )
  check(
    gh.requests.some((r) => r.path.endsWith('/pulls/1/comments') && r.method === 'GET'),
    'learning read the PR review comments',
  )
  ok(`suggested rule "${suggested[0]?.name}"`)

  // ── analytics ──────────────────────────────────────────────────────────────────────────────
  step('analytics (server function) match what happened')
  const a = await fns.call<{
    current: {
      prsReviewed: number
      reviewsRun: number
      findingsFound: number
      findingsResolved: number
      resolutionRate: number | null
      merged: { findings: number; resolved: number; prs: number }
    }
    outcomes: Record<string, number>
    status: Record<string, number>
    severity: Array<{ severity: string; total: number }>
    topRepos: Array<{ fullName: string; reviewsRun: number; resolutionRate: number | null }>
    usage: { inputTokens: number; outputTokens: number; byModel: Array<{ model: string | null; reviews: number }> }
  }>('getTeamAnalytics', 'GET', { teamSlug, days: 7 })
  eq(a.current.prsReviewed, 1, 'PRs reviewed')
  eq(a.current.reviewsRun, 3, 'reviews run (opened, push, @squash review)')
  eq(a.current.findingsFound, 2, 'findings found')
  eq(a.current.findingsResolved, 2, 'findings resolved (fixed + thread)')
  eq(a.current.resolutionRate, 1, 'resolution rate over the merged PR')
  eq([a.current.merged.prs, a.current.merged.findings, a.current.merged.resolved], [1, 2, 2], 'merged cohort')
  eq(a.outcomes, { completed: 3, failed: 0, skipped: 0, superseded: 0, pending: 0 }, 'review outcomes')
  eq(a.status, { open: 0, resolved: 2, dismissed: 0 }, 'finding status split')
  eq(
    a.severity.filter((s) => s.total > 0).map((s) => [s.severity, s.total]),
    [
      ['critical', 1],
      ['high', 1],
    ],
    'severity split',
  )
  eq(a.topRepos[0]?.fullName, gh.fullName, 'top repo')
  eq(a.topRepos[0]?.reviewsRun, 3, 'top repo reviews')
  const reviewModelCalls = model.calls.filter((c) => c.kind === 'review' || c.kind === 'first_look').length
  eq(a.usage.inputTokens, reviewModelCalls * 1200, 'input tokens = what the model reported for review calls')
  ok(`PRs 1 · reviews 3 · found 2 · resolved 2 · rate 100% · ${a.usage.inputTokens} input tokens`)

  // ── a large PR: reviewed in parts ──────────────────────────────────────────────────────────
  step('a large PR (@squash review) → reviewed in parts, one combined review')
  git(work, 'checkout', '--quiet', 'main')
  git(work, 'checkout', '--quiet', '-b', 'feature/catalogue')
  const bigFiles: Record<string, string> = {}
  const lines = (prefix: string, n: number, plant?: { at: number; line: string }) =>
    `${Array.from({ length: n }, (_, i) => (plant && i + 1 === plant.at ? plant.line : `export const ${prefix}_${i} = ${i}`)).join('\n')}\n`
  for (let i = 0; i < 4; i++)
    bigFiles[`src/catalogue/item-${i}.ts`] = lines(
      `item${i}`,
      400,
      i === 2 ? { at: 7, line: "  if (user.role = 'admin') return true" } : undefined,
    )
  for (let i = 0; i < 3; i++)
    bigFiles[`src/orders/order-${i}.ts`] = lines(
      `order${i}`,
      400,
      i === 1 ? { at: 12, line: '  const total = eval(expr)' } : undefined,
    )
  commit('Catalogue and orders', bigFiles)
  const bigHead = publish('feature/catalogue', 3)
  openPr(3, 'feature/catalogue', bigHead, { title: 'Catalogue and orders' })
  await webhook('pull_request', prPayload('opened', 3)) // manual mode: recorded, not reviewed
  const modelCallsBefore = model.calls.length
  const bigCommentId = 434_343
  await webhook('issue_comment', {
    action: 'created',
    issue: { number: 3, pull_request: { url: `${gh.url}/api/v3/repos/${gh.fullName}/pulls/3` } },
    comment: {
      id: bigCommentId,
      body: '@squash review',
      author_association: 'OWNER',
      user: { login: USER.login, type: 'User' },
      html_url: `${gh.url}/${gh.fullName}/pull/3#issuecomment-${bigCommentId}`,
    },
    sender: { login: USER.login, type: 'User' },
    ...base(),
  })
  const bigRun = await until('check run for the large PR completed', () => completedRun(bigHead), 60_000)
  eq(runsFor(bigHead).length, 1, 'one check run for the large PR')
  eq(bigRun.conclusion, 'neutral', 'large PR: open findings → neutral')
  check(
    bigRun.output.summary.startsWith('Reviewed in 2 parts (7 files, 2,800 changed lines).'),
    'check run says how the PR was reviewed',
    bigRun.output.summary,
  )
  const bigCalls = model.calls.slice(modelCallsBefore)
  const partPrompts = bigCalls
    .filter((c) => c.kind === 'review')
    .map((c) => String(c.messages.find((m) => m.role === 'user')?.content ?? ''))
  const partNumbers = [...new Set(partPrompts.map((p) => /You are reviewing part (\d+) of 2/.exec(p)?.[1]))].sort()
  eq(partNumbers, ['1', '2'], 'each part reviewed by its own agent run')
  check(
    partPrompts.every((p) => p.includes('## Map of the whole pull request')),
    'every part gets the map of the whole PR',
  )
  eq(bigCalls.filter((c) => c.kind === 'combine').length, 1, 'one call combines the parts')
  const bigReviews = [...gh.reviews.values()].filter((r) => r.pullNumber === 3)
  eq(bigReviews.length, 1, 'one GitHub review for the large PR')
  const bigInline = findingComments().filter(
    (c) => c.path.startsWith('src/catalogue/') || c.path.startsWith('src/orders/'),
  )
  eq(
    bigInline.map((c) => `${c.path}:${c.line}`).sort(),
    ['src/catalogue/item-2.ts:7', 'src/orders/order-1.ts:12'],
    'findings from both parts, anchored',
  )
  for (const c of bigInline)
    check(gh.commentableLines('main', bigHead).has(`${c.path}:${c.side}:${c.line}`), 'anchored on a diff line', c)
  const bigSticky = stickyComments(3)
  eq(bigSticky.length, 1, 'one sticky comment on the large PR')
  check(bigSticky[0]?.body.includes(' in 2 parts'), 'sticky comment says "in 2 parts"', bigSticky[0]?.body)
  check(
    bigSticky[0]?.body.includes('Adds a product catalogue and order handling across 2 areas'),
    'sticky summary describes the whole PR (combined)',
    bigSticky[0]?.body,
  )
  const bigList = await fns.call<{
    items: Array<{ status: string; trigger: string; findingsCount: number; pullRequest: { number: number } }>
  }>('listReviews', 'GET', { teamSlug })
  const bigRow = bigList.items.find((r) => r.pullRequest.number === 3)
  eq([bigRow?.status, bigRow?.trigger, bigRow?.findingsCount], ['completed', 'manual', 2], 'large PR review row')
  ok(`2 parts + 1 combine call, ${bigInline.length} findings, one review/sticky/check run`)

  // ── a large PR waits for a request; a push never restarts its review ───────────────────────
  step(
    'a large PR opened → held back (only a first look); @squash review → parts; a push mid-review → it finishes on its commit; a further push → held back',
  )
  await fns.call('updateSettings', 'POST', {
    teamSlug,
    orgLogin: OWNER,
    repoName: REPO.name,
    patch: { triggerMode: null }, // back to the default: every push
  })
  git(work, 'checkout', '--quiet', 'main')
  git(work, 'checkout', '--quiet', '-b', 'feature/inventory')
  const invFiles: Record<string, string> = {}
  for (let i = 0; i < 4; i++)
    invFiles[`src/inventory/stock-${i}.ts`] = lines(
      `stock${i}`,
      400,
      i === 1 ? { at: 9, line: '  const qty = eval(input)' } : undefined,
    )
  for (let i = 0; i < 3; i++) invFiles[`src/warehouse/bin-${i}.ts`] = lines(`bin${i}`, 400)
  commit('Inventory and warehouse', invFiles)
  const inv1 = publish('feature/inventory', 4)
  openPr(4, 'feature/inventory', inv1, { title: 'Inventory and warehouse' })
  const callsBeforeInv = model.calls.length
  await webhook('pull_request', prPayload('opened', 4))
  const heldRun = await until('check run for the held-back large PR', () => completedRun(inv1))
  eq(heldRun.conclusion, 'skipped', 'held back: check run skipped')
  eq(heldRun.output.title, 'Not reviewed automatically: large PR (2,800 lines, 2 parts)', 'held-back check title')
  eq(
    model.calls.slice(callsBeforeInv).map((c) => c.kind),
    ['first_look'],
    'only the first look was sent to the model',
  )
  const heldSticky = await until('the held-back notice on the PR', () =>
    stickyComments(4).length ? stickyComments(4) : undefined,
  )
  eq(heldSticky.length, 1, 'one sticky comment on the held-back PR')
  check(
    heldSticky[0]?.body.includes(
      '**squash reviews large pull requests only when asked.** This one changes 2,800 lines in 7 files',
    ) && heldSticky[0]?.body.includes('comment `@squash review`'),
    'the sticky comment says why and what to type',
    heldSticky[0]?.body,
  )
  check(
    heldSticky[0]?.body.includes('**High risk** (8/10).') &&
      heldSticky[0]?.body.includes('A first look: this pull request changes 7 files') &&
      !heldSticky[0]?.body.includes('Review in progress'),
    'the held-back PR still gets its risk and summary',
    heldSticky[0]?.body,
  )
  check(heldRun.output.summary.startsWith('**High risk** (8/10).'), 'and so does its check run', heldRun.output)
  eq([...gh.reviews.values()].filter((r) => r.pullNumber === 4).length, 0, 'no review posted')
  ok('held back: skipped check, one sticky notice with the first look, no review')

  const release = model.pauseReviews()
  const invCommentId = 454_545
  await webhook('issue_comment', {
    action: 'created',
    issue: { number: 4, pull_request: { url: `${gh.url}/api/v3/repos/${gh.fullName}/pulls/4` } },
    comment: {
      id: invCommentId,
      body: '@squash review',
      author_association: 'OWNER',
      user: { login: USER.login, type: 'User' },
      html_url: `${gh.url}/${gh.fullName}/pull/4#issuecomment-${invCommentId}`,
    },
    sender: { login: USER.login, type: 'User' },
    ...base(),
  })
  await until('the large review is with the model', () =>
    model.calls.slice(callsBeforeInv).some((c) => c.kind === 'review') ? true : undefined,
  )
  commit('Count stock in whole units', { 'src/inventory/units.ts': 'export const UNIT = 1\n' })
  const inv2 = publish('feature/inventory', 4)
  gh.mustPr(4).headSha = inv2
  gh.touch(4)
  await webhook('pull_request', prPayload('synchronize', 4, { before: inv1, after: inv2 }))
  const busyRun = await until('check run for the push made mid-review', () => completedRun(inv2))
  eq(busyRun.conclusion, 'skipped', 'mid-review push: check run skipped')
  eq(busyRun.output.title, 'Not reviewed: an earlier commit was still being reviewed', 'mid-review push check title')
  await until('the sticky comment says a review is in progress', () =>
    stickyComments(4)[0]?.body.includes(`**squash is still reviewing \`${inv1.slice(0, 7)}\`.**`) ? true : undefined,
  )
  release()
  const invRun = await until(
    'the large review completed on its own commit',
    () => runsFor(inv1).find((r) => r.status === 'completed' && r.output.title !== heldRun.output.title),
    60_000,
  )
  eq(invRun.conclusion, 'neutral', 'large review: open findings → neutral')
  const invCalls = model.calls.slice(callsBeforeInv)
  eq(invCalls.filter((c) => c.kind === 'combine').length, 1, 'parts combined once (not restarted)')
  const invParts = new Set(
    invCalls
      .filter((c) => c.kind === 'review')
      .map(
        (c) =>
          /You are reviewing part (\d+) of 2/.exec(String(c.messages.find((m) => m.role === 'user')?.content))?.[1],
      ),
  )
  eq([...invParts].sort(), ['1', '2'], 'each part reviewed once')
  const invReviews = [...gh.reviews.values()].filter((r) => r.pullNumber === 4)
  eq(invReviews.length, 1, 'one GitHub review')
  eq(invReviews[0]?.commitId, inv1, 'published on the commit it reviewed')
  check(
    invReviews[0]?.body.includes('not the latest commit'),
    'the review says it is not the latest commit',
    invReviews[0]?.body,
  )
  const invInline = findingComments().filter((c) => c.path.startsWith('src/inventory/'))
  eq(
    invInline.map((c) => `${c.path}:${c.line}`),
    ['src/inventory/stock-1.ts:9'],
    'finding anchored on the reviewed commit',
  )
  const behindSticky = stickyComments(4)[0]?.body ?? ''
  check(
    behindSticky.includes(`**This review covers \`${inv1.slice(0, 7)}\`, not the latest commit.**`) &&
      behindSticky.includes(`it is now at \`${inv2.slice(0, 7)}\``),
    'the sticky comment says which commit was reviewed and that newer ones are not covered',
    behindSticky,
  )
  eq(stickyComments(4).length, 1, 'still one sticky comment')
  ok('the push did not restart it; published on the reviewed commit, saying so')

  const callsBeforeInv3 = model.calls.length
  commit('Name the bins', { 'src/warehouse/names.ts': "export const NAMES = ['a']\n" })
  const inv3 = publish('feature/inventory', 4)
  gh.mustPr(4).headSha = inv3
  gh.touch(4)
  await webhook('pull_request', prPayload('synchronize', 4, { before: inv2, after: inv3 }))
  const inv3Run = await until('check run for the further push', () => completedRun(inv3))
  eq(inv3Run.conclusion, 'skipped', 'further push: held back')
  eq(
    model.calls.slice(callsBeforeInv3).map((c) => c.kind),
    ['first_look'],
    'only a first look sent to the model for it',
  )
  await until('the notice says asking again would be incremental from the reviewed commit', () =>
    stickyComments(4)[0]?.body.includes(`squash has reviewed it up to \`${inv1.slice(0, 7)}\` before`)
      ? true
      : undefined,
  )
  const invList = await fns.call<{
    items: Array<{ status: string; skipReason: string | null; trigger: string; pullRequest: { number: number } }>
  }>('listReviews', 'GET', { teamSlug })
  eq(
    invList.items
      .filter((r) => r.pullRequest.number === 4)
      .map((r) => [r.status, r.skipReason, r.trigger])
      .reverse(),
    [
      ['skipped', 'large_pr', 'opened'],
      ['completed', null, 'manual'],
      ['skipped', 'large_pr', 'push'],
    ],
    'review rows for the large PR: held pushes fold into one row',
  )
  ok('a further push is held back; asking again would be incremental')

  // ── nothing unexpected ─────────────────────────────────────────────────────────────────────
  step('no unexpected calls or errors')
  eq(runsFor(draftHead).length, 0, 'the draft PR was never reviewed')
  check(gh.unhandled.length === 0, 'squash called no endpoint the fake does not implement', gh.unhandled)
  const failedCalls = gh.requests.filter((r) => r.status >= 400 && !r.path.endsWith('/info/refs'))
  check(failedCalls.length === 0, 'no GitHub call failed', failedCalls)
  check(
    deliveries.every((d) => d.status === 200 && !d.body.includes('"error"')),
    'every webhook processed',
    deliveries.filter((d) => d.status !== 200),
  )
  const errorLines = serverLog.split('\n').filter((l) => /failed|error/i.test(l) && !/\bno errors?\b/i.test(l))
  check(errorLines.length === 0, 'server log has no failures', errorLines)
  ok('clean')
}

let failed = false
try {
  await main()
  console.log(`\n✔ e2e passed: ${checks} checks in ${((Date.now() - started) / 1000).toFixed(1)}s`)
} catch (error) {
  failed = true
  console.error(`\n${error instanceof Error ? error.message : String(error)}`)
  console.error(`\n── server log (last 60 lines) ──\n${serverLog.split('\n').slice(-60).join('\n')}`)
  if (gh.unhandled.length) console.error('\n── unhandled GitHub calls ──\n', gh.unhandled)
  console.error(`\n(temp dir: ${tmp}${args.has('--keep') ? '' : ', removed; pass --keep to keep it'})`)
} finally {
  cleanup()
}
process.exit(failed ? 1 : 0)
