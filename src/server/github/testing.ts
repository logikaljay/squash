import { afterEach, beforeEach } from 'bun:test'
import { createHmac, createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, verify } from 'node:crypto'
import { resetEnv } from '../env'
import { setGitHubTestOverrides } from './client'
import { type GitHubAppConfig, saveGitHubAppConfig } from './config'

// A fake GitHub for tests. No network: every octokit client is routed through `fake.fetch`
// (setGitHubTestOverrides). Covers what the integration layer calls — App JWT auth, installation
// tokens, installation + repository listing, `/user` — and lets tests inject failures via `fake.on()`.
//
//   const t = setupTestDb()
//   const gh = setupFakeGitHub()              // after setupTestDb(): saves the App config into the test DB
//   const inst = gh.addInstallation({ login: 'acme', repos: 3 })
//   await syncInstallation(inst.id)

export interface FakeRepo {
  id: number
  name: string
  full_name: string
  private: boolean
  default_branch: string
  archived: boolean
  owner: { login: string; id: number; type: string }
  html_url: string
}

export interface FakeAccount {
  login: string
  id: number
  type: 'Organization' | 'User'
  avatar_url: string
}

export interface FakeInstallation {
  id: number
  account: FakeAccount
  repository_selection: 'all' | 'selected'
  suspended_at: string | null
  repositories: FakeRepo[]
}

export interface FakeRequest {
  method: string
  path: string
  query: URLSearchParams
  authorization: string | null
  host: string
}

type Override = (req: FakeRequest) => Response | undefined | Promise<Response | undefined>

let keyPair: { privateKeyPem: string; publicKey: KeyObject } | null = null

/** One RSA key per test process (generation is slow). PKCS#1, as GitHub hands them out. */
export function fakeAppKeys(): { privateKeyPem: string; publicKey: KeyObject } {
  if (!keyPair) {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const privateKeyPem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
    keyPair = { privateKeyPem, publicKey: createPublicKey(privateKey) }
  }
  return keyPair
}

let seq = 50_000

export class FakeGitHub {
  readonly appId = 4242
  readonly webhookSecret = 'fake-webhook-secret'
  readonly installations = new Map<number, FakeInstallation>()
  readonly requests: FakeRequest[] = []
  /** Lifetime of minted installation tokens. */
  tokenTtlMs = 60 * 60_000
  /** token → installation + expiry. */
  readonly tokens = new Map<string, { installationId: number; expiresAt: number }>()
  /** Page size the fake uses when the client does not ask for one. */
  defaultPerPage = 30
  private overrides: Override[] = []

  get config(): GitHubAppConfig {
    return {
      appId: this.appId,
      slug: 'squash-test',
      name: 'squash (test)',
      htmlUrl: 'https://github.com/apps/squash-test',
      clientId: 'Iv1.fake',
      clientSecret: 'fake-client-secret',
      privateKey: fakeAppKeys().privateKeyPem,
      webhookSecret: this.webhookSecret,
    }
  }

  /** Add an installation with `repos` generated repositories (or explicit ones). */
  addInstallation(
    opts: {
      id?: number
      login?: string
      accountId?: number
      type?: 'Organization' | 'User'
      selection?: 'all' | 'selected'
      repos?: number | Array<Partial<FakeRepo> & { name: string }>
      suspended?: boolean
    } = {},
  ): FakeInstallation {
    const id = opts.id ?? ++seq
    const login = opts.login ?? `acct${id}`
    const account: FakeAccount = {
      login,
      id: opts.accountId ?? ++seq,
      type: opts.type ?? 'Organization',
      avatar_url: `https://avatars.example/${login}`,
    }
    const inst: FakeInstallation = {
      id,
      account,
      repository_selection: opts.selection ?? 'all',
      suspended_at: opts.suspended ? new Date().toISOString() : null,
      repositories: [],
    }
    const specs =
      typeof opts.repos === 'number'
        ? Array.from({ length: opts.repos }, (_, i) => ({ name: `repo-${i}` }))
        : (opts.repos ?? [])
    for (const spec of specs) this.addRepo(inst, spec)
    this.installations.set(id, inst)
    return inst
  }

