import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { InferenceError } from './errors'
import { OpenAiEngine, type OpenAiKind, resetOpenAiModeCache } from './openai'
import { type FakeResponder, type FakeServer, fakeServer, openAiCompletion, openAiError } from './testing'

const schema = z.object({ summary: z.string(), score: z.number().int().min(1).max(10), note: z.string().optional() })
const valid = { summary: 'ok', score: 3 }

let workspace: string
let server: FakeServer | null = null

beforeAll(() => {
  workspace = mkdtempSync(path.join(tmpdir(), 'squash-openai-test-'))
  writeFileSync(path.join(workspace, 'main.go'), 'package main\n\nfunc main() {\n\tprintln("hi")\n}\n')
  writeFileSync(path.join(workspace, '.env'), 'SECRET=1\n')
})
afterAll(() => rmSync(workspace, { recursive: true, force: true }))
afterEach(() => {
  server?.stop()
  server = null
  resetOpenAiModeCache()
})

function setup(respond: FakeResponder | Response[], kind: OpenAiKind = 'openai_compatible') {
  const responder: FakeResponder = Array.isArray(respond)
    ? (_req, i) => respond[i]?.clone() ?? new Response('unexpected extra request', { status: 500 })
    : respond
  server = fakeServer(responder)
  const engine = new OpenAiEngine({
    kind,
    apiKey: 'sk-test-1234567890',
    baseURL: `${server.url}/v1`,
    unguarded: true,
    maxRetries: 0,
  })
  return { engine, server }
}

type Body = {
  messages: Array<Record<string, unknown>>
  tools?: Array<{ function: { name: string } }>
  [k: string]: unknown
}
const body = (s: FakeServer, i: number) => s.requests[i]?.body as Body
const baseReq = { model: 'qwen3-coder', system: 'You review code.', prompt: 'Review.', schema }

