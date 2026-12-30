import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { AnthropicEngine, anthropicModelTraits, resetAnthropicFeatureCache } from './anthropic'
import { InferenceError } from './errors'
import { anthropicError, anthropicSse, type FakeResponder, type FakeServer, fakeServer } from './testing'

const schema = z.object({
  summary: z.string(),
  findings: z.array(z.object({ path: z.string(), line: z.number().int(), severity: z.enum(['high', 'low']) })),
})
const valid = { summary: 'Looks fine', findings: [{ path: 'src/app.ts', line: 3, severity: 'low' }] }

let workspace: string
let server: FakeServer | null = null

beforeAll(() => {
  workspace = mkdtempSync(path.join(tmpdir(), 'squash-anthropic-test-'))
  mkdirSync(path.join(workspace, 'src'))
  writeFileSync(path.join(workspace, 'src', 'app.ts'), 'const a = 1\nexport function hello() {\n  return a\n}\n')
})
afterAll(() => rmSync(workspace, { recursive: true, force: true }))
afterEach(() => {
  server?.stop()
  server = null
  resetAnthropicFeatureCache()
})

function setup(respond: FakeResponder | Response[]): { engine: AnthropicEngine; server: FakeServer } {
  const responder: FakeResponder = Array.isArray(respond)
    ? (_req, i) => respond[i]?.clone() ?? new Response('unexpected extra request', { status: 500 })
    : respond
  server = fakeServer(responder)
  return {
    engine: new AnthropicEngine({ apiKey: 'sk-ant-test-key-123456', baseURL: server.url, maxRetries: 0 }),
    server,
  }
}

type Body = { messages: Array<{ role: string; content: unknown }>; [k: string]: unknown }
const body = (s: FakeServer, i: number) => s.requests[i]?.body as Body

const baseReq = {
  model: 'claude-opus-5-5',
  system: 'You review code.',
  prompt: 'Review this diff.',
  schema,
}

describe('model traits', () => {
  test.each([
    ['claude-opus-5-5', true, true],
    ['claude-sonnet-5-5', true, true],
    ['claude-fable-5-2', true, true],
    ['claude-mythos-5-1', true, true],
    ['claude-opus-4-6', true, true],
    ['claude-haiku-5-5', true, true],
    ['some-future-model', true, true],
    ['claude-opus-4-5', false, true],
    ['claude-haiku-4-5', false, false],
    ['claude-sonnet-4-5-20250929', false, false],
    ['claude-opus-4-20250514', false, false],
    ['claude-3-5-sonnet-latest', false, false],
  ])('%s adaptive=%p effort=%p', (model, adaptive, effort) => {
    const t = anthropicModelTraits(model)
    expect(t.adaptiveThinking).toBe(adaptive)
    expect(t.effort).toBe(effort)
  })
  test('max_tokens by generation', () => {
    expect(anthropicModelTraits('claude-opus-5-5').maxTokens).toBe(64000)
    expect(anthropicModelTraits('claude-opus-4-1').maxTokens).toBe(32000)
    expect(anthropicModelTraits('claude-3-haiku-20240307').maxTokens).toBe(8192)
  })
})

