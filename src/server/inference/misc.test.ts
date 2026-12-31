import { afterEach, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { resetEnv } from '../env'
import { credentialHint, maskSecret, parseCredentials } from './credentials'
import { classifyHttpStatus, InferenceError, retryAfterFromHeaders } from './errors'
import { engineFromCredentials } from './index'
import { MockEngine, mockAllowed } from './mock'
import { extractJson, outputSchema, strictJsonSchema, validateOutput } from './output'
import { RunContext } from './run-context'
import { assertSafeProviderUrl, classifyAddress, guardedFetch, parseProviderUrl } from './url-guard'

describe('url guard', () => {
  test.each([
    ['169.254.169.254', 'blocked'],
    ['169.254.0.1', 'blocked'],
    ['0.0.0.0', 'blocked'],
    ['224.0.0.1', 'blocked'],
    ['255.255.255.255', 'blocked'],
    ['100.100.100.200', 'blocked'],
    ['fe80::1', 'blocked'],
    ['fd00:ec2::254', 'blocked'],
    ['::', 'blocked'],
    ['::ffff:169.254.169.254', 'blocked'],
    ['::ffff:a9fe:a9fe', 'blocked'],
    ['127.0.0.1', 'private'],
    ['127.8.8.8', 'private'],
    ['10.1.2.3', 'private'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['192.168.1.10', 'private'],
    ['100.64.0.1', 'private'],
    ['::1', 'private'],
    ['fd12:3456::1', 'private'],
    ['::ffff:127.0.0.1', 'private'],
    ['::ffff:7f00:1', 'private'],
    ['8.8.8.8', 'ok'],
    ['172.32.0.1', 'ok'],
    ['2606:4700::1111', 'ok'],
    ['not-an-ip', 'blocked'],
  ])('%s → %s', (ip, verdict) => {
    expect(classifyAddress(ip)).toBe(verdict as 'ok')
  })

  test('lexical checks', () => {
    expect(() => parseProviderUrl('ftp://x')).toThrow(/http/)
    expect(() => parseProviderUrl('http://user:pw@host/v1')).toThrow(/API key field/)
    expect(() => parseProviderUrl('not a url')).toThrow(/valid URL/)
    expect(parseProviderUrl('https://api.example.com/v1').hostname).toBe('api.example.com')
  })

  const resolver = (map: Record<string, string[]>) => async (host: string) => map[host] ?? []
  test('every resolved address must pass; metadata never allowed; private needs opt-in', async () => {
    const r = resolver({
      'public.example': ['93.184.216.34'],
      'rebind.example': ['93.184.216.34', '169.254.169.254'],
      'local.example': ['127.0.0.1'],
    })
    await assertSafeProviderUrl('https://public.example/v1', { allowPrivate: false, resolver: r })
    await expect(
      assertSafeProviderUrl('https://rebind.example/v1', { allowPrivate: true, resolver: r }),
    ).rejects.toThrow(/metadata/)
    await expect(
      assertSafeProviderUrl('http://local.example:11434/v1', { allowPrivate: false, resolver: r }),
    ).rejects.toThrow(/SQUASH_ALLOW_PRIVATE_PROVIDER_URLS/)
    await assertSafeProviderUrl('http://local.example:11434/v1', { allowPrivate: true, resolver: r })
    await expect(assertSafeProviderUrl('http://169.254.169.254/latest', { allowPrivate: true })).rejects.toThrow(
      /never connects/,
    )
    await expect(assertSafeProviderUrl('http://[::1]:8000/v1', { allowPrivate: false })).rejects.toThrow(/private/)
    await expect(
      assertSafeProviderUrl('http://metadata.google.internal/', { allowPrivate: true, resolver: r }),
    ).rejects.toThrow(/metadata/)
    await expect(assertSafeProviderUrl('https://nx.example/v1', { allowPrivate: false, resolver: r })).rejects.toThrow(
      /resolve/,
    )
  })

  test('guardedFetch checks each request and refuses redirects', async () => {
    const calls: string[] = []
    const inner = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push(`${String(input)} ${init?.redirect}`)
      return new Response(null, { status: 301, headers: { location: 'http://169.254.169.254/' } })
    }) as typeof fetch
    const f = guardedFetch({ allowPrivate: false, resolver: resolver({ 'ok.example': ['8.8.8.8'] }), fetch: inner })
    await expect(f('http://10.0.0.1/v1/models')).rejects.toThrow(/private/)
    expect(calls).toHaveLength(0)
    await expect(f('https://ok.example/v1/models')).rejects.toThrow(/redirect/)
    expect(calls).toEqual(['https://ok.example/v1/models manual'])
  })
})

