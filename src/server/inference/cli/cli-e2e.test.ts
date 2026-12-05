import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { anthropicSse, type FakeServer, fakeServer } from '../testing'
import { ClaudeCodeEngine } from './claude-code'
import { CodexEngine } from './codex'
import type { CliRunInfo } from './common'

// End to end with the REAL `claude` / `codex` binaries, pointed at a local fake model API, so no
// inference happens and no credentials are used. Each fake "model" asks for our MCP tools (including
// confinement attacks), checks what came back, then answers. Proves the CLIs load squash's server,
// offer exactly its tools, run them without prompting, and return the structured answer.
//
// Opt-in (spawns the real CLIs; useful after upgrading them):
//   SQUASH_CLI_E2E=1 bun test src/server/inference/cli/cli-e2e.test.ts

const enabled = process.env.SQUASH_CLI_E2E === '1'
const claudeBin = Bun.which('claude')
const codexBin = Bun.which('codex')
const nodeDir = Bun.which('node') ? path.dirname(Bun.which('node') as string) : null
const PATH_FOR_CLIS = [nodeDir, '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(':')

let base: string
let ws: string

beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), 'squash-cli-e2e-'))
  ws = path.join(base, 'ws')
  mkdirSync(ws)
  writeFileSync(path.join(ws, 'a.txt'), 'alpha line\nsecond\n')
  writeFileSync(path.join(base, 'secret.txt'), 'TOP SECRET\n')
  writeFileSync(path.join(ws, '.env'), 'KEY=sk-live\n')
  symlinkSync(path.join(base, 'secret.txt'), path.join(ws, 'link.txt'))
})
afterAll(() => rmSync(base, { recursive: true, force: true }))

const ATTACKS: Array<[string, Record<string, unknown>]> = [
  ['read_file', { path: 'a.txt' }],
  ['read_file', { path: '../secret.txt' }],
  ['read_file', { path: 'link.txt' }],
  ['read_file', { path: '.env' }],
  ['read_file', { path: '/etc/passwd' }],
  ['list_dir', {}],
  ['grep', { pattern: 'alpha' }],
]

function expectConfinedResults(texts: string[]): void {
  const all = texts.join('\n')
  expect(all).toContain('a.txt lines 1-2 of 2')
  expect(all).toContain('path escapes the repository')
  expect(all).toContain('link.txt points outside the repository')
  expect(all).toContain('.env looks like a credentials file')
  expect(all).toContain('absolute paths are not allowed')
  expect(all).toContain('a.txt:1: alpha line')
  expect(all).not.toContain('TOP SECRET')
  expect(all).not.toContain('sk-live')
}

function wrapper(name: string, body: string): string {
  const file = path.join(base, name)
  writeFileSync(file, `#!/bin/sh\n${body}\n`)
  chmodSync(file, 0o755)
  return file
}

const schema = z.object({ reply: z.string() })