describe('tool loop', () => {
  test('multi-step with parallel tool calls, then a validated submit', async () => {
    const { engine, server } = setup([
      anthropicSse(
        [
          { type: 'thinking', thinking: '', signature: 'sig-abc' },
          { type: 'text', text: 'Let me look.' },
          {
            type: 'tool_use',
            id: 'tu_1',
            name: 'read_file',
            input: { path: 'src/app.ts', start_line: 2, end_line: 3 },
          },
          { type: 'tool_use', id: 'tu_2', name: 'grep', input: { pattern: 'hello' } },
        ],
        { inputTokens: 1000, outputTokens: 40, cacheRead: 500 },
      ),
      anthropicSse([{ type: 'tool_use', id: 'tu_3', name: 'submit_result', input: valid }], {
        inputTokens: 1200,
        outputTokens: 60,
      }),
    ])
    const result = await engine.run({ ...baseReq, workspaceDir: workspace })
    expect(result.output).toEqual(valid as z.infer<typeof schema>)
    expect(result.steps).toBe(2)
    expect(result.usage).toEqual({ inputTokens: 2700, outputTokens: 100 })

    const first = body(server, 0)
    expect(server.requests[0]?.path).toBe('/v1/messages')
    expect(server.requests[0]?.headers['anthropic-beta']).toContain('server-side-fallback-2026-07-01')
    expect(first.stream).toBe(true)
    expect(first.thinking).toEqual({ type: 'adaptive' })
    expect(first.output_config).toEqual({ effort: 'high' })
    expect(first.fallbacks).toBe('default')
    expect(first.cache_control).toEqual({ type: 'ephemeral' })
    expect(first.tool_choice).toBeUndefined()
    expect(first.max_tokens).toBe(64000)
    expect((first.tools as Array<{ name: string }>).map((t) => t.name)).toEqual([
      'read_file',
      'list_dir',
      'grep',
      'submit_result',
    ])
    expect(String(first.system)).toContain('submit_result')

    const second = body(server, 1)
    expect(second.messages).toHaveLength(3)
    const assistant = second.messages[1] as { role: string; content: Array<{ type: string; signature?: string }> }
    expect(assistant.role).toBe('assistant')
    // The assistant turn (thinking block included) is passed back unchanged.
    expect(assistant.content[0]).toMatchObject({ type: 'thinking', signature: 'sig-abc' })
    const results = second.messages[2]?.content as Array<{
      type: string
      tool_use_id: string
      content: string
      is_error?: boolean
    }>
    expect(results.map((r) => r.tool_use_id)).toEqual(['tu_1', 'tu_2'])
    expect(results[0]?.content).toContain('     2\texport function hello() {')
    expect(results[1]?.content).toContain('src/app.ts:2:')
    expect(results.every((r) => !r.is_error)).toBe(true)
  })

  test('a path escape from the model comes back as a tool error, not file contents', async () => {
    const { engine, server } = setup([
      anthropicSse([{ type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: '../../../../etc/passwd' } }]),
      anthropicSse([{ type: 'tool_use', id: 'tu_2', name: 'submit_result', input: valid }]),
    ])
    await engine.run({ ...baseReq, workspaceDir: workspace })
    const results = body(server, 1).messages[2]?.content as Array<{ content: string; is_error?: boolean }>
    expect(results[0]?.is_error).toBe(true)
    expect(results[0]?.content).toContain('escapes')
    expect(results[0]?.content).not.toContain('root:')
  })

  test('no workspace → only the submit tool is offered', async () => {
    const { engine, server } = setup([
      anthropicSse([{ type: 'tool_use', id: 't', name: 'submit_result', input: valid }]),
    ])
    await engine.run(baseReq)
    expect((body(server, 0).tools as Array<{ name: string }>).map((t) => t.name)).toEqual(['submit_result'])
  })

  test('invalid final output → one repair → success', async () => {
    const { engine, server } = setup([
      anthropicSse([
        {
          type: 'tool_use',
          id: 'tu_1',
          name: 'submit_result',
          input: { summary: 'x', findings: [{ path: 'a', line: 'three' }] },
        },
      ]),
      anthropicSse([{ type: 'tool_use', id: 'tu_2', name: 'submit_result', input: valid }]),
    ])
    const result = await engine.run(baseReq)
    expect(result.output).toEqual(valid as z.infer<typeof schema>)
    const repair = body(server, 1).messages[2]?.content as Array<{ is_error?: boolean; content: string }>
    expect(repair[0]?.is_error).toBe(true)
    expect(repair[0]?.content).toContain('findings.0.line')
  })

  test('invalid twice → invalid_output', async () => {
    const bad = { summary: 1 }
    const { engine } = setup([
      anthropicSse([{ type: 'tool_use', id: 'a', name: 'submit_result', input: bad }]),
      anthropicSse([{ type: 'tool_use', id: 'b', name: 'submit_result', input: bad }]),
    ])
    const error = await engine.run(baseReq).catch((e) => e)
    expect(error).toBeInstanceOf(InferenceError)
    expect(error.kind).toBe('invalid_output')
    expect(error.retryable).toBe(true)
  })

  test('a JSON text answer is accepted; prose triggers a repair nudge', async () => {
    const one = setup([
      anthropicSse([{ type: 'text', text: `Here you go:\n\`\`\`json\n${JSON.stringify(valid)}\n\`\`\`` }]),
    ])
    expect((await one.engine.run(baseReq)).output).toEqual(valid as z.infer<typeof schema>)
    one.server.stop()

    const two = setup([
      anthropicSse([{ type: 'text', text: 'I think it is fine.' }]),
      anthropicSse([{ type: 'tool_use', id: 'x', name: 'submit_result', input: valid }]),
    ])
    await two.engine.run(baseReq)
    const nudge = body(two.server, 1).messages[2]
    expect(nudge?.role).toBe('user')
    expect(String(nudge?.content)).toContain('did not call submit_result')
  })

  test('non-object schemas are wrapped in { value } and unwrapped', async () => {
    const { engine, server } = setup([
      anthropicSse([{ type: 'tool_use', id: 't', name: 'submit_result', input: { value: ['a', 'b'] } }]),
    ])
    const result = await engine.run({ ...baseReq, schema: z.array(z.string()) })
    expect(result.output).toEqual(['a', 'b'])
    const submit = (
      body(server, 0).tools as Array<{ name: string; input_schema: { properties: Record<string, unknown> } }>
    ).find((t) => t.name === 'submit_result')
    expect(Object.keys(submit?.input_schema.properties ?? {})).toEqual(['value'])
  })

  test('step cap: final-turn warning, then invalid_output', async () => {
    const { engine, server } = setup(() =>
      anthropicSse([{ type: 'tool_use', id: `t${Math.random()}`, name: 'list_dir', input: {} }]),
    )
    const error = await engine.run({ ...baseReq, workspaceDir: workspace, maxSteps: 3 }).catch((e) => e)
    expect(error.kind).toBe('invalid_output')
    expect(error.message).toContain('maxSteps')
    expect(server.requests).toHaveLength(3)
    const lastUser = body(server, 2).messages.at(-1)?.content as Array<{ type: string; text?: string }>
    expect(lastUser.at(-1)).toMatchObject({ type: 'text' })
    expect(lastUser.at(-1)?.text).toContain('out of tool budget')
  })

  test('refusal stop reason → refused with category', async () => {
    const { engine } = setup([
      anthropicSse([{ type: 'text', text: '' }], {
        stopReason: 'refusal',
        stopDetails: { type: 'refusal', category: 'cyber', explanation: null },
      }),
    ])
    const error = await engine.run(baseReq).catch((e) => e)
    expect(error.kind).toBe('refused')
    expect(error.message).toContain('cyber')
    expect(error.retryable).toBe(false)
  })

  test('tool call cut off at max_tokens is never executed', async () => {
    const { engine, server } = setup([
      anthropicSse([{ type: 'tool_use', id: 't', name: 'read_file', input: { path: 'src/app.ts' } }], {
        stopReason: 'max_tokens',
      }),
    ])
    const error = await engine.run({ ...baseReq, workspaceDir: workspace }).catch((e) => e)
    expect(error.kind).toBe('invalid_output')
    expect(server.requests).toHaveLength(1)
  })
})