  addRepo(inst: FakeInstallation, spec: Partial<FakeRepo> & { name: string }): FakeRepo {
    const repo = this.repoPayload(inst.account, spec)
    inst.repositories.push(repo)
    return repo
  }

  /** A repository object as webhooks and the REST API deliver it. */
  repoPayload(account: FakeAccount, spec: Partial<FakeRepo> & { name: string }): FakeRepo {
    return {
      id: spec.id ?? ++seq,
      private: false,
      default_branch: 'main',
      archived: false,
      ...spec,
      full_name: spec.full_name ?? `${account.login}/${spec.name}`,
      owner: spec.owner ?? { login: account.login, id: account.id, type: account.type },
      html_url: `https://github.com/${account.login}/${spec.name}`,
    }
  }

  /** The `installation` object as webhooks and `GET /app/installations/:id` deliver it. */
  installationPayload(inst: FakeInstallation) {
    return {
      id: inst.id,
      account: inst.account,
      repository_selection: inst.repository_selection,
      suspended_at: inst.suspended_at,
      app_id: this.appId,
      target_type: inst.account.type,
      permissions: { metadata: 'read', contents: 'read', pull_requests: 'write' },
      events: ['pull_request'],
    }
  }

  /** Intercept requests; return a Response to short-circuit, or undefined to fall through. */
  on(override: Override): void {
    this.overrides.push(override)
  }

  /** Invalidate every token minted so far (GitHub will answer 401 for them). */
  revokeTokens(): void {
    this.tokens.clear()
  }