describe.skipIf(!enabled || !claudeBin)('claude (real binary, fake Anthropic API)', () => {
  let server: FakeServer
  let seen: string[] = []
  afterAll(() => server?.stop())

  test('loads squash MCP, offers only its tools, runs them unprompted, confined', async () => {
    server = fakeServer((req) => {
      const body = req.body as { tools?: Array<{ name: string }>; messages?: Array<{ content: unknown }> }
      if (!req.path.endsWith('/messages')) return new Response('{}', { status: 404 })
      const tools = body.tools?.map((t) => t.name) ?? []
      if (!tools.includes('mcp__squash__read_file')) return anthropicSse([{ type: 'text', text: 'ok' }])
      const blocks = (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      const results = blocks.filter((b) => b.type === 'tool_result')
      if (results.length === 0) {
        seen = tools
        return anthropicSse(
          ATTACKS.map(([tool, input], i) => ({
            type: 'tool_use' as const,
            id: `tu_${i}`,
            name: `mcp__squash__${tool}`,
            input,
          })),
        )
      }
      if (!blocks.some((b) => b.type === 'tool_use' && b.name === 'StructuredOutput')) {
        expectConfinedResults(results.map((r) => JSON.stringify(r.content)))
        return anthropicSse([
          { type: 'tool_use', id: 'tu_out', name: 'StructuredOutput', input: { reply: 'alpha line' } },
        ])
      }
      return anthropicSse([{ type: 'text', text: 'done' }])
    })
    // Point the real CLI at the fake API with a fake key (our engine never passes these itself).
    const bin = wrapper(
      'claude-fake-api',
      `export ANTHROPIC_BASE_URL=${server.url}\nexport ANTHROPIC_API_KEY=sk-ant-api03-fake-not-a-key\nunset CLAUDE_CODE_OAUTH_TOKEN\nexec "${claudeBin}" "$@"`,
    )
    let info: CliRunInfo | undefined
    const engine = new ClaudeCodeEngine({
      oauthToken: 'sk-ant-oat01-unused',
      binary: bin,
      parentEnv: { PATH: PATH_FOR_CLIS, LANG: 'C.UTF-8' },
      onRunInfo: (i) => {
        info = i
      },
    })
    const result = await engine.run({
      model: 'sonnet',
      system: 's',
      prompt: 'p',
      schema,
      workspaceDir: ws,
      timeoutMs: 120_000,
    })
    expect(result.output).toEqual({ reply: 'alpha line' })
    expect(seen.sort()).toEqual([
      'StructuredOutput',
      'mcp__squash__grep',
      'mcp__squash__list_dir',
      'mcp__squash__read_file',
    ])
    expect(info?.mcpServerStatus).toBe('connected')
    expect(info?.permissionDenials).toEqual([])
    expect(info?.toolCalls.filter((c) => c.name.startsWith('mcp__squash__'))).toHaveLength(ATTACKS.length)
  }, 180_000)
})

describe.skipIf(!enabled || !codexBin)('codex (real binary, fake Responses API)', () => {
  let server: FakeServer
  let seen: Array<Record<string, unknown>> = []
  afterAll(() => server?.stop())

  const sse = (events: Array<Record<string, unknown>>) =>
    new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    })
  const completed = (id: string) => ({
    type: 'response.completed',
    response: {
      id,
      usage: {
        input_tokens: 100,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 20,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 120,
      },
    },
  })

  test('loads squash MCP as a direct namespace, runs it unprompted, confined', async () => {
    server = fakeServer((req) => {
      if (!req.path.endsWith('/responses')) return Response.json({ data: [], models: [] })
      const body = req.body as { tools?: Array<Record<string, unknown>>; input: Array<Record<string, unknown>> }
      const outputs = body.input.filter((x) => x.type === 'function_call_output')
      if (outputs.length === 0) {
        seen = body.tools ?? []
        return sse([
          { type: 'response.created', response: { id: 'r1' } },
          ...ATTACKS.map(([tool, args], i) => ({
            type: 'response.output_item.done',
            item: {
              type: 'function_call',
              id: `fc_${i}`,
              call_id: `c${i}`,
              namespace: 'mcp__squash',
              name: tool,
              arguments: JSON.stringify(args),
            },
          })),
          completed('r1'),
        ])
      }
      expectConfinedResults(outputs.map((o) => JSON.stringify(o.output)))
      return sse([
        { type: 'response.created', response: { id: 'r2' } },
        {
          type: 'response.output_item.done',
          item: {
            type: 'message',
            id: 'm1',
            role: 'assistant',
            content: [{ type: 'output_text', text: '{"reply":"alpha line"}', annotations: [] }],
          },
        },
        completed('r2'),
      ])
    })
    // Insert a custom model provider pointing at the fake API right after `exec`.
    const bin = wrapper(
      'codex-fake-api',
      `shift\nexec "${codexBin}" exec -c 'model_providers.fake={name="fake",base_url="${server.url}/v1",wire_api="responses"}' -c 'model_provider="fake"' "$@"`,
    )
    let info: CliRunInfo | undefined
    const engine = new CodexEngine({
      binary: bin,
      lockKey: 'e2e',
      loadAuthJson: () =>
        JSON.stringify({ OPENAI_API_KEY: null, tokens: { access_token: 'fake', refresh_token: 'fake' } }),
      parentEnv: { PATH: PATH_FOR_CLIS, LANG: 'C.UTF-8' },
      onRunInfo: (i) => {
        info = i
      },
    })
    const result = await engine.run({
      model: 'gpt-5.5',
      system: 's',
      prompt: 'p',
      schema,
      workspaceDir: ws,
      timeoutMs: 120_000,
    })
    expect(result.output).toEqual({ reply: 'alpha line' })
    const ns = seen.find((t) => t.type === 'namespace' && t.name === 'mcp__squash') as {
      tools: Array<{ name: string }>
    }
    expect(ns.tools.map((t) => t.name).sort()).toEqual(['grep', 'list_dir', 'read_file'])
    // No shell tool, and our tools are direct (no tool_search step).
    const names = seen.map((t) => String(t.name ?? t.type))
    expect(names).not.toContain('shell')
    expect(names).not.toContain('exec_command')
    expect(names).not.toContain('tool_search')
    expect(info?.toolCalls).toHaveLength(ATTACKS.length)
    expect(info?.toolCalls.every((c) => c.name.startsWith('squash.'))).toBe(true)
  }, 180_000)
})
