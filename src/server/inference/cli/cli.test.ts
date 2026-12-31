import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { InferenceError } from '../errors'
import {
  buildClaudeArgs,
  buildClaudeEnv,
  type CLAUDE_SETTINGS,
  ClaudeCodeEngine,
  describeClaudeProgress,
  parseClaudeOutput,
} from './claude-code'
import {
  buildCodexArgs,
  buildCodexEnv,
  CodexEngine,
  describeCodexProgress,
  parseCodexEvents,
  parseCodexModels,
} from './codex'
import { baseChildEnv, classifyCliText, redact, timeoutWithProgress } from './common'
import { findExecutable, KeyedLock, runProcess } from './process'

// Recorded shapes: the two claude results below were captured from `claude -p --output-format json`
// v2.1.330 run with no credentials / a bogus token (no inference happened). The codex events follow
// codex-rs/exec/src/exec_events.rs and a captured no-auth run of codex-cli 0.171.0.
const CLAUDE_NOT_LOGGED_IN = JSON.stringify({
  duration_api_ms: 0,
  stop_reason: 'stop_sequence',
  session_id: '3c25d3fa-1b01-4084-b341-c38564b5b044',
  total_cost_usd: 0,
  usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
  terminal_reason: 'api_error',
  is_error: true,
  num_turns: 1,
  subtype: 'success',
  api_error_status: null,
  result: 'Not logged in · Please run /login',
  type: 'result',
})
const CLAUDE_BAD_TOKEN = JSON.stringify({
  stop_reason: 'stop_sequence',
  total_cost_usd: 0,
  usage: { input_tokens: 0, output_tokens: 0 },
  terminal_reason: 'api_error',
  is_error: true,
  num_turns: 1,
  subtype: 'success',
  api_error_status: 401,
  api_error_type: 'authentication_error',
  api_error_origin: 'first_party',
  result: 'Failed to authenticate. API Error: 401 OAuth access token is invalid.',
  type: 'result',
})
const claudeSuccess = (structured: unknown) =>
  JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 4,
    result: '',
    structured_output: structured,
    total_cost_usd: 0.42,
    usage: { input_tokens: 1200, cache_creation_input_tokens: 300, cache_read_input_tokens: 500, output_tokens: 250 },
  })
const CODEX_NO_AUTH = [
  '{"type":"thread.started","thread_id":"01a23d86-a5cf-7821-ae63-1459335f5dba"}',
  '{"type":"turn.started"}',
  '{"type":"error","message":"Reconnecting... 2/5 (unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: wss://api.openai.com/v1/responses)"}',
  '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Falling back from WebSockets to HTTPS transport. unexpected status 401 Unauthorized"}}',
  '{"type":"error","message":"unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses"}',
].join('\n')
const codexSuccess = (text: string) =>
  [
    '{"type":"thread.started","thread_id":"t1"}',
    '{"type":"turn.started"}',
    '{"type":"item.completed","item":{"id":"item_0","type":"reasoning","text":"thinking"}}',
    JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text } }),
    '{"type":"turn.completed","usage":{"input_tokens":24763,"cached_input_tokens":24448,"output_tokens":122,"reasoning_output_tokens":64}}',
  ].join('\n')

const schema = z.object({ summary: z.string(), score: z.number() })
const valid = { summary: 'fine', score: 2 }

let dir: string
let bin: string
let workspace: string

function script(name: string, body: string): string {
  const file = path.join(bin, name)
  writeFileSync(file, `#!/bin/sh\n${body}\n`)
  chmodSync(file, 0o755)
  return file
}

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'squash-cli-test-'))
  bin = path.join(dir, 'bin')
  workspace = path.join(dir, 'ws')
  mkdirSync(bin)
  mkdirSync(workspace)
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const parentEnv = (extra: Record<string, string> = {}) => ({
  PATH: `${bin}:/usr/bin:/bin:.:relative/bin`,
  SQUASH_SECRET: 'super-secret-squash-key-0123456789abcdef',
  GITHUB_APP_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----',
  ANTHROPIC_API_KEY: 'sk-ant-should-not-leak',
  OPENAI_API_KEY: 'sk-should-not-leak',
  NODE_OPTIONS: '--require /tmp/evil.js',
  LANG: 'en_US.UTF-8',
  HOME: '/home/squash',
  ...extra,
})