describe('tool loop', () => {
  test('multi-step with parallel tool calls then submit; usage summed', async () => {
    const { engine, server } = setup([
      openAiCompletion(
        {
          content: null,
          toolCalls: [
            { id: 'c1', name: 'read_file', arguments: { path: 'main.go' } },
            { id: 'c2', name: 'read_file', arguments: { path: '.env' } },
            { id: 'c3', name: 'list_dir', arguments: {} },
          ],
        },
        { promptTokens: 500, completionTokens: 30 },
      ),
      openAiCompletion(
        { toolCalls: [{ id: 'c4', name: 'submit_result', arguments: valid }] },
        { promptTokens: 800, completionTokens: 40 },
      ),
    ])
    const result = await engine.run({ ...baseReq, workspaceDir: workspace })
    expect(result.output).toEqual(valid)
    expect(result.steps).toBe(2)
    expect(result.usage).toEqual({ inputTokens: 1300, outputTokens: 70 })

    const first = body(server, 0)
    expect(server.requests[0]?.path).toBe('/v1/chat/completions')
    expect(first.tool_choice).toBe('auto')
    expect(first.tools?.map((t) => t.function.name)).toEqual(['read_file', 'list_dir', 'grep', 'submit_result'])
    expect(first.max_tokens).toBeUndefined()
    expect(first.parallel_tool_calls).toBeUndefined()
    expect(first.response_format).toBeUndefined()

    const msgs = body(server, 1).messages
    expect(msgs[2]).toMatchObject({ role: 'assistant' })
    expect(msgs.slice(3).map((m) => [m.role, m.tool_call_id])).toEqual([
      ['tool', 'c1'],
      ['tool', 'c2'],
      ['tool', 'c3'],
    ])
    expect(String(msgs[3]?.content)).toContain('func main()')
    expect(String(msgs[4]?.content)).toContain('Error: refused')
    expect(String(msgs[5]?.content)).not.toContain('.env')
  })

  test('strict-mode nulls for optional fields are accepted', async () => {
    const { engine } = setup([
      openAiCompletion({ toolCalls: [{ id: 'c', name: 'submit_result', arguments: { ...valid, note: null } }] }),
    ])
    expect((await engine.run(baseReq)).output).toEqual(valid)
  })

  test('invalid JSON arguments → repair → success', async () => {
    const { engine, server } = setup([
      openAiCompletion({ toolCalls: [{ id: 'c1', name: 'submit_result', arguments: '{"summary": "x", score: 3' }] }),
      openAiCompletion({ toolCalls: [{ id: 'c2', name: 'submit_result', arguments: valid }] }),
    ])
    expect((await engine.run(baseReq)).output).toEqual(valid)
    const repair = body(server, 1).messages.at(-1)
    expect(repair).toMatchObject({ role: 'tool', tool_call_id: 'c1' })
    expect(String(repair?.content)).toContain('not valid JSON')
  })

  test('schema-invalid twice → invalid_output', async () => {
    const bad = { summary: 'x', score: 99 }
    const { engine } = setup([
      openAiCompletion({ toolCalls: [{ id: 'a', name: 'submit_result', arguments: bad }] }),
      openAiCompletion({ toolCalls: [{ id: 'b', name: 'submit_result', arguments: bad }] }),
    ])
    const error = await engine.run(baseReq).catch((e) => e)
    expect(error.kind).toBe('invalid_output')
    expect(error.message).toContain('score')
  })

  test('JSON in plain content (with <think>) is accepted', async () => {
    const { engine } = setup([
      openAiCompletion({ content: `<think>{"not": "this"}</think>\n${JSON.stringify(valid)}` }),
    ])
    expect((await engine.run(baseReq)).output).toEqual(valid)
  })

  test('step cap', async () => {
    const { engine, server } = setup(() =>
      openAiCompletion({ toolCalls: [{ id: `c${Math.random()}`, name: 'list_dir', arguments: {} }] }),
    )
    const error = await engine.run({ ...baseReq, workspaceDir: workspace, maxSteps: 2 }).catch((e) => e)
    expect(error.kind).toBe('invalid_output')
    expect(server.requests).toHaveLength(2)
    expect(body(server, 1).messages.at(-1)).toMatchObject({ role: 'user' })
    expect(String(body(server, 1).messages.at(-1)?.content)).toContain('out of tool budget')
  })

  test('content filter / refusal → refused', async () => {
    const a = setup([openAiCompletion({ content: '' }, { finishReason: 'content_filter' })])
    expect((await a.engine.run(baseReq).catch((e) => e)).kind).toBe('refused')
    a.server.stop()
    const b = setup([openAiCompletion({ content: null, refusal: "I can't help with that." })])
    const e = await b.engine.run(baseReq).catch((e) => e)
    expect(e.kind).toBe('refused')
    expect(e.message).toContain("can't help")
  })
})