  count(method: string, pathPattern: RegExp): number {
    return this.requests.filter((r) => r.method === method && pathPattern.test(r.path)).length
  }

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    const path = url.pathname.replace(/^\/api\/v3(?=\/)/, '')
    const req: FakeRequest = {
      method: request.method.toUpperCase(),
      path,
      query: url.searchParams,
      authorization: request.headers.get('authorization'),
      host: url.host,
    }
    this.requests.push(req)
    let res: Response | undefined
    for (const override of this.overrides) {
      res = await override(req)
      if (res) break
    }
    res ??= this.route(req, url)
    // real fetch responses carry their URL (octokit's paginator reads it)
    Object.defineProperty(res, 'url', { value: request.url })
    return res
  }

  private route(req: FakeRequest, url: URL): Response {
    const getInstallation = req.path.match(/^\/app\/installations\/(\d+)$/)
    const mintToken = req.path.match(/^\/app\/installations\/(\d+)\/access_tokens$/)
    const getRepo = req.path.match(/^\/repos\/([^/]+)\/([^/]+)$/)
    if (req.method === 'GET' && getInstallation) {
      const m = getInstallation
      if (!this.checkJwt(req)) return bad(401, 'A JSON web token could not be decoded')
      const inst = this.installations.get(Number(m[1]))
      if (!inst) return bad(404, 'Not Found')
      return json(200, this.installationPayload(inst))
    }
    if (req.method === 'POST' && mintToken) {
      const m = mintToken
      if (!this.checkJwt(req)) return bad(401, 'A JSON web token could not be decoded')
      const inst = this.installations.get(Number(m[1]))
      if (!inst) return bad(404, 'Not Found')
      if (inst.suspended_at) return bad(403, 'This installation has been suspended')
      const token = `ghs_${randomBytes(12).toString('hex')}`
      const expiresAt = Date.now() + this.tokenTtlMs
      this.tokens.set(token, { installationId: inst.id, expiresAt })
      return json(201, { token, expires_at: new Date(expiresAt).toISOString() })
    }
    if (req.method === 'GET' && req.path === '/installation/repositories') {
      const inst = this.installationForToken(req)
      if (!inst) return bad(401, 'Bad credentials')
      const perPage = Number(req.query.get('per_page') ?? this.defaultPerPage)
      const page = Number(req.query.get('page') ?? 1)
      const all = inst.repositories
      const slice = all.slice((page - 1) * perPage, page * perPage)
      const headers: Record<string, string> = {}
      if (page * perPage < all.length) {
        const next = new URL(url)
        next.searchParams.set('page', String(page + 1))
        next.searchParams.set('per_page', String(perPage))
        headers.link = `<${next.toString()}>; rel="next"`
      }
      return json(
        200,
        { total_count: all.length, repository_selection: inst.repository_selection, repositories: slice },
        headers,
      )
    }
    if (req.method === 'GET' && getRepo) {
      const m = getRepo
      const inst = this.installationForToken(req)
      if (!inst) return bad(401, 'Bad credentials')
      const repo = inst.repositories.find((r) => r.full_name === `${m[1]}/${m[2]}`)
      return repo ? json(200, repo) : bad(404, 'Not Found')
    }
    if (req.method === 'GET' && req.path === '/user') {
      const token = req.authorization?.replace(/^(token|bearer) /i, '')
      if (!token?.startsWith('gho_')) return bad(401, 'Bad credentials')
      return json(200, { login: 'fake-user', id: 1 })
    }
    return bad(404, 'Not Found')
  }

  private installationForToken(req: FakeRequest): FakeInstallation | null {
    const token = req.authorization?.replace(/^token /i, '')
    const entry = token ? this.tokens.get(token) : undefined
    if (!entry || entry.expiresAt <= Date.now()) return null
    return this.installations.get(entry.installationId) ?? null
  }

  /** Verifies the App JWT (RS256 with the fake App key, iss = appId, not expired). */
  private checkJwt(req: FakeRequest): boolean {
    const jwt = req.authorization?.match(/^bearer (.+)$/i)?.[1]
    if (!jwt) return false
    const [h, p, s] = jwt.split('.')
    if (!h || !p || !s) return false
    const ok = verify('sha256', Buffer.from(`${h}.${p}`), fakeAppKeys().publicKey, Buffer.from(s, 'base64url'))
    if (!ok) return false
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString()) as { iss: unknown; exp: number }
    return String(payload.iss) === String(this.appId) && payload.exp * 1000 > Date.now()
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

function bad(status: number, message: string, headers: Record<string, string> = {}): Response {
  return json(status, { message, documentation_url: 'https://docs.github.com/rest' }, headers)
}

export { bad as fakeErrorResponse, json as fakeJsonResponse }

/** `sha256=<hex>` for a webhook body. */
export function signWebhook(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
}

/**
 * Install a fresh FakeGitHub before every test (App config saved into the test DB, octokit routed to
 * the fake, retry waits shrunk to ~1 ms). Call after `setupTestDb()`.
 */
export function setupFakeGitHub(): FakeGitHub {
  let current: FakeGitHub | null = null
  const proxy = new Proxy({} as FakeGitHub, {
    get(_t, prop) {
      if (!current) throw new Error('setupFakeGitHub(): use the fake inside a test or hook')
      const value = Reflect.get(current, prop, current)
      return typeof value === 'function' ? value.bind(current) : value
    },
    set(_t, prop, value) {
      if (!current) throw new Error('setupFakeGitHub(): use the fake inside a test or hook')
      return Reflect.set(current, prop, value, current)
    },
  })
  beforeEach(async () => {
    current = new FakeGitHub()
    resetEnv()
    await saveGitHubAppConfig(current.config)
    setGitHubTestOverrides({ fetch: current.fetch as typeof fetch, retryAfterBaseValue: 1 })
  })
  afterEach(() => {
    setGitHubTestOverrides(null)
    current = null
  })
  return proxy
}