describe('child environment', () => {
  test('baseChildEnv drops every secret, NODE_OPTIONS and relative PATH entries', () => {
    const env = baseChildEnv('/tmp/h', parentEnv())
    const all = JSON.stringify(env)
    expect(all).not.toContain('super-secret')
    expect(all).not.toContain('PRIVATE KEY')
    expect(all).not.toContain('should-not-leak')
    expect(env.NODE_OPTIONS).toBeUndefined()
    expect(env.PATH).toBe(`${bin}:/usr/bin:/bin`)
    expect(env.HOME).toBe('/tmp/h')
    expect(env.LANG).toBe('en_US.UTF-8')
  })
  test('claude env: only the OAuth token and isolation knobs are added', () => {
    const env = buildClaudeEnv({ home: '/tmp/h', oauthToken: 'sk-ant-oat01-abc', parentEnv: parentEnv() })
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('sk-ant-oat01-abc')
    expect(env.CLAUDE_CONFIG_DIR).toBe('/tmp/h/.claude')
    expect(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBe('1')
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(env.SQUASH_SECRET).toBeUndefined()
  })
  test('codex env: CODEX_HOME inside the temp home, no API keys', () => {
    const env = buildCodexEnv({ home: '/tmp/h', parentEnv: parentEnv() })
    expect(env.CODEX_HOME).toBe('/tmp/h/.codex')
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(Object.keys(env).some((k) => k.startsWith('SQUASH_'))).toBe(false)
  })
})

describe('argv', () => {
  test('claude: headless, restricted, no built-in tools, only squash MCP tools, schema', () => {
    const mcpConfig = '{"mcpServers":{}}'
    const args = buildClaudeArgs({
      model: 'sonnet',
      systemPromptFile: '/tmp/h/sys.md',
      jsonSchema: { type: 'object' },
      mcpConfig,
      maxTurns: 40,
    })
    const flag = (name: string) => args[args.indexOf(name) + 1]
    expect(args[0]).toBe('-p')
    expect(flag('--output-format')).toBe('stream-json')
    expect(args).toContain('--verbose')
    expect(flag('--json-schema')).toBe('{"type":"object"}')
    expect(flag('--model')).toBe('sonnet')
    expect(flag('--system-prompt-file')).toBe('/tmp/h/sys.md')
    expect(flag('--max-turns')).toBe('40')
    expect(flag('--tools')).toBe('')
    expect(flag('--mcp-config')).toBe(mcpConfig)
    expect(flag('--allowedTools')).toBe('mcp__squash__read_file,mcp__squash__list_dir,mcp__squash__grep')
    expect(flag('--permission-mode')).toBe('dontAsk')
    expect(flag('--permission-prompts')).toBe('none')
    for (const f of ['--restricted', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence'])
      expect(args).toContain(f)
    expect(args).not.toContain('--dangerously-skip-permissions')
    expect(args).not.toContain('--bare')
    const settings = JSON.parse(flag('--settings') as string) as typeof CLAUDE_SETTINGS
    expect(settings.disableAllHooks).toBe(true)
    for (const denied of ['Bash', 'Read', 'Grep', 'Glob', 'Edit', 'Write', 'WebFetch', 'WebSearch', 'Agent'])
      expect(settings.permissions.deny).toContain(denied)
    // Our MCP tools must never be caught by a deny rule (deny beats allow).
    expect(settings.permissions.deny.some((d) => d.startsWith('mcp__'))).toBe(false)

    const bare = buildClaudeArgs({ model: 'x', systemPromptFile: 'f', jsonSchema: {}, mcpConfig: null, maxTurns: 2 })
    expect(bare[bare.indexOf('--tools') + 1]).toBe('')
    expect(bare).not.toContain('--mcp-config')
    expect(bare).not.toContain('--allowedTools')
    expect(bare).toContain('--strict-mcp-config')
  })
  test('codex: exec, read-only sandbox, no shell, file credential store, stdin prompt', () => {
    const args = buildCodexArgs({
      model: 'gpt-5.5',
      cwd: '/ws',
      schemaFile: '/h/s.json',
      lastMessageFile: '/h/o.txt',
      mcpConfig: ['mcp_servers.squash.command="/usr/bin/env"'],
    })
    const flag = (name: string) => args[args.indexOf(name) + 1]
    expect(args[0]).toBe('exec')
    expect(flag('--sandbox')).toBe('read-only')
    expect(flag('-C')).toBe('/ws')
    expect(flag('-m')).toBe('gpt-5.5')
    expect(flag('--output-schema')).toBe('/h/s.json')
    expect(flag('-o')).toBe('/h/o.txt')
    for (const f of ['--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules'])
      expect(args).toContain(f)
    const configs = args.flatMap((a, i) => (args[i - 1] === '-c' ? [a] : []))
    expect(configs).toContain('approval_policy="never"')
    expect(configs).toContain('web_search="disabled"')
    expect(configs).toContain('cli_auth_credentials_store="file"')
    expect(configs).toContain('project_doc_max_bytes=0')
    expect(configs).toContain('mcp_servers.squash.command="/usr/bin/env"')
    expect(buildCodexArgs({ model: 'm', cwd: '/ws', schemaFile: 's', lastMessageFile: 'o' }).join(' ')).not.toContain(
      'mcp_servers',
    )
    const disabled = args.flatMap((a, i) => (args[i - 1] === '--disable' ? [a] : []))
    expect(disabled).toContain('shell_tool')
    expect(disabled).toContain('hooks')
    expect(args).not.toContain('--trust')
    expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox')
    expect(args.at(-1)).toBe('-')
  })

  test('a call wanted in seconds asks each CLI for low effort; anything else keeps the model default', () => {
    const claude = { model: 'x', systemPromptFile: 'f', jsonSchema: {}, mcpConfig: null, maxTurns: 3 }
    const quick = buildClaudeArgs({ ...claude, effort: 'low' })
    expect(quick[quick.indexOf('--effort') + 1]).toBe('low')
    expect(buildClaudeArgs(claude)).not.toContain('--effort')

    const codex = { model: 'm', cwd: '/ws', schemaFile: 's', lastMessageFile: 'o' }
    const args = buildCodexArgs({ ...codex, effort: 'low' })
    expect(args.flatMap((a, i) => (args[i - 1] === '-c' ? [a] : []))).toContain('model_reasoning_effort="low"')
    expect(args.at(-1)).toBe('-')
    expect(buildCodexArgs(codex).join(' ')).not.toContain('model_reasoning_effort')
  })
})

describe('how far a stopped run had got', () => {
  const lines = (...events: unknown[]) => events.map((e) => JSON.stringify(e)).join('\n')

  test("codex: says whether the model had answered, and repeats the CLI's own notices, never content", () => {
    expect(describeCodexProgress('')).toBe('codex had not started the turn')
    expect(describeCodexProgress(lines({ type: 'thread.started' }))).toBe('codex had not started the turn')
    expect(describeCodexProgress(lines({ type: 'thread.started' }, { type: 'turn.started' }))).toBe(
      'codex was waiting for the model: nothing had come back',
    )
    const reconnecting = describeCodexProgress(
      lines(
        { type: 'turn.started' },
        { type: 'error', message: 'Reconnecting... 1/5 (stream disconnected before completion)' },
        { type: 'error', message: 'Reconnecting... 2/5 (stream disconnected before completion)' },
      ),
    )
    expect(reconnecting).toBe(
      'codex was waiting for the model: nothing had come back; 2 CLI notices, last: Reconnecting... 2/5 (stream disconnected before completion)',
    )
    const working = describeCodexProgress(
      lines(
        { type: 'turn.started' },
        { type: 'item.completed', item: { type: 'reasoning', text: 'the token is hunter2' } },
        { type: 'item.completed', item: { type: 'mcp_tool_call', server: 'squash', tool: 'read_file' } },
        { type: 'item.completed', item: { type: 'reasoning', text: 'more' } },
      ),
    )
    expect(working).toBe('codex was still working: 2 reasoning, 1 mcp_tool_call, no answer yet')
    const answered = describeCodexProgress(
      lines(
        { type: 'turn.started' },
        { type: 'item.completed', item: { type: 'agent_message', text: 'secret answer' } },
      ),
    )
    expect(answered).toBe('codex had an answer but had not finished (1 agent_message)')
    expect(working + answered).not.toMatch(/hunter2|secret answer/)
  })

  test('codex: what the CLI said while starting up is not blamed for a model that does not answer', () => {
    const codeMode = { type: 'item.completed', item: { type: 'error', message: 'Code Mode is unavailable' } }
    // Before the turn there is nothing else to go on, so it is repeated…
    expect(describeCodexProgress(lines({ type: 'thread.started' }, codeMode))).toBe(
      'codex had not started the turn; 1 CLI notice, last: Code Mode is unavailable',
    )
    // …once the turn runs, only what was said during it is.
    expect(describeCodexProgress(lines({ type: 'thread.started' }, codeMode, { type: 'turn.started' }))).toBe(
      'codex was waiting for the model: nothing had come back',
    )
    expect(
      describeCodexProgress(
        lines(
          { type: 'thread.started' },
          codeMode,
          { type: 'turn.started' },
          { type: 'error', message: 'Reconnecting... 1/5' },
        ),
      ),
    ).toBe('codex was waiting for the model: nothing had come back; 1 CLI notice, last: Reconnecting... 1/5')
  })

  test('claude: counts messages and API retries, never content', () => {
    expect(describeClaudeProgress('')).toBe('claude had not started')
    const init = { type: 'system', subtype: 'init', tools: [] }
    expect(describeClaudeProgress(lines(init))).toBe('claude was waiting for the model: nothing had come back')
    const out = describeClaudeProgress(
      lines(
        init,
        { type: 'system', subtype: 'api_retry', attempt: 1 },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'the token is hunter2' }] } },
      ),
    )
    expect(out).toBe('claude was still working: 1 model message, no result yet; 1 API retry')
  })

  test('only a timeout is given the detail', () => {
    const timeout = new InferenceError('timeout', 'timed out after 25 s')
    expect(timeoutWithProgress(timeout, 'codex had not started the turn').message).toBe(
      'timed out after 25 s (codex had not started the turn)',
    )
    expect(timeoutWithProgress(timeout, '')).toBe(timeout)
    const aborted = new InferenceError('aborted', 'aborted by caller')
    expect(timeoutWithProgress(aborted, 'codex had not started the turn')).toBe(aborted)
  })
})