describe('degrading', () => {
  test('tools unsupported → JSON mode with json_object; decision remembered', async () => {
    const { engine, server } = setup([
      openAiError(400, 'registry.ollama.ai/library/llama2:latest does not support tools'),
      openAiCompletion({ content: JSON.stringify(valid) }),
      openAiCompletion({ content: JSON.stringify(valid) }),
    ])
    expect((await engine.run({ ...baseReq, workspaceDir: workspace })).output).toEqual(valid)
    const second = body(server, 1)
    expect(second.tools).toBeUndefined()
    expect(second.response_format).toEqual({ type: 'json_object' })
    expect(String(second.messages[0]?.content)).toContain('JSON Schema')
    // Second run goes straight to JSON mode.
    await engine.run(baseReq)
    expect(server.requests).toHaveLength(3)
    expect(body(server, 2).tools).toBeUndefined()
  })

  test('the caller is told when the run lost its file tools, so the prompt never promises them', async () => {
    const { engine, server } = setup([
      openAiError(400, 'registry.ollama.ai/library/llama2:latest does not support tools'),
      openAiCompletion({ content: JSON.stringify(valid) }),
    ])
    const seen: boolean[] = []
    const system = ({ workspaceTools }: { workspaceTools: boolean }) => {
      seen.push(workspaceTools)
      return workspaceTools ? 'EXPLORE THE CHECKOUT' : 'DIFF ONLY'
    }
    await engine.run({ ...baseReq, system, workspaceDir: workspace })
    expect(seen).toEqual([true, false])
    expect(String(body(server, 0).messages[0]?.content)).toContain('EXPLORE THE CHECKOUT')
    const fallback = String(body(server, 1).messages[0]?.content)
    expect(fallback).toContain('DIFF ONLY')
    expect(fallback).not.toContain('EXPLORE')
    expect(fallback).not.toContain('read_file')
  })

  test('OpenRouter "no endpoints support tool use" 404 also degrades', async () => {
    const { engine } = setup([
      openAiError(
        404,
        'No endpoints found that support tool use. To learn more about provider routing, visit: https://openrouter.ai/docs',
      ),
      openAiCompletion({ content: JSON.stringify(valid) }),
    ])
    expect((await engine.run(baseReq)).output).toEqual(valid)
  })

  test('response_format unsupported → plain JSON prompt', async () => {
    const { engine, server } = setup([
      openAiError(400, '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set'),
      openAiError(400, 'response_format type json_object is not supported by this model'),
      openAiCompletion({ content: `\`\`\`json\n${JSON.stringify(valid)}\n\`\`\`` }),
    ])
    expect((await engine.run(baseReq)).output).toEqual(valid)
    expect(body(server, 2).response_format).toBeUndefined()
  })

  test('JSON mode repair: prose → nudge → JSON', async () => {
    const { engine, server } = setup([
      openAiError(422, 'tools are not supported'),
      openAiCompletion({ content: 'Looks good to me!' }),
      openAiCompletion({ content: JSON.stringify(valid) }),
    ])
    expect((await engine.run(baseReq)).output).toEqual(valid)
    expect(String(body(server, 2).messages.at(-1)?.content)).toContain('not a JSON object')
  })

  test('missing usage is tolerated', async () => {
    const { engine } = setup([
      openAiCompletion({ toolCalls: [{ id: 'c', name: 'submit_result', arguments: valid }] }, { noUsage: true }),
    ])
    expect((await engine.run(baseReq)).usage).toEqual({ inputTokens: 0, outputTokens: 0 })
  })
})

describe('a call wanted in seconds', () => {
  const answer = () => openAiCompletion({ toolCalls: [{ id: 'c1', name: 'submit_result', arguments: valid }] })

  test('OpenAI is asked for low reasoning effort; a review is not', async () => {
    const { engine, server } = setup([answer(), answer()], 'openai')
    await engine.run({ ...baseReq, model: 'gpt-6.2', effort: 'low' })
    expect(body(server, 0).reasoning_effort).toBe('low')
    await engine.run({ ...baseReq, model: 'gpt-6.2' })
    expect(body(server, 1).reasoning_effort).toBeUndefined()
  })

  test('a model that takes no reasoning effort: the call is repeated without it, and that is remembered', async () => {
    const { engine, server } = setup(
      [
        openAiError(400, "Unsupported parameter: 'reasoning_effort' is not supported with this model.", {
          code: 'unsupported_parameter',
        }),
        answer(),
        answer(),
      ],
      'openai',
    )
    const first = await engine.run({ ...baseReq, model: 'gpt-4.1', effort: 'low' })
    expect(first.output).toEqual(valid as z.infer<typeof schema>)
    expect(body(server, 0).reasoning_effort).toBe('low')
    expect(body(server, 1).reasoning_effort).toBeUndefined()
    await engine.run({ ...baseReq, model: 'gpt-4.1', effort: 'low' })
    expect(server.requests).toHaveLength(3)
    expect(body(server, 2).reasoning_effort).toBeUndefined()
  })

  test('any other 400 is not mistaken for it', async () => {
    const { engine, server } = setup([openAiError(400, 'context length exceeded')], 'openai')
    const error = await engine.run({ ...baseReq, effort: 'low' }).catch((e) => e)
    expect(error.kind).toBe('bad_request')
    expect(server.requests).toHaveLength(1)
  })

  test('OpenRouter takes it as reasoning.effort; a compatible endpoint is never sent it', async () => {
    const router = setup([answer()], 'openrouter')
    await router.engine.run({ ...baseReq, effort: 'low' })
    expect(body(router.server, 0).reasoning).toEqual({ effort: 'low' })
    expect(body(router.server, 0).reasoning_effort).toBeUndefined()
    router.server.stop()

    const compatible = setup([answer()])
    await compatible.engine.run({ ...baseReq, effort: 'low' })
    expect(body(compatible.server, 0).reasoning).toBeUndefined()
    expect(body(compatible.server, 0).reasoning_effort).toBeUndefined()
  })
})

