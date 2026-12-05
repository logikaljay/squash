// A fake GitHub for `bun run e2e`: one HTTP server implementing just what squash calls, plus the
// repository as a real git remote (smart HTTP through `git http-backend`). Everything squash sends
// is recorded so the scenario can assert on it. Like GitHub, it checks credentials (App JWT signed
// with the App key, installation tokens, user tokens, PKCE) and refuses review comments that are
// not on a line of the PR diff (422), so anchoring bugs surface here instead of in production.

import { createHash, createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, verify } from 'node:crypto'
import path from 'node:path'

export interface Recorded {
  /** ms since the fake started */
  at: number
  method: string
  path: string
  query: string
  body: unknown
  status: number
}

export interface PrState {
  number: number
  id: number
  title: string
  body: string
  author: string
  association: string
  state: 'open' | 'closed'
  draft: boolean
  merged: boolean
  baseRef: string
  headRef: string
  headSha: string
  createdAt: string
  updatedAt: string
  closedAt: string | null
  mergedAt: string | null
}

export interface CheckRun {
  id: number
  headSha: string
  name: string
  externalId: string | null
  detailsUrl: string | null
  status: string
  conclusion: string | null
  output: { title: string; summary: string }
  /** Every update, in order. */
  history: Array<{ status: string; conclusion: string | null; title: string }>
}

export interface ReviewComment {
  id: number
  reviewId: number | null
  pullNumber: number
  path: string
  line: number
  side: 'LEFT' | 'RIGHT'
  startLine: number | null
  body: string
  user: { login: string; type: 'User' | 'Bot' }
  inReplyToId: number | null
  commitId: string
  reactions: { up: number; down: number }
}

export interface Review {
  id: number
  pullNumber: number
  commitId: string
  event: string
  body: string
  user: { login: string; type: 'User' | 'Bot' }
  commentIds: number[]
}

export interface IssueComment {
  id: number
  issueNumber: number
  body: string
  user: { login: string; type: 'User' | 'Bot' }
  /** Bodies of every edit, oldest first (the first is the original). */
  versions: string[]
}

export interface Thread {
  nodeId: string
  rootCommentId: number
  resolved: boolean
}

interface Opts {
  /** Root holding bare repositories as `<owner>/<name>.git`. */
  gitRoot: string
  owner: string
  repo: { id: number; name: string; private: boolean }
  installationId: number
  user: { id: number; login: string }
}

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } })

const b64url = (s: string) => Buffer.from(s, 'base64url')

let seq = 1000
const nextId = () => ++seq

export class FakeGitHub {
  readonly appId = 4242
  readonly appSlug = 'squash-e2e'
  readonly botLogin = 'squash-e2e[bot]'
  readonly clientId = 'Iv1.e2e'
  readonly clientSecret = 'e2e-client-secret'
  readonly webhookSecret = randomBytes(16).toString('hex')
  readonly privateKeyPem: string
  private readonly publicKey: KeyObject

  readonly requests: Recorded[] = []
  /** Requests the fake has no route for — anything here is a call squash makes that we don't know. */
  readonly unhandled: Recorded[] = []
  readonly prs = new Map<number, PrState>()
  readonly checkRuns = new Map<number, CheckRun>()
  readonly reviews = new Map<number, Review>()
  readonly reviewComments = new Map<number, ReviewComment>()
  readonly issueComments = new Map<number, IssueComment>()
  readonly threads = new Map<string, Thread>()
  readonly reactions: Array<{ target: 'issue_comment' | 'review_comment'; commentId: number; content: string }> = []
  /** Basic-auth tokens git presented on clone/fetch. */
  readonly gitTokens: string[] = []

  private readonly installationTokens = new Set<string>()
  private readonly userTokens = new Set<string>()
  private readonly oauthCodes = new Map<string, { challenge: string; redirectUri: string }>()
  private server: ReturnType<typeof Bun.serve> | null = null
  /** squash's public URL, for the App's setup redirect. */
  squashUrl = ''