describe('output helpers', () => {
  test('object schemas pass through; others are wrapped', () => {
    expect(outputSchema(z.object({ a: z.string() })).wrapped).toBe(false)
    const wrapped = outputSchema(z.array(z.number()))
    expect(wrapped.wrapped).toBe(true)
    expect(wrapped.json.required).toEqual(['value'])
    expect(validateOutput(z.array(z.number()), { value: [1, 2] }, true)).toEqual({ ok: true, value: [1, 2] })
  })
  test('strict schema: all required, optional → nullable, nested, no extras', () => {
    const json = strictJsonSchema(
      outputSchema(
        z.object({ a: z.string(), b: z.number().optional(), c: z.array(z.object({ d: z.string().optional() })) }),
      ).json,
    )
    expect(json.required).toEqual(['a', 'b', 'c'])
    expect(json.additionalProperties).toBe(false)
    const props = json.properties as Record<string, Record<string, unknown>>
    expect(props.b?.anyOf).toBeDefined()
    const item = (props.c as { items: { required: string[]; additionalProperties: boolean } }).items
    expect(item.required).toEqual(['d'])
    expect(item.additionalProperties).toBe(false)
  })
  test('validateOutput strips strict-mode nulls and reports issues', () => {
    const s = z.object({ a: z.string(), b: z.number().optional() })
    expect(validateOutput(s, { a: 'x', b: null }, false)).toEqual({ ok: true, value: { a: 'x' } })
    const bad = validateOutput(s, { a: 1 }, false)
    expect(bad.ok).toBe(false)
    expect(!bad.ok && bad.error).toContain('a:')
  })
  test('extractJson', () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 })
    expect(extractJson('Sure!\n```json\n{"a":2}\n```\nThanks')).toEqual({ a: 2 })
    expect(extractJson('Result: {"a":3} done')).toEqual({ a: 3 })
    expect(extractJson('[1,2]')).toEqual([1, 2])
    expect(extractJson('no json here')).toBeUndefined()
    expect(extractJson('')).toBeUndefined()
  })
})

describe('errors', () => {
  test('retry-after parsing', () => {
    expect(retryAfterFromHeaders(new Headers({ 'retry-after': '3' }))).toBe(3000)
    expect(retryAfterFromHeaders(new Headers({ 'retry-after-ms': '1500' }))).toBe(1500)
    expect(retryAfterFromHeaders(new Headers())).toBeUndefined()
  })
  test('status classification and retryability', () => {
    expect(classifyHttpStatus(401, 'bad key').kind).toBe('auth')
    expect(classifyHttpStatus(403, 'no access to model x').kind).toBe('model_not_found')
    expect(classifyHttpStatus(404, 'not found').kind).toBe('model_not_found')
    expect(classifyHttpStatus(400, 'invalid model id').kind).toBe('model_not_found')
    expect(classifyHttpStatus(429, 'slow down').retryable).toBe(true)
    expect(classifyHttpStatus(502, 'bad gateway').kind).toBe('unavailable')
    expect(new InferenceError('auth', 'x').retryable).toBe(false)
    expect(new InferenceError('refused', 'x').retryable).toBe(false)
  })
})