describe('OpenRouter', () => {
  test('asks for usage accounting and surfaces cost', async () => {
    const { engine, server } = setup(
      [
        openAiCompletion({ toolCalls: [{ id: 'c1', name: 'list_dir', arguments: {} }] }, { cost: 0.0012 }),
        openAiCompletion({ toolCalls: [{ id: 'c2', name: 'submit_result', arguments: valid }] }, { cost: 0.002 }),
      ],
      'openrouter',
    )
    const result = await engine.run({ ...baseReq, workspaceDir: workspace })
    expect(body(server, 0).usage).toEqual({ include: true })
    expect(server.requests[0]?.headers['x-title']).toBe('squash')
    expect(result.usage.costUsd).toBeCloseTo(0.0032, 6)
  })

  test('test() checks /key then the model list', async () => {
    const { engine, server } = setup(
      (req) =>
        req.path.endsWith('/key')
          ? Response.json({ data: { label: 'x', usage: 0 } })
          : Response.json({
              object: 'list',
              data: [{ id: 'anthropic/claude-opus-5.5', object: 'model', created: 0, owned_by: 'x' }],
            }),
      'openrouter',
    )
    expect(await engine.test('anthropic/claude-opus-5.5')).toEqual({ ok: true })
    const missing = await engine.test('nope/model')
    expect(!missing.ok && missing.error).toContain('no model "nope/model"')
    expect(server.requests[0]?.path).toBe('/v1/key')
  })
})