describe('errors', () => {
  test('429 → rate_limited with retry-after', async () => {
    const { engine } = setup([
      anthropicError(429, 'rate_limit_error', 'Number of requests has exceeded your rate limit', {
        'retry-after': '7',
      }),
    ])
    const error = await engine.run(baseReq).catch((e) => e)
    expect(error).toBeInstanceOf(InferenceError)
    expect(error.kind).toBe('rate_limited')
    expect(error.retryAfterMs).toBe(7000)
    expect(error.retryable).toBe(true)
  })
  test.each([
    [401, 'authentication_error', 'invalid x-api-key', 'auth'],
    [403, 'permission_error', 'Your API key does not have permission to use the specified resource.', 'auth'],
    [404, 'not_found_error', 'model: claude-nope', 'model_not_found'],
    [529, 'overloaded_error', 'Overloaded', 'unavailable'],
    [500, 'api_error', 'Internal server error', 'unavailable'],
    [400, 'invalid_request_error', 'prompt is too long: 1200000 tokens > 1000000 maximum', 'bad_request'],
  ])('%i %s → %s', async (status, type, message, kind) => {
    const { engine } = setup([anthropicError(status, type, message)])
    const error = await engine.run(baseReq).catch((e) => e)
    expect(error.kind).toBe(kind)
  })

  test('a 400 for an unsupported feature drops it for that model and retries', async () => {
    const { engine, server } = setup([
      anthropicError(400, 'invalid_request_error', 'thinking.type: adaptive thinking is not supported on this model'),
      anthropicSse([{ type: 'tool_use', id: 't', name: 'submit_result', input: valid }]),
    ])
    await engine.run(baseReq)
    expect(body(server, 0).thinking).toEqual({ type: 'adaptive' })
    expect(body(server, 1).thinking).toBeUndefined()
    expect(body(server, 1).output_config).toEqual({ effort: 'high' })
  })

  test('a call wanted in seconds asks for low effort and no extended thinking', async () => {
    const answer = () => anthropicSse([{ type: 'tool_use', id: 't', name: 'submit_result', input: valid }])
    const { engine, server } = setup([answer(), answer(), answer()])
    await engine.run({ ...baseReq, effort: 'low' })
    // `thinking` is left out, never sent as "disabled": current models reject that
    expect(body(server, 0).thinking).toBeUndefined()
    expect(body(server, 0).output_config).toEqual({ effort: 'low' })
    // a model without the effort setting gets neither, as before
    await engine.run({ ...baseReq, model: 'claude-haiku-4-5', effort: 'low' })
    expect(body(server, 1).thinking).toBeUndefined()
    expect(body(server, 1).output_config).toBeUndefined()
    // and the next ordinary call reasons at full depth again
    await engine.run(baseReq)
    expect(body(server, 2).thinking).toEqual({ type: 'adaptive' })
    expect(body(server, 2).output_config).toEqual({ effort: 'high' })
  })

  test('legacy models get no thinking or effort', async () => {
    const { engine, server } = setup([
      anthropicSse([{ type: 'tool_use', id: 't', name: 'submit_result', input: valid }]),
    ])
    await engine.run({ ...baseReq, model: 'claude-haiku-4-5' })
    expect(body(server, 0).thinking).toBeUndefined()
    expect(body(server, 0).output_config).toBeUndefined()
  })

  test('caller abort → aborted; deadline → timeout', async () => {
    const slow: FakeResponder = async () => {
      await Bun.sleep(2000)
      return anthropicSse([{ type: 'tool_use', id: 't', name: 'submit_result', input: valid }])
    }
    const a = setup(slow)
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 50)
    const aborted = await a.engine.run({ ...baseReq, signal: controller.signal }).catch((e) => e)
    expect(aborted.kind).toBe('aborted')
    a.server.stop()

    const b = setup(slow)
    const timedOut = await b.engine.run({ ...baseReq, timeoutMs: 100 }).catch((e) => e)
    expect(timedOut.kind).toBe('timeout')
    expect(timedOut.retryable).toBe(true)
  })
})