describe('credentials', () => {
  test('per-kind validation', () => {
    expect(parseCredentials('anthropic', { apiKey: ' sk-ant-api03-abcdef ' })).toEqual({
      ok: true,
      value: { apiKey: 'sk-ant-api03-abcdef' },
    })
    expect(parseCredentials('anthropic', {}).ok).toBe(false)
    expect(parseCredentials('openai', { apiKey: 'sk proj with spaces' }).ok).toBe(false)
    expect(parseCredentials('openai_compatible', {})).toEqual({ ok: true, value: { apiKey: undefined } })
    expect(parseCredentials('openai_compatible', { apiKey: '' })).toEqual({ ok: true, value: { apiKey: undefined } })
    expect(parseCredentials('claude_code', { oauthToken: 'sk-ant-oat01-abcdefgh' }).ok).toBe(true)
    const codexOk = parseCredentials('codex', {
      authJson: JSON.stringify({ tokens: { refresh_token: 'r', access_token: 'a' } }),
    })
    expect(codexOk.ok).toBe(true)
    const notJson = parseCredentials('codex', { authJson: 'not json' })
    expect(!notJson.ok && notJson.error).toContain('not valid JSON')
    const empty = parseCredentials('codex', { authJson: '{"tokens":{}}' })
    expect(!empty.ok && empty.error).toContain('codex login')
  })
  test('masked hints never contain the secret', () => {
    expect(maskSecret('sk-ant-api03-AAAABBBBCCCCDDDD4f2a')).toBe('sk-ant-…4f2a')
    expect(maskSecret('sk-proj-abcdefghijklmnop1234')).toBe('sk-proj-…1234')
    expect(maskSecret('sk-or-v1-0123456789abcdefwxyz')).toBe('sk-or-…wxyz')
    expect(maskSecret('short')).toBe('…')
    expect(credentialHint('codex', { authJson: JSON.stringify({ tokens: { account_id: 'acct-98765' } }) })).toBe(
      'ChatGPT account …8765',
    )
    expect(credentialHint('openai_compatible', {})).toBeNull()
  })
  test('engineFromCredentials validates first', () => {
    expect(() => engineFromCredentials('anthropic', {})).toThrow(InferenceError)
    expect(() => engineFromCredentials('openai_compatible', {}, null)).toThrow(/base URL/)
    expect(() => engineFromCredentials('openai_compatible', {}, 'ftp://x')).toThrow(/http/)
    expect(engineFromCredentials('openai', { apiKey: 'sk-abcdefgh12345' }).kind).toBe('openai')
  })
})

describe('mock engine', () => {
  const saved = { ...process.env }
  afterEach(() => {
    process.env = { ...saved }
    resetEnv()
  })
  const schema = z.object({ summary: z.string() })

  test('returns mockOutput validated, deterministic usage', async () => {
    const engine = new MockEngine()
    const req = {
      model: 'mock-1',
      system: 'sys',
      prompt: 'x'.repeat(400),
      schema,
      mockOutput: () => ({ summary: 'hi' }),
    }
    const a = await engine.run(req)
    const b = await engine.run(req)
    expect(a.output).toEqual({ summary: 'hi' })
    expect(a.usage).toEqual(b.usage)
    expect(a.usage).toEqual({ inputTokens: 101, outputTokens: 4, costUsd: 0 })
  })
  test('invalid or missing mockOutput', async () => {
    const engine = new MockEngine()
    expect(
      (
        await engine
          .run({ model: 'm', system: '', prompt: '', schema, mockOutput: () => ({ nope: 1 }) as never })
          .catch((e) => e)
      ).kind,
    ).toBe('invalid_output')
    expect((await engine.run({ model: 'm', system: '', prompt: '', schema }).catch((e) => e)).kind).toBe(
      'not_configured',
    )
  })
  test('only under test or dev auth, never in production', () => {
    expect(mockAllowed()).toBe(true)
    process.env.NODE_ENV = 'development'
    resetEnv()
    expect(mockAllowed()).toBe(false)
    process.env.SQUASH_DEV_AUTH = '1'
    resetEnv()
    expect(mockAllowed()).toBe(true)
    process.env.NODE_ENV = 'production'
    resetEnv()
    expect(mockAllowed()).toBe(false)
    expect(() => new MockEngine()).toThrow(/development and tests/)
  })
})

describe('RunContext', () => {
  test('the timeout counts from start(): a run queued for longer than its timeout still gets all of it', async () => {
    const ctx = new RunContext(undefined, 30, { start: false })
    await Bun.sleep(60)
    expect(ctx.signal.aborted).toBe(false)
    expect(ctx.elapsedMs).toBe(0)
    ctx.start()
    ctx.start() // again: the clock does not restart
    await Bun.sleep(10)
    expect(ctx.signal.aborted).toBe(false)
    await Bun.sleep(40)
    expect(ctx.stopReason).toMatchObject({ kind: 'timeout' })
    ctx.dispose()
  })

  test("the caller's signal stops it before the clock starts", () => {
    const parent = new AbortController()
    const ctx = new RunContext(parent.signal, 1000, { start: false })
    parent.abort()
    expect(ctx.stopReason).toMatchObject({ kind: 'aborted' })
    ctx.start() // no timer for a stopped run
    expect(ctx.stopReason).toMatchObject({ kind: 'aborted' })
    ctx.dispose()
  })

  test('started at once by default', async () => {
    const ctx = new RunContext(undefined, 20)
    await Bun.sleep(40)
    expect(ctx.stopReason).toMatchObject({ kind: 'timeout' })
    ctx.dispose()
  })
})