describe('errors and test()', () => {
  test('429 with retry-after → rate_limited', async () => {
    const { engine } = setup([openAiError(429, 'Rate limit reached', {}, { 'retry-after': '12' })])
    const error = await engine.run(baseReq).catch((e) => e)
    expect(error).toBeInstanceOf(InferenceError)
    expect(error.kind).toBe('rate_limited')
    expect(error.retryAfterMs).toBe(12000)
  })
  test.each([
    [401, 'Incorrect API key provided', {}, 'auth'],
    [
      404,
      'The model `gpt-nope` does not exist or you do not have access to it.',
      { code: 'model_not_found' },
      'model_not_found',
    ],
    [429, 'You exceeded your current quota', { code: 'insufficient_quota' }, 'rate_limited'],
    [503, 'upstream unavailable', {}, 'unavailable'],
    [400, "This model's maximum context length is 8192 tokens", {}, 'bad_request'],
  ])('%i → %s', async (status, message, extra, kind) => {
    const { engine } = setup([openAiError(status, message, extra)])
    expect((await engine.run(baseReq).catch((e) => e)).kind).toBe(kind)
  })

  test('openai_compatible test(): model listed / not listed / no /models endpoint', async () => {
    const listing = setup(() =>
      Response.json({ object: 'list', data: [{ id: 'qwen3-coder', object: 'model', created: 0, owned_by: 'me' }] }),
    )
    expect(await listing.engine.test('qwen3-coder')).toEqual({ ok: true })
    const r = await listing.engine.test('llama-9000')
    expect(!r.ok && r.error).toContain('does not serve a model called "llama-9000"')
    listing.server.stop()

    const noModels = setup((req) =>
      req.path.endsWith('/models') ? new Response('Not Found', { status: 404 }) : openAiCompletion({ content: 'p' }),
    )
    expect(await noModels.engine.test('anything')).toEqual({ ok: true })
    expect(body(noModels.server, 1).max_tokens).toBe(1)
  })

  test('openai test(model) uses models.retrieve; bad key message', async () => {
    const { engine, server } = setup(() => openAiError(401, 'Incorrect API key provided: sk-test***7890.'), 'openai')
    const r = await engine.test('gpt-5.5')
    expect(server.requests[0]?.path).toBe('/v1/models/gpt-5.5')
    expect(!r.ok && r.error).toContain('rejected the credentials')
  })

  test('listModels filters non-chat models for openai and reads OpenRouter extras', async () => {
    const a = setup(
      [
        Response.json({
          object: 'list',
          data: ['gpt-5.5', 'text-embedding-3-large', 'whisper-1', 'gpt-5.5-mini'].map((id) => ({
            id,
            object: 'model',
            created: 0,
            owned_by: 'openai',
          })),
        }),
      ],
      'openai',
    )
    expect((await a.engine.listModels()).map((m) => m.id)).toEqual(['gpt-5.5', 'gpt-5.5-mini'])
    a.server.stop()
    const b = setup(
      [
        Response.json({
          data: [{ id: 'x/y', name: 'X: Y', context_length: 200000, created: 0, object: 'model', owned_by: '' }],
        }),
      ],
      'openrouter',
    )
    expect(await b.engine.listModels()).toEqual([{ id: 'x/y', name: 'X: Y', contextWindow: 200000 }])
  })

  test('listModels passes on the prices a provider reports (OpenRouter), and only those', async () => {
    const { engine } = setup(
      [
        Response.json({
          data: [
            // OpenRouter quotes USD per token as decimal strings.
            { id: 'a/priced', name: 'A: Priced', pricing: { prompt: '0.000003', completion: '0.000015' } },
            { id: 'b/free', name: 'B: Free', pricing: { prompt: '0', completion: '0' } },
            { id: 'c/half', name: 'C: Half', pricing: { prompt: '0.000001' } },
            { id: 'd/junk', name: 'D: Junk', pricing: { prompt: 'n/a', completion: '-1' } },
            { id: 'e/none', name: 'E: None' },
          ].map((m) => ({ ...m, object: 'model', created: 0, owned_by: '' })),
        }),
      ],
      'openrouter',
    )
    const byId = new Map((await engine.listModels()).map((m) => [m.id, m.pricing]))
    expect(byId.get('a/priced')).toEqual({ input: 0.000003, output: 0.000015 })
    expect(byId.get('b/free')).toEqual({ input: 0, output: 0 })
    expect(byId.get('c/half')).toBeUndefined()
    expect(byId.get('d/junk')).toBeUndefined()
    expect(byId.get('e/none')).toBeUndefined()
  })
})

describe('SSRF guard on openai_compatible', () => {
  test('a guarded engine refuses a loopback base URL without the opt-in', async () => {
    const s = fakeServer(() => openAiCompletion({ content: JSON.stringify(valid) }))
    server = s
    const engine = new OpenAiEngine({ kind: 'openai_compatible', baseURL: `${s.url}/v1`, maxRetries: 0 })
    const error = await engine.run(baseReq).catch((e) => e)
    expect(error.kind).toBe('not_configured')
    expect(error.message).toContain('SQUASH_ALLOW_PRIVATE_PROVIDER_URLS')
    expect(s.requests).toHaveLength(0)
    const allowed = new OpenAiEngine({
      kind: 'openai_compatible',
      baseURL: `${s.url}/v1`,
      maxRetries: 0,
      allowPrivateUrls: true,
    })
    expect((await allowed.run(baseReq)).output).toEqual(valid)
  })
  test('redirects are refused', async () => {
    const s = fakeServer(
      () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } }),
    )
    server = s
    const engine = new OpenAiEngine({
      kind: 'openai_compatible',
      baseURL: `${s.url}/v1`,
      maxRetries: 0,
      allowPrivateUrls: true,
    })
    const error = await engine.run(baseReq).catch((e) => e)
    expect(error.kind).toBe('not_configured')
    expect(error.message).toContain('redirect')
  })
})