describe('listModels / test', () => {
  test('lists models with context windows', async () => {
    const { engine } = setup([
      Response.json({
        data: [
          {
            type: 'model',
            id: 'claude-opus-5-5',
            display_name: 'Claude Opus 5.5',
            created_at: '2026-01-01T00:00:00Z',
            max_input_tokens: 1000000,
          },
          {
            type: 'model',
            id: 'claude-haiku-5-5',
            display_name: 'Claude Haiku 5.5',
            created_at: '2026-01-01T00:00:00Z',
          },
        ],
        has_more: false,
        first_id: 'claude-opus-5-5',
        last_id: 'claude-haiku-5-5',
      }),
    ])
    expect(await engine.listModels()).toEqual([
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', contextWindow: 1000000 },
      { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', contextWindow: undefined },
    ])
  })
  test('test(model) uses the free models endpoint and explains failures', async () => {
    const ok = setup([
      Response.json({ type: 'model', id: 'claude-opus-5-5', display_name: 'x', created_at: '2026-01-01T00:00:00Z' }),
    ])
    expect(await ok.engine.test('claude-opus-5-5')).toEqual({ ok: true })
    expect(ok.server.requests[0]?.path).toBe('/v1/models/claude-opus-5-5')
    ok.server.stop()

    const badKey = setup([anthropicError(401, 'authentication_error', 'invalid x-api-key')])
    const r1 = await badKey.engine.test()
    expect(r1.ok).toBe(false)
    expect(!r1.ok && r1.error).toContain('rejected the credentials')
    badKey.server.stop()

    const noModel = setup([anthropicError(404, 'not_found_error', 'model: claude-nope')])
    const r2 = await noModel.engine.test('claude-nope')
    expect(!r2.ok && r2.error).toContain('no access to it')
  })
  test('unreachable host', async () => {
    const engine = new AnthropicEngine({ apiKey: 'sk-ant-x-123456789', baseURL: 'http://127.0.0.1:1', maxRetries: 0 })
    const r = await engine.test()
    expect(!r.ok && r.error).toContain('Could not reach')
  })
})