  constructor(readonly opts: Opts) {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    this.privateKeyPem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
    this.publicKey = createPublicKey(privateKey)
  }

  get url(): string {
    if (!this.server) throw new Error('fake GitHub not started')
    return `http://127.0.0.1:${this.server.port}`
  }

  get fullName(): string {
    return `${this.opts.owner}/${this.opts.repo.name}`
  }

  get bareRepo(): string {
    return path.join(this.opts.gitRoot, this.opts.owner, `${this.opts.repo.name}.git`)
  }

  private startedAt = Date.now()

  start(): void {
    this.startedAt = Date.now()
    this.server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => this.handle(req) })
  }

  stop(): void {
    this.server?.stop(true)
    this.server = null
  }

  // ── payload builders (what GitHub would send) ─────────────────────────────────────────────────

  account() {
    return {
      login: this.opts.owner,
      id: 5001,
      type: 'Organization',
      avatar_url: `${this.url}/avatars/${this.opts.owner}`,
    }
  }

  installation() {
    return {
      id: this.opts.installationId,
      app_id: this.appId,
      app_slug: this.appSlug,
      account: this.account(),
      target_type: 'Organization',
      repository_selection: 'selected',
      suspended_at: null,
      permissions: { pull_requests: 'write', contents: 'read', checks: 'write', issues: 'write', metadata: 'read' },
      events: [],
    }
  }

  repository() {
    const r = this.opts.repo
    return {
      id: r.id,
      node_id: `R_${r.id}`,
      name: r.name,
      full_name: this.fullName,
      private: r.private,
      archived: false,
      default_branch: 'main',
      owner: { login: this.opts.owner, id: 5001, type: 'Organization' },
      html_url: `${this.url}/${this.fullName}`,
    }
  }

  pullRequest(n: number) {
    const p = this.mustPr(n)
    const repo = { id: this.opts.repo.id, full_name: this.fullName, name: this.opts.repo.name }
    return {
      id: p.id,
      number: p.number,
      node_id: `PR_${p.id}`,
      html_url: `${this.url}/${this.fullName}/pull/${p.number}`,
      title: p.title,
      body: p.body,
      user: { login: p.author, id: 7001, type: 'User', avatar_url: `${this.url}/avatars/${p.author}` },
      author_association: p.association,
      state: p.state,
      draft: p.draft,
      merged: p.merged,
      merged_at: p.mergedAt,
      closed_at: p.closedAt,
      created_at: p.createdAt,
      updated_at: p.updatedAt,
      base: { ref: p.baseRef, sha: this.gitRev(`refs/heads/${p.baseRef}`), repo },
      head: { ref: p.headRef, sha: p.headSha, repo },
    }
  }

  /** Bump `updated_at` (GitHub does on every change; squash uses it to drop stale deliveries). */
  touch(n: number): void {
    const p = this.mustPr(n)
    const prev = Date.parse(p.updatedAt)
    p.updatedAt = new Date(Math.max(Date.now(), prev + 1000)).toISOString()
  }

  mustPr(n: number): PrState {
    const p = this.prs.get(n)
    if (!p) throw new Error(`no PR #${n}`)
    return p
  }

  // ── HTTP ─────────────────────────────────────────────────────────────────────────────────────

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const isGit = /\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/.test(url.pathname)
    let body: unknown = null
    let raw: Uint8Array | null = null
    if (isGit) raw = new Uint8Array(await req.arrayBuffer())
    else if (req.method !== 'GET' && req.method !== 'HEAD') {
      const text = await req.text()
      try {
        body = text ? JSON.parse(text) : null
      } catch {
        body = Object.fromEntries(new URLSearchParams(text))
      }
    }
    let res: Response | undefined
    try {
      res = isGit ? await this.git(req, url, raw ?? new Uint8Array()) : await this.route(req, url, body)
    } catch (error) {
      res = json({ message: error instanceof Error ? error.message : String(error) }, 500)
    }
    const rec: Recorded = {
      at: Date.now() - this.startedAt,
      method: req.method,
      path: url.pathname,
      query: url.search,
      body,
      status: res?.status ?? 404,
    }
    this.requests.push(rec)
    if (!res) {
      this.unhandled.push(rec)
      return json({ message: 'Not Found (fake GitHub has no route for this)' }, 404)
    }
    return res
  }

  private auth(req: Request): { kind: 'jwt' | 'installation' | 'user' | 'none'; token: string } {
    const h = req.headers.get('authorization') ?? ''
    const token = h.replace(/^(bearer|token)\s+/i, '')
    if (!token) return { kind: 'none', token }
    if (token.split('.').length === 3 && this.verifyJwt(token)) return { kind: 'jwt', token }
    if (this.installationTokens.has(token)) return { kind: 'installation', token }
    if (this.userTokens.has(token)) return { kind: 'user', token }
    return { kind: 'none', token }
  }

  private verifyJwt(token: string): boolean {
    const [h, p, s] = token.split('.') as [string, string, string]
    try {
      const header = JSON.parse(b64url(h).toString()) as { alg?: string }
      const payload = JSON.parse(b64url(p).toString()) as { iss?: string | number; exp?: number }
      if (header.alg !== 'RS256') return false
      if (String(payload.iss) !== String(this.appId) && payload.iss !== this.clientId) return false
      if (!payload.exp || payload.exp * 1000 < Date.now()) return false
      return verify('RSA-SHA256', Buffer.from(`${h}.${p}`), this.publicKey, b64url(s))
    } catch {
      return false
    }
  }

  private async route(req: Request, url: URL, body: unknown): Promise<Response | undefined> {
    const m = req.method
    const p = url.pathname
    const b = (body ?? {}) as Record<string, unknown>

    // ── web: OAuth + App install page ────────────────────────────────────────────────────────
    if (m === 'GET' && p === '/login/oauth/authorize') {
      if (url.searchParams.get('client_id') !== this.clientId) return json({ error: 'bad client_id' }, 400)
      if (url.searchParams.get('code_challenge_method') !== 'S256') return json({ error: 'PKCE required' }, 400)
      const code = randomBytes(8).toString('hex')
      const redirectUri = url.searchParams.get('redirect_uri') ?? ''
      this.oauthCodes.set(code, { challenge: url.searchParams.get('code_challenge') ?? '', redirectUri })
      const back = new URL(redirectUri)
      back.searchParams.set('code', code)
      back.searchParams.set('state', url.searchParams.get('state') ?? '')
      return Response.redirect(back.toString(), 302)
    }
    if (m === 'POST' && p === '/login/oauth/access_token') {
      const code = this.oauthCodes.get(String(b.code))
      if (!code || b.client_id !== this.clientId || b.client_secret !== this.clientSecret)
        return json({ error: 'bad_verification_code' })
      const challenge = createHash('sha256')
        .update(String(b.code_verifier ?? ''))
        .digest('base64url')
      if (challenge !== code.challenge || b.redirect_uri !== code.redirectUri) return json({ error: 'pkce_mismatch' })
      this.oauthCodes.delete(String(b.code))
      const token = `ghu_${randomBytes(12).toString('hex')}`
      this.userTokens.add(token)
      return json({ access_token: token, token_type: 'bearer', scope: '', expires_in: 28_800, refresh_token: 'ghr_x' })
    }
    if (m === 'GET' && p === `/apps/${this.appSlug}/installations/new`) {
      // The user clicks "Install" on GitHub; GitHub sends them to the App's setup URL.
      const back = new URL(`${this.squashUrl}/api/github/installed`)
      back.searchParams.set('installation_id', String(this.opts.installationId))
      back.searchParams.set('setup_action', 'install')
      const state = url.searchParams.get('state')
      if (state) back.searchParams.set('state', state)
      return Response.redirect(back.toString(), 302)
    }

    if (!p.startsWith('/api/')) return undefined
    const auth = this.auth(req)

    // ── GraphQL ──────────────────────────────────────────────────────────────────────────────
    if (m === 'POST' && p === '/api/graphql') {
      if (auth.kind !== 'installation') return json({ message: 'Bad credentials' }, 401)
      return this.graphql(String(b.query ?? ''), (b.variables ?? {}) as Record<string, unknown>)
    }

    const api = p.slice('/api/v3'.length)
    if (!p.startsWith('/api/v3/')) return undefined

    // ── App (JWT) ────────────────────────────────────────────────────────────────────────────
    const inst = /^\/app\/installations\/(\d+)(\/access_tokens)?$/.exec(api)
    if (inst) {
      if (auth.kind !== 'jwt') return json({ message: 'A JSON web token could not be decoded' }, 401)
      if (Number(inst[1]) !== this.opts.installationId) return json({ message: 'Not Found' }, 404)
      if (m === 'GET' && !inst[2]) return json(this.installation())
      if (m === 'POST' && inst[2]) {
        const token = `ghs_${randomBytes(12).toString('hex')}`
        this.installationTokens.add(token)
        return json(
          {
            token,
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
            permissions: this.installation().permissions,
            repository_selection: 'selected',
          },
          201,
        )
      }
    }

    // ── user token ───────────────────────────────────────────────────────────────────────────
    if (m === 'GET' && (api === '/user' || api === '/user/installations')) {
      if (auth.kind !== 'user') return json({ message: 'Bad credentials' }, 401)
      if (api === '/user')
        return json({
          id: this.opts.user.id,
          login: this.opts.user.login,
          name: 'Octo Owner',
          email: null,
          avatar_url: `${this.url}/avatars/${this.opts.user.login}`,
          type: 'User',
        })
      return json({ total_count: 1, installations: [this.installation()] })
    }

    // ── installation token ───────────────────────────────────────────────────────────────────
    if (auth.kind !== 'installation') return json({ message: 'Bad credentials' }, 401)
    if (m === 'GET' && api === '/installation/repositories')
      return json({ total_count: 1, repository_selection: 'selected', repositories: [this.repository()] })

    const repoPrefix = `/repos/${this.fullName}`
    if (!api.startsWith(`${repoPrefix}/`)) return undefined
    const r = api.slice(repoPrefix.length)
    const at = (re: RegExp, method: string): RegExpExecArray | null => (m === method ? re.exec(r) : null)
    let g: RegExpExecArray | null = null

    g = at(/^\/pulls\/(\d+)$/, 'GET')
    if (g) return json(this.pullRequest(Number(g[1])))

    if (m === 'POST' && r === '/check-runs') {
      const id = nextId()
      const output = (b.output ?? { title: '', summary: '' }) as CheckRun['output']
      const run: CheckRun = {
        id,
        headSha: String(b.head_sha),
        name: String(b.name),
        externalId: (b.external_id as string) ?? null,
        detailsUrl: (b.details_url as string) ?? null,
        status: String(b.status ?? 'queued'),
        conclusion: null,
        output,
        history: [{ status: String(b.status ?? 'queued'), conclusion: null, title: output.title }],
      }
      this.checkRuns.set(id, run)
      return json({ id, head_sha: run.headSha, status: run.status }, 201)
    }
    g = at(/^\/check-runs\/(\d+)$/, 'PATCH')
    if (g) {
      const run = this.checkRuns.get(Number(g[1]))
      if (!run) return json({ message: 'Not Found' }, 404)
      run.status = String(b.status ?? run.status)
      run.conclusion = (b.conclusion as string) ?? run.conclusion
      if (b.output) run.output = b.output as CheckRun['output']
      if (b.details_url) run.detailsUrl = String(b.details_url)
      run.history.push({ status: run.status, conclusion: run.conclusion, title: run.output.title })
      return json({ id: run.id, status: run.status, conclusion: run.conclusion })
    }

    g = at(/^\/pulls\/(\d+)\/reviews$/, 'POST')
    if (g) return this.createReview(Number(g[1]), b)
    g = at(/^\/pulls\/(\d+)\/reviews\/(\d+)\/comments$/, 'GET')
    if (g) {
      const review = this.reviews.get(Number(g[2]))
      if (!review) return json({ message: 'Not Found' }, 404)
      return json(review.commentIds.map((id) => this.reviewCommentJson(this.reviewComments.get(id) as ReviewComment)))
    }
    g = at(/^\/pulls\/(\d+)\/reviews$/, 'GET')
    if (g) {
      const n = Number(g[1])
      return json(
        [...this.reviews.values()]
          .filter((x) => x.pullNumber === n)
          .map((x) => ({
            id: x.id,
            user: { ...x.user, id: 1 },
            body: x.body,
            state: 'COMMENTED',
            html_url: `${this.url}/${this.fullName}/pull/${n}#pullrequestreview-${x.id}`,
            commit_id: x.commitId,
          })),
      )
    }
    g = at(/^\/pulls\/(\d+)\/comments$/, 'GET')
    if (g) {
      const n = Number(g[1])
      return json(
        [...this.reviewComments.values()].filter((c) => c.pullNumber === n).map((c) => this.reviewCommentJson(c)),
      )
    }
    g = at(/^\/pulls\/(\d+)\/comments\/(\d+)\/replies$/, 'POST')
    if (g) {
      const root = this.reviewComments.get(Number(g[2]))
      if (!root) return json({ message: 'Not Found' }, 404)
      const c = this.addReviewComment({ ...root, body: String(b.body), inReplyToId: root.id, reviewId: null })
      return json(this.reviewCommentJson(c), 201)
    }
    g = at(/^\/pulls\/comments\/(\d+)$/, 'GET')
    if (g) {
      const c = this.reviewComments.get(Number(g[1]))
      if (!c) return json({ message: 'Not Found' }, 404)
      return json(this.reviewCommentJson(c))
    }
    g = at(/^\/(issues|pulls)\/comments\/(\d+)\/reactions$/, 'POST')
    if (g) {
      this.reactions.push({
        target: g[1] === 'issues' ? 'issue_comment' : 'review_comment',
        commentId: Number(g[2]),
        content: String(b.content),
      })
      return json({ id: nextId(), content: b.content }, 201)
    }

    g = at(/^\/issues\/(\d+)\/comments$/, 'POST')
    if (g) {
      const id = nextId()
      const c: IssueComment = {
        id,
        issueNumber: Number(g[1]),
        body: String(b.body),
        user: { login: this.botLogin, type: 'Bot' },
        versions: [String(b.body)],
      }
      this.issueComments.set(id, c)
      return json(this.issueCommentJson(c), 201)
    }
    g = at(/^\/issues\/(\d+)\/comments$/, 'GET')
    if (g) {
      const n = Number(g[1])
      return json(
        [...this.issueComments.values()].filter((c) => c.issueNumber === n).map((c) => this.issueCommentJson(c)),
      )
    }
    g = at(/^\/issues\/comments\/(\d+)$/, 'PATCH')
    if (g) {
      const c = this.issueComments.get(Number(g[1]))
      if (!c) return json({ message: 'Not Found' }, 404)
      c.body = String(b.body)
      c.versions.push(c.body)
      return json(this.issueCommentJson(c))
    }
    return undefined
  }

  private issueCommentJson(c: IssueComment) {
    return {
      id: c.id,
      body: c.body,
      user: { login: c.user.login, id: 1, type: c.user.type },
      html_url: `${this.url}/${this.fullName}/pull/${c.issueNumber}#issuecomment-${c.id}`,
    }
  }

  reviewCommentJson(c: ReviewComment) {
    return {
      id: c.id,
      node_id: `PRRC_${c.id}`,
      pull_request_review_id: c.reviewId,
      in_reply_to_id: c.inReplyToId ?? undefined,
      path: c.path,
      line: c.line,
      original_line: c.line,
      side: c.side,
      start_line: c.startLine,
      commit_id: c.commitId,
      body: c.body,
      user: { login: c.user.login, id: 1, type: c.user.type },
      // As GitHub reports it; the e2e's human is the repo owner.
      author_association: c.user.type === 'Bot' ? 'NONE' : 'OWNER',
      html_url: `${this.url}/${this.fullName}/pull/${c.pullNumber}#discussion_r${c.id}`,
      reactions: { '+1': c.reactions.up, '-1': c.reactions.down, total_count: c.reactions.up + c.reactions.down },
    }
  }

  addReviewComment(c: Omit<ReviewComment, 'id'>): ReviewComment {
    const comment: ReviewComment = { ...c, id: nextId() }
    this.reviewComments.set(comment.id, comment)
    if (comment.inReplyToId == null) {
      const nodeId = `PRRT_${comment.id}`
      this.threads.set(nodeId, { nodeId, rootCommentId: comment.id, resolved: false })
    }
    return comment
  }

  threadOf(commentId: number): Thread | undefined {
    return [...this.threads.values()].find((t) => t.rootCommentId === commentId)
  }

  private createReview(n: number, b: Record<string, unknown>): Response {
    const pr = this.mustPr(n)
    const commitId = String(b.commit_id ?? pr.headSha)
    const comments = (b.comments ?? []) as Array<{
      path: string
      line: number
      side?: 'LEFT' | 'RIGHT'
      start_line?: number
      start_side?: string
      body: string
    }>
    const commentable = this.commentableLines(pr.baseRef, commitId)
    for (const c of comments) {
      const side = c.side ?? 'RIGHT'
      const lines = [c.line, ...(c.start_line ? [c.start_line] : [])]
      if (!lines.every((l) => commentable.has(`${c.path}:${side}:${l}`)))
        return json(
          {
            message: 'Unprocessable Entity',
            errors: [`Pull request review thread line must be part of the diff (${c.path}:${side}:${c.line})`],
          },
          422,
        )
    }
    const id = nextId()
    const review: Review = {
      id,
      pullNumber: n,
      commitId,
      event: String(b.event ?? ''),
      body: String(b.body ?? ''),
      user: { login: this.botLogin, type: 'Bot' },
      commentIds: [],
    }
    for (const c of comments) {
      const posted = this.addReviewComment({
        reviewId: id,
        pullNumber: n,
        path: c.path,
        line: c.line,
        side: c.side ?? 'RIGHT',
        startLine: c.start_line ?? null,
        body: c.body,
        user: { login: this.botLogin, type: 'Bot' },
        inReplyToId: null,
        commitId,
        reactions: { up: 0, down: 0 },
      })
      review.commentIds.push(posted.id)
    }
    this.reviews.set(id, review)
    return json({ id, state: 'COMMENTED', commit_id: commitId, body: review.body })
  }

  private graphql(query: string, vars: Record<string, unknown>): Response {
    if (/resolveReviewThread/.test(query)) {
      const t = this.threads.get(String(vars.id))
      if (!t) return json({ data: null, errors: [{ message: 'Could not resolve to a node' }] })
      t.resolved = true
      return json({ data: { resolveReviewThread: { thread: { id: t.nodeId, isResolved: true } } } })
    }
    if (/reviewThreads/.test(query)) {
      const n = Number(vars.number)
      const nodes = [...this.threads.values()]
        .filter((t) => this.reviewComments.get(t.rootCommentId)?.pullNumber === n)
        .map((t) => ({ id: t.nodeId, isResolved: t.resolved, comments: { nodes: [{ databaseId: t.rootCommentId }] } }))
      return json({
        data: {
          repository: {
            pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } },
          },
        },
      })
    }
    return json({ data: null, errors: [{ message: `fake GitHub: unsupported GraphQL query ${query.slice(0, 80)}` }] })
  }

  // ── git ──────────────────────────────────────────────────────────────────────────────────────

  gitRev(ref: string): string {
    const r = Bun.spawnSync(['git', '--git-dir', this.bareRepo, 'rev-parse', ref], { env: gitEnv() })
    return r.stdout.toString().trim()
  }

  /** `path:SIDE:line` for every line GitHub accepts a review comment on (merge-base diff, 3 lines of context). */
  commentableLines(baseRef: string, headSha: string): Set<string> {
    const g = (...args: string[]) =>
      Bun.spawnSync(['git', '--git-dir', this.bareRepo, ...args], { env: gitEnv() }).stdout.toString()
    const mergeBase = g('merge-base', `refs/heads/${baseRef}`, headSha).trim()
    const diff = g('diff', '--no-color', '--no-ext-diff', '-U3', mergeBase, headSha)
    const out = new Set<string>()
    let file = ''
    let oldLine = 0
    let newLine = 0
    for (const line of diff.split('\n')) {
      if (line.startsWith('+++ ')) {
        file = line.slice(4).replace(/^b\//, '')
        continue
      }
      if (line.startsWith('--- ') || line.startsWith('diff --git') || line.startsWith('index ')) continue
      const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
      if (h) {
        oldLine = Number(h[1])
        newLine = Number(h[2])
        continue
      }
      if (!file) continue
      if (line.startsWith('+')) out.add(`${file}:RIGHT:${newLine++}`)
      else if (line.startsWith('-')) out.add(`${file}:LEFT:${oldLine++}`)
      else if (line.startsWith(' ')) {
        out.add(`${file}:RIGHT:${newLine++}`)
        out.add(`${file}:LEFT:${oldLine++}`)
      }
    }
    return out
  }

  /** Smart HTTP via `git http-backend` (CGI). Only upload-pack (clone/fetch); pushes are refused. */
  private async git(req: Request, url: URL, body: Uint8Array): Promise<Response> {
    const authz = req.headers.get('authorization') ?? ''
    const basic = /^Basic (.+)$/i.exec(authz)?.[1]
    const [user, token] = basic ? Buffer.from(basic, 'base64').toString().split(':') : []
    if (user !== 'x-access-token' || !token || !this.installationTokens.has(token)) {
      return new Response('Authentication required', {
        status: 401,
        headers: { 'WWW-Authenticate': 'Basic realm="GitHub"' },
      })
    }
    this.gitTokens.push(token)
    if (url.pathname.endsWith('git-receive-pack') || url.searchParams.get('service') === 'git-receive-pack')
      return new Response('pushes are not supported', { status: 403 })
    const proc = Bun.spawn(['git', 'http-backend'], {
      env: {
        ...gitEnv(),
        GIT_PROJECT_ROOT: this.opts.gitRoot,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers.get('content-type') ?? '',
        CONTENT_LENGTH: String(body.byteLength),
        REMOTE_ADDR: '127.0.0.1',
        ...(req.headers.get('git-protocol') ? { GIT_PROTOCOL: req.headers.get('git-protocol') as string } : {}),
        ...(req.headers.get('content-encoding')
          ? { HTTP_CONTENT_ENCODING: req.headers.get('content-encoding') as string }
          : {}),
      },
      stdin: body,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const out = new Uint8Array(await new Response(proc.stdout).arrayBuffer())
    await proc.exited
    const buf = Buffer.from(out)
    let sep = buf.indexOf('\r\n\r\n')
    let sepLen = 4
    if (sep < 0) {
      sep = buf.indexOf('\n\n')
      sepLen = 2
    }
    const head = buf.subarray(0, sep).toString()
    const headers = new Headers()
    let status = 200
    for (const line of head.split(/\r?\n/)) {
      const i = line.indexOf(':')
      if (i < 0) continue
      const k = line.slice(0, i).trim()
      const v = line.slice(i + 1).trim()
      if (k.toLowerCase() === 'status') status = Number(v.split(' ')[0])
      else headers.set(k, v)
    }
    return new Response(buf.subarray(sep + sepLen), { status, headers })
  }
}

/** git without the user's config (and with a fixed identity for the scenario's commits). */
export function gitEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.E2E_GIT_HOME ?? '/nonexistent',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Dev Alice',
    GIT_AUTHOR_EMAIL: 'alice@example.com',
    GIT_COMMITTER_NAME: 'Dev Alice',
    GIT_COMMITTER_EMAIL: 'alice@example.com',
    LANG: 'C',
  }
}