describe('output parsing', () => {
  test('claude success with structured_output and usage', () => {
    const parsed = parseClaudeOutput(claudeSuccess(valid))
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.structured).toEqual(valid)
      expect(parsed.usage).toEqual({ inputTokens: 2000, outputTokens: 250 })
      expect(parsed.turns).toBe(4)
    }
  })
  test('claude recorded failures classify', () => {
    const a = parseClaudeOutput(CLAUDE_NOT_LOGGED_IN)
    expect(!a.ok && a.error.kind).toBe('auth')
    const b = parseClaudeOutput(CLAUDE_BAD_TOKEN)
    expect(!b.ok && b.error.kind).toBe('auth')
    const c = parseClaudeOutput(
      JSON.stringify({
        type: 'result',
        is_error: true,
        api_error_status: 429,
        api_error_type: 'rate_limit_error',
        result: 'limit',
      }),
    )
    expect(!c.ok && c.error.kind).toBe('rate_limited')
    const d = parseClaudeOutput(
      JSON.stringify({ type: 'result', is_error: true, result: 'Claude AI usage limit reached|1767000000' }),
    )
    expect(!d.ok && d.error.kind).toBe('rate_limited')
    const e = parseClaudeOutput(
      JSON.stringify({
        type: 'result',
        is_error: true,
        api_error_status: 404,
        api_error_type: 'not_found_error',
        result: 'model: nope',
      }),
    )
    expect(!e.ok && e.error.kind).toBe('model_not_found')
    const f = parseClaudeOutput(
      JSON.stringify({ type: 'result', subtype: 'error_max_structured_output_retries', is_error: true }),
    )
    expect(!f.ok && f.error.kind).toBe('invalid_output')
    const g = parseClaudeOutput(
      JSON.stringify({ type: 'result', is_error: false, stop_reason: 'refusal', result: 'I cannot help' }),
    )
    expect(!g.ok && g.error.kind).toBe('refused')
    const h = parseClaudeOutput(
      JSON.stringify({
        type: 'result',
        is_error: true,
        api_error_status: 529,
        api_error_type: 'overloaded_error',
        result: 'Overloaded',
      }),
    )
    expect(!h.ok && h.error.kind).toBe('unavailable')
  })
  test('claude: no structured_output falls back to JSON in result text; garbage → invalid_output', () => {
    const a = parseClaudeOutput(JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(valid) }))
    expect(a.ok && a.structured).toEqual(valid)
    const b = parseClaudeOutput(JSON.stringify({ type: 'result', is_error: false, result: 'prose' }))
    expect(!b.ok && b.error.kind).toBe('invalid_output')
    const c = parseClaudeOutput('', 'claude: command crashed')
    expect(c.ok).toBe(false)
  })
  test('codex success events', () => {
    const parsed = parseCodexEvents(codexSuccess(JSON.stringify(valid)))
    expect(parsed.completed).toBe(true)
    expect(parsed.lastAgentMessage).toBe(JSON.stringify(valid))
    expect(parsed.usage).toEqual({ inputTokens: 24763, outputTokens: 122 })
    expect(parsed.turns).toBe(1)
  })
  test('codex recorded no-auth run → last error, classified as auth', () => {
    const parsed = parseCodexEvents(CODEX_NO_AUTH)
    expect(parsed.completed).toBe(false)
    expect(parsed.error).toContain('401 Unauthorized')
    expect(classifyCliText(parsed.error ?? '').kind).toBe('auth')
  })
  test('codex turn.failed wins and is classified', () => {
    const parsed = parseCodexEvents(
      '{"type":"turn.failed","error":{"message":"You\'ve hit your usage limit. Upgrade to Pro"}}\n',
    )
    expect(classifyCliText(parsed.error ?? '').kind).toBe('rate_limited')
  })
  test('codex debug models catalog', () => {
    const out = JSON.stringify({
      models: [
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', context_window: 500000 },
        { slug: 'codex-auto-review', display_name: 'Codex Auto Review', visibility: 'hide' },
      ],
    })
    expect(parseCodexModels(out)).toEqual([{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', contextWindow: 500000 }])
    expect(parseCodexModels('nope')).toBeNull()
  })
  test('classifyCliText and redact', () => {
    expect(classifyCliText('error: model "gpt-9" is not supported').kind).toBe('model_not_found')
    expect(classifyCliText('stream disconnected before completion').kind).toBe('unavailable')
    expect(
      redact('token sk-ant-oat01-SECRETSECRET used; jwt eyJhbGciOiJIUzI1NiJ9xxxxxxxx.eyJzdWIiOiIxIn0.abc', [
        'sk-ant-oat01-SECRETSECRET',
      ]),
    ).not.toMatch(/SECRET|eyJ/)
  })
})

describe('process runner', () => {
  test('missing binary is reported', () => {
    expect(findExecutable('definitely-not-a-real-binary-xyz', '/usr/bin:/bin')).toBeNull()
    expect(findExecutable('sh', '/usr/bin:/bin')).not.toBeNull()
  })
  test('abort kills the whole process tree', async () => {
    const pidFile = path.join(dir, 'grandchild.pid')
    const sh = script('spawner', `sleep 60 &\necho $! > "${pidFile}"\nsleep 60`)
    const controller = new AbortController()
    const run = runProcess({
      command: sh,
      args: [],
      env: { PATH: '/usr/bin:/bin' },
      cwd: dir,
      signal: controller.signal,
      killGraceMs: 200,
    })
    for (let i = 0; i < 50 && !existsSync(pidFile); i++) await Bun.sleep(20)
    const grandchild = Number(readFileSync(pidFile, 'utf8').trim())
    controller.abort()
    const result = await run
    expect(result.killedBy).toBe('abort')
    await Bun.sleep(100)
    let alive = true
    try {
      process.kill(grandchild, 0)
    } catch {
      alive = false
    }
    expect(alive).toBe(false)
  })
  test('KeyedLock serialises per key and not across keys', async () => {
    const lock = new KeyedLock()
    const order: string[] = []
    const job = (key: string, name: string, ms: number) =>
      lock.run(key, async () => {
        order.push(`start ${name}`)
        await Bun.sleep(ms)
        order.push(`end ${name}`)
      })
    await Promise.all([job('a', 'a1', 40), job('a', 'a2', 1), job('b', 'b1', 1)])
    expect(order.indexOf('end a1')).toBeLessThan(order.indexOf('start a2'))
    expect(order.indexOf('start b1')).toBeLessThan(order.indexOf('end a1'))
  })
  test('KeyedLock: background runs let every other waiting run go first; otherwise oldest first', async () => {
    const lock = new KeyedLock()
    const order: string[] = []
    const job = (name: string, background?: boolean) =>
      lock.run(
        'k',
        async () => {
          order.push(name)
          await Bun.sleep(5)
        },
        { background },
      )
    await Promise.all([job('running'), job('part 1', true), job('part 2', true), job('first look'), job('single pass')])
    expect(order).toEqual(['running', 'first look', 'single pass', 'part 1', 'part 2'])
  })
  test('KeyedLock: a run whose signal aborts while it waits leaves the queue', async () => {
    const lock = new KeyedLock()
    const order: string[] = []
    let release!: () => void
    const held = lock.run('k', () => new Promise<void>((r) => (release = r)))
    const stop = new AbortController()
    const queued = lock.run('k', async () => order.push('queued'), { signal: stop.signal })
    const next = lock.run('k', async () => order.push('next'))
    stop.abort(new Error('gave up'))
    expect(await queued.catch((e: Error) => e.message)).toBe('gave up')
    release()
    await Promise.all([held, next])
    expect(order).toEqual(['next'])
    // aborted before it even queued
    expect(await lock.run('k', async () => 1, { signal: stop.signal }).catch((e: Error) => e.message)).toBe('gave up')
  })
})

describe('ClaudeCodeEngine with a fake `claude`', () => {
  test('missing CLI: test() says exactly that and how to fix it', async () => {
    const engine = new ClaudeCodeEngine({
      oauthToken: 'sk-ant-oat01-xxxxxxxx',
      binary: 'claude-missing',
      parentEnv: { PATH: '/usr/bin:/bin' },
    })
    const r = await engine.test()
    expect(!r.ok && r.error).toContain('is not installed on the squash server')
    expect(!r.ok && r.error).toContain('SQUASH_CLAUDE_BIN')
  })

  test('run: argv, cwd, stdin, scrubbed env, validated output', async () => {
    const record = path.join(dir, 'claude-record')
    const fake = script(
      'claude',
      [
        `pwd > "${record}.cwd"`,
        `env > "${record}.env"`,
        `printf '%s\\n' "$@" > "${record}.args"`,
        `prev=""; for a in "$@"; do if [ "$prev" = "--system-prompt-file" ]; then cp "$a" "${record}.system"; fi; prev="$a"; done`,
        `cat > "${record}.stdin"`,
        `cat "$(dirname "$0")/claude.out"`,
      ].join('\n'),
    )
    writeFileSync(path.join(bin, 'claude.out'), claudeSuccess(valid))
    const engine = new ClaudeCodeEngine({
      oauthToken: 'sk-ant-oat01-tokentokentoken',
      binary: fake,
      parentEnv: parentEnv(),
    })
    const result = await engine.run({
      model: 'opus',
      system: 'Be precise.',
      prompt: 'Review the diff',
      schema,
      workspaceDir: workspace,
    })
    expect(result.output).toEqual(valid)
    expect(result.usage).toEqual({ inputTokens: 2000, outputTokens: 250 })
    expect(result.steps).toBe(4)
    expect(path.basename(readFileSync(`${record}.cwd`, 'utf8').trim())).toBe('ws')
    expect(readFileSync(`${record}.stdin`, 'utf8')).toBe('Review the diff')
    const env = readFileSync(`${record}.env`, 'utf8')
    expect(env).toContain('CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-tokentokentoken')
    expect(env).not.toContain('super-secret')
    expect(env).not.toContain('should-not-leak')
    expect(env).not.toContain('NODE_OPTIONS')
    const args = readFileSync(`${record}.args`, 'utf8').split('\n')
    expect(args).toContain('--restricted')
    const mcp = JSON.parse(args[args.indexOf('--mcp-config') + 1] as string)
    const server = mcp.mcpServers.squash
    expect(server.command).toBe('/usr/bin/env')
    expect(server.args[0]).toBe('-i')
    expect(server.args).toContain(workspace)
    expect(server.args.some((a: string) => a.endsWith('/workspace-mcp.ts'))).toBe(true)
    expect(JSON.stringify(server)).not.toContain('tokentokentoken')
    const system = readFileSync(`${record}.system`, 'utf8')
    expect(system).toStartWith('Be precise.\n')
    expect(system).toContain('ONLY through the read-only tools of the `squash` MCP server')
  })

  test('run: schema-invalid structured output → invalid_output; auth failure → auth with token redacted', async () => {
    writeFileSync(path.join(bin, 'claude.out'), claudeSuccess({ summary: 3 }))
    const fake = path.join(bin, 'claude')
    const engine = new ClaudeCodeEngine({
      oauthToken: 'sk-ant-oat01-tokentokentoken',
      binary: fake,
      parentEnv: parentEnv(),
    })
    const req = { model: 'opus', system: 's', prompt: 'p', schema }
    expect((await engine.run(req).catch((e) => e)).kind).toBe('invalid_output')
    writeFileSync(
      path.join(bin, 'claude.out'),
      CLAUDE_BAD_TOKEN.replace('OAuth access token is invalid', 'token sk-ant-oat01-tokentokentoken is invalid'),
    )
    const error = await engine.run(req).catch((e) => e)
    expect(error.kind).toBe('auth')
    expect(error.message).not.toContain('tokentokentoken')
  })

  test('timeout kills the CLI', async () => {
    const fake = script('claude-slow', 'sleep 30')
    const engine = new ClaudeCodeEngine({
      oauthToken: 'sk-ant-oat01-tokentokentoken',
      binary: fake,
      parentEnv: parentEnv(),
    })
    const started = Date.now()
    const error = await engine.run({ model: 'opus', system: 's', prompt: 'p', schema, timeoutMs: 200 }).catch((e) => e)
    expect(error.kind).toBe('timeout')
    expect(error.message).toContain('(claude had not started)')
    expect(Date.now() - started).toBeLessThan(5000)
  })

  test('a quick call passes --effort low, and a timeout says how far the CLI had got', async () => {
    const record = path.join(dir, 'claude-quick-record')
    const fake = script(
      'claude-quick',
      [
        `printf '%s\\n' "$@" > "${record}.args"`,
        'cat > /dev/null',
        `echo '{"type":"system","subtype":"init","tools":[]}'`,
        'sleep 30',
      ].join('\n'),
    )
    const engine = new ClaudeCodeEngine({
      oauthToken: 'sk-ant-oat01-tokentokentoken',
      binary: fake,
      parentEnv: parentEnv(),
    })
    const error = await engine
      .run({ model: 'haiku', system: 's', prompt: 'p', schema, timeoutMs: 400, effort: 'low' })
      .catch((e) => e)
    expect(error.kind).toBe('timeout')
    expect(error.message).toContain('(claude was waiting for the model: nothing had come back)')
    const args = readFileSync(`${record}.args`, 'utf8').split('\n')
    expect(args[args.indexOf('--effort') + 1]).toBe('low')
  })
})

describe('CodexEngine with a fake `codex`', () => {
  const AUTH_V1 = JSON.stringify({
    OPENAI_API_KEY: null,
    tokens: { id_token: 'id1', access_token: 'acc1', refresh_token: 'ref1', account_id: 'acct-1234' },
    last_refresh: '2026-11-01T00:00:00Z',
  })
  const AUTH_V2 = JSON.stringify({
    OPENAI_API_KEY: null,
    tokens: { id_token: 'id2', access_token: 'acc2', refresh_token: 'ref2', account_id: 'acct-1234' },
    last_refresh: '2026-12-04T00:00:00Z',
  })

  function fakeCodex(
    name: string,
    opts: { events: string; rewriteAuth?: string; lastMessage?: string; sleep?: number },
  ) {
    const record = path.join(dir, `${name}-record`)
    writeFileSync(path.join(bin, `${name}.events`), opts.events)
    if (opts.rewriteAuth) writeFileSync(path.join(bin, `${name}.auth`), opts.rewriteAuth)
    if (opts.lastMessage !== undefined) writeFileSync(path.join(bin, `${name}.last`), opts.lastMessage)
    const body = [
      `cp "$CODEX_HOME/auth.json" "${record}.auth-in"`,
      `env > "${record}.env"`,
      `printf '%s\\n' "$@" > "${record}.args"`,
      `cat > "${record}.stdin"`,
      `out=""; prev=""; for a in "$@"; do if [ "$prev" = "-o" ]; then out="$a"; fi; if [ "$prev" = "--output-schema" ]; then cp "$a" "${record}.schema"; fi; prev="$a"; done`,
      opts.sleep ? `sleep ${opts.sleep}` : '',
      opts.rewriteAuth ? `cat "$(dirname "$0")/${name}.auth" > "$CODEX_HOME/auth.json"` : '',
      opts.lastMessage !== undefined ? `cat "$(dirname "$0")/${name}.last" > "$out"` : '',
      `cat "$(dirname "$0")/${name}.events"`,
    ].join('\n')
    return { file: script(name, body), record }
  }

  test('run: auth.json staged, refreshed file captured and saved, output validated, usage parsed', async () => {
    const { file, record } = fakeCodex('codex-ok', {
      events: codexSuccess('ignored'),
      rewriteAuth: AUTH_V2,
      lastMessage: JSON.stringify(valid),
    })
    let stored = AUTH_V1
    const saved: string[] = []
    const engine = new CodexEngine({
      binary: file,
      lockKey: 'prov_1',
      parentEnv: parentEnv(),
      loadAuthJson: () => stored,
      saveAuthJson: (json) => {
        saved.push(json)
        stored = json
      },
    })
    const result = await engine.run({
      model: 'gpt-5.5',
      system: 'Be precise.',
      prompt: 'Review',
      schema: schema.extend({ note: z.string().optional() }),
      workspaceDir: workspace,
    })
    expect(result.output).toEqual(valid)
    expect(result.usage).toEqual({ inputTokens: 24763, outputTokens: 122 })
    expect(readFileSync(`${record}.auth-in`, 'utf8')).toBe(AUTH_V1)
    expect(saved).toEqual([AUTH_V2])
    const stdin = readFileSync(`${record}.stdin`, 'utf8')
    expect(stdin).toStartWith('<instructions>\nBe precise.\n')
    expect(stdin).toContain('ONLY through the read-only tools of the `squash` MCP server')
    // squash's workspace MCP server is registered, pointing at this checkout, with every tool pre-approved.
    const codexArgs = readFileSync(`${record}.args`, 'utf8')
    expect(codexArgs).toContain('mcp_servers.squash.command="/usr/bin/env"')
    expect(codexArgs).toContain(`"${workspace}","--max-tool-calls","160"`)
    expect(codexArgs).toContain('mcp_servers.squash.tools.read_file.approval_mode="approve"')
    expect(codexArgs).toContain('mcp_servers.squash.required=true')
    const env = readFileSync(`${record}.env`, 'utf8')
    expect(env).not.toContain('should-not-leak')
    expect(env).not.toContain('super-secret')
    // Output schema is strict-mode: every property required, optional ones nullable.
    const sent = JSON.parse(readFileSync(`${record}.schema`, 'utf8'))
    expect(sent.required).toEqual(['summary', 'score', 'note'])
    expect(sent.additionalProperties).toBe(false)

    // The next run starts from the refreshed login.
    fakeCodex('codex-ok', { events: codexSuccess(JSON.stringify(valid)) })
    await engine.run({ model: 'gpt-5.5', system: 's', prompt: 'p', schema })
    expect(readFileSync(`${record}.auth-in`, 'utf8')).toBe(AUTH_V2)
  })

  test('refreshed credentials are saved even when the run fails; garbage auth is never saved', async () => {
    const { file } = fakeCodex('codex-fail', { events: CODEX_NO_AUTH, rewriteAuth: AUTH_V2 })
    const saved: string[] = []
    const engine = new CodexEngine({
      binary: file,
      lockKey: 'prov_2',
      parentEnv: parentEnv(),
      loadAuthJson: () => AUTH_V1,
      saveAuthJson: (j) => void saved.push(j),
    })
    const error = await engine.run({ model: 'gpt-5.5', system: 's', prompt: 'p', schema }).catch((e) => e)
    expect(error.kind).toBe('auth')
    expect(saved).toEqual([AUTH_V2])

    const { file: file2 } = fakeCodex('codex-garbage', {
      events: codexSuccess(JSON.stringify(valid)),
      rewriteAuth: '{"half": ',
    })
    const saved2: string[] = []
    const engine2 = new CodexEngine({
      binary: file2,
      lockKey: 'prov_3',
      parentEnv: parentEnv(),
      loadAuthJson: () => AUTH_V1,
      saveAuthJson: (j) => void saved2.push(j),
    })
    await engine2.run({ model: 'gpt-5.5', system: 's', prompt: 'p', schema })
    expect(saved2).toEqual([])
  })

  test('runs for the same provider are serialised so refreshes never race', async () => {
    const { file } = fakeCodex('codex-slow', { events: codexSuccess(JSON.stringify(valid)), sleep: 0.3 })
    let active = 0
    let maxActive = 0
    const engine = new CodexEngine({
      binary: file,
      lockKey: 'prov_same',
      parentEnv: parentEnv(),
      loadAuthJson: () => {
        active++
        maxActive = Math.max(maxActive, active)
        setTimeout(() => active--, 250)
        return AUTH_V1
      },
    })
    await Promise.all([1, 2].map(() => engine.run({ model: 'm', system: 's', prompt: 'p', schema })))
    expect(maxActive).toBe(1)
  })

  test("a run's timeout counts from its turn, not while it queues behind another run", async () => {
    const { file } = fakeCodex('codex-turn', {
      events: codexSuccess(JSON.stringify(valid)),
      lastMessage: JSON.stringify(valid),
      sleep: 0.6,
    })
    const engine = new CodexEngine({
      binary: file,
      lockKey: 'prov_turn',
      parentEnv: parentEnv(),
      loadAuthJson: () => AUTH_V1,
    })
    const first = engine.run({ model: 'm', system: 's', prompt: 'p', schema })
    // 0.6 s behind the first run, and a 3 s timeout of its own: it succeeds and says it queued
    const second = await engine.run({ model: 'm', system: 's', prompt: 'p', schema, timeoutMs: 3000 })
    expect(second.output).toEqual(valid)
    expect(second.queuedMs).toBeGreaterThanOrEqual(400)
    expect((await first).queuedMs).toBeLessThan(400)

    // the caller's signal still takes a queued run out of the queue
    const blocker = engine.run({ model: 'm', system: 's', prompt: 'p', schema })
    const stop = new AbortController()
    const queued = engine.run({ model: 'm', system: 's', prompt: 'p', schema, signal: stop.signal })
    await Bun.sleep(50)
    stop.abort()
    const started = Date.now()
    expect((await queued.catch((e) => e)).kind).toBe('aborted')
    expect(Date.now() - started).toBeLessThan(300)
    await blocker
  })

  test('background runs (parts of a review in parts) queue behind every other call', async () => {
    const order = path.join(dir, 'codex-order')
    writeFileSync(order, '')
    writeFileSync(path.join(bin, 'codex-order.events'), codexSuccess(JSON.stringify(valid)))
    const fake = script(
      'codex-order',
      [
        // the prompt's last line names the call
        `printf '%s\\n' "$(tail -n 1)" >> "${order}"`,
        'sleep 0.2',
        `cat "$(dirname "$0")/codex-order.events"`,
      ].join('\n'),
    )
    const engine = new CodexEngine({
      binary: fake,
      lockKey: 'prov_order',
      parentEnv: parentEnv(),
      loadAuthJson: () => AUTH_V1,
    })
    const call = (name: string, background?: boolean) =>
      engine.run({ model: 'm', system: 's', prompt: name, schema, background })
    const running = call('part-1', true)
    await Bun.sleep(50)
    await Promise.all([running, call('part-2', true), call('first-look'), call('part-3', true), call('single-pass')])
    expect(readFileSync(order, 'utf8').trim().split('\n')).toEqual([
      'part-1',
      'first-look',
      'single-pass',
      'part-2',
      'part-3',
    ])
  })

  test('a quick call sets low reasoning effort, and a timeout says how far the CLI had got', async () => {
    const record = path.join(dir, 'codex-quick-record')
    const fake = script(
      'codex-quick',
      [
        `printf '%s\\n' "$@" > "${record}.args"`,
        'cat > /dev/null',
        `echo '{"type":"thread.started","thread_id":"t1"}'`,
        `echo '{"type":"turn.started"}'`,
        `echo '{"type":"error","message":"Reconnecting... 1/5 (stream disconnected before completion)"}'`,
        'sleep 30',
      ].join('\n'),
    )
    const engine = new CodexEngine({
      binary: fake,
      lockKey: 'quick',
      parentEnv: parentEnv(),
      loadAuthJson: () => AUTH_V1,
    })
    const started = Date.now()
    const error = await engine
      .run({ model: 'gpt-6.2-sol', system: 's', prompt: 'p', schema, timeoutMs: 400, effort: 'low' })
      .catch((e) => e)
    expect(error.kind).toBe('timeout')
    expect(error.message).toContain('codex was waiting for the model: nothing had come back')
    expect(error.message).toContain('1 CLI notice, last: Reconnecting... 1/5')
    expect(Date.now() - started).toBeLessThan(5000)
    const args = readFileSync(`${record}.args`, 'utf8').split('\n')
    expect(args.flatMap((a, i) => (args[i - 1] === '-c' ? [a] : []))).toContain('model_reasoning_effort="low"')

    // without the hint, the model's own default applies
    const plain = fakeCodex('codex-plain', { events: codexSuccess('x'), lastMessage: JSON.stringify(valid) })
    const other = new CodexEngine({
      binary: plain.file,
      lockKey: 'plain',
      parentEnv: parentEnv(),
      loadAuthJson: () => AUTH_V1,
    })
    await other.run({ model: 'm', system: 's', prompt: 'p', schema })
    expect(readFileSync(`${plain.record}.args`, 'utf8')).not.toContain('model_reasoning_effort')
  })

  test('missing CLI and invalid output', async () => {
    const missing = new CodexEngine({
      binary: 'codex-missing',
      lockKey: 'x',
      parentEnv: { PATH: '/usr/bin' },
      loadAuthJson: () => AUTH_V1,
    })
    const r = await missing.test()
    expect(!r.ok && r.error).toContain('`codex-missing` CLI is not installed')
    const { file } = fakeCodex('codex-prose', { events: codexSuccess('I reviewed it, all good!') })
    const engine = new CodexEngine({ binary: file, lockKey: 'y', parentEnv: parentEnv(), loadAuthJson: () => AUTH_V1 })
    expect((await engine.run({ model: 'm', system: 's', prompt: 'p', schema }).catch((e) => e)).kind).toBe(
      'invalid_output',
    )
  })
})
