import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { buildClaudeEnv, checkClaudeTools, parseClaudeOutput } from './claude-code'
import { checkCodexTools, parseCodexEvents } from './codex'
import {
  buildClaudeMcpConfig,
  buildCodexMcpConfig,
  buildMcpLaunch,
  CLAUDE_MCP_TOOL_NAMES,
  locateWorkspaceMcpScript,
  resolveMcpRuntime,
  WORKSPACE_MCP_SCRIPT,
} from './mcp'

const launchInput = {
  envBinary: '/usr/bin/env',
  bunBinary: '/opt/bun/bin/bun',
  script: '/app/src/server/inference/cli/workspace-mcp.ts',
  workspaceDir: '/data/ws/rev_1',
  serverHome: '/tmp/squash-claude-x/mcp',
  maxToolCalls: 160,
  parentEnv: { LANG: 'en_US.UTF-8', SQUASH_SECRET: 'nope', LC_ALL: 'evil value; rm -rf /' },
}

describe('MCP launch line', () => {
  test('empty environment, Bun config/.env/install off, cwd outside the checkout', () => {
    const launch = buildMcpLaunch(launchInput)
    expect(launch.command).toBe('/usr/bin/env')
    expect(launch.args).toEqual([
      '-i',
      'HOME=/tmp/squash-claude-x/mcp',
      'TMPDIR=/tmp/squash-claude-x/mcp',
      'PATH=/usr/bin:/bin',
      'LANG=en_US.UTF-8',
      '/opt/bun/bin/bun',
      '--config=/dev/null',
      '--cwd=/app/src/server/inference/cli',
      '--no-env-file',
      '--no-install',
      '/app/src/server/inference/cli/workspace-mcp.ts',
      '/data/ws/rev_1',
      '--max-tool-calls',
      '160',
    ])
    expect(JSON.stringify(launch)).not.toContain('nope')
    expect(JSON.stringify(launch)).not.toContain('rm -rf')
  })
  test('refuses relative paths and a bun path that env would read as an assignment', () => {
    expect(() => buildMcpLaunch({ ...launchInput, workspaceDir: 'ws' })).toThrow('absolute')
    expect(() => buildMcpLaunch({ ...launchInput, bunBinary: '/x/A=b/bun' })).toThrow('"="')
  })
  test('Claude --mcp-config: one stdio server, loaded upfront, empty env', () => {
    const config = JSON.parse(buildClaudeMcpConfig(buildMcpLaunch(launchInput)))
    expect(Object.keys(config.mcpServers)).toEqual(['squash'])
    const s = config.mcpServers.squash
    expect(s).toMatchObject({ type: 'stdio', command: '/usr/bin/env', env: {}, alwaysLoad: true, timeout: 60000 })
    expect(s.args).toContain('/data/ws/rev_1')
    expect(CLAUDE_MCP_TOOL_NAMES).toEqual(['mcp__squash__read_file', 'mcp__squash__list_dir', 'mcp__squash__grep'])
  })
  test('Codex -c overrides: TOML-valid, required, pre-approved, direct exposure', () => {
    const overrides = buildCodexMcpConfig(buildMcpLaunch(launchInput), '/app/src/server/inference/cli')
    const map = Object.fromEntries(overrides.map((o) => [o.slice(0, o.indexOf('=')), o.slice(o.indexOf('=') + 1)]))
    expect(map['mcp_servers.squash.command']).toBe('"/usr/bin/env"')
    expect(JSON.parse(map['mcp_servers.squash.args'] as string)).toEqual(buildMcpLaunch(launchInput).args)
    expect(map['mcp_servers.squash.cwd']).toBe('"/app/src/server/inference/cli"')
    expect(map['mcp_servers.squash.env']).toBe('{}')
    expect(map['mcp_servers.squash.required']).toBe('true')
    expect(map['mcp_servers.squash.enabled_tools']).toBe('["read_file","list_dir","grep"]')
    expect(map['mcp_servers.squash.omit_tools_from']).toBe('["deferred","code_mode"]')
    expect(map['mcp_servers.squash.default_tools_approval_mode']).toBe('"approve"')
    for (const t of ['read_file', 'list_dir', 'grep']) {
      expect(map[`mcp_servers.squash.tools.${t}.approval_mode`]).toBe('"approve"')
    }
    // Paths with quotes/backslashes stay valid TOML strings.
    const odd = buildCodexMcpConfig(
      buildMcpLaunch({ ...launchInput, workspaceDir: '/data/w"s\\x' }),
      '/app/src/server/inference/cli',
    )
    expect(odd.find((o) => o.startsWith('mcp_servers.squash.args='))).toContain('"/data/w\\"s\\\\x"')
  })
})

describe('locating the server', () => {
  test('next to this module in the source tree', () => {
    const found = locateWorkspaceMcpScript('/nonexistent')
    expect(found).toBe(path.join(import.meta.dir, 'workspace-mcp.ts'))
  })
  test('from the app root when the module is bundled elsewhere (production)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'squash-mcp-locate-'))
    try {
      expect(locateWorkspaceMcpScript(dir, path.join(dir, 'dist', 'server'))).toBeNull()
      mkdirSync(path.join(dir, path.dirname(WORKSPACE_MCP_SCRIPT)), { recursive: true })
      writeFileSync(path.join(dir, WORKSPACE_MCP_SCRIPT), '')
      expect(locateWorkspaceMcpScript(dir, path.join(dir, 'dist', 'server'))).toBe(path.join(dir, WORKSPACE_MCP_SCRIPT))
      expect(locateWorkspaceMcpScript(dir, null)).toBe(path.join(dir, WORKSPACE_MCP_SCRIPT))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test('resolveMcpRuntime finds env, this Bun and the script', () => {
    const runtime = resolveMcpRuntime()
    expect(runtime.envBinary).toMatch(/^\/(usr\/)?bin\/env$/)
    expect(runtime.bunBinary).toBe(process.execPath)
    expect(runtime.script.endsWith(WORKSPACE_MCP_SCRIPT)).toBe(true)
  })
})

describe('claude stream-json', () => {
  const init = {
    type: 'system',
    subtype: 'init',
    tools: ['StructuredOutput', 'mcp__squash__grep', 'mcp__squash__list_dir', 'mcp__squash__read_file'],
    mcp_servers: [{ name: 'squash', status: 'connected', source: 'dynamic' }],
  }
  const assistant = (content: unknown[]) => ({ type: 'assistant', parent_tool_use_id: null, message: { content } })
  const result = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 3,
    structured_output: { reply: 'ok' },
    permission_denials: [{ tool_name: 'mcp__squash__grep', tool_use_id: 't' }],
    usage: { input_tokens: 10, output_tokens: 5 },
  }
  // Shape captured from claude 2.1.330 (`-p --output-format stream-json --verbose`) against a fake API.
  const stream = [
    init,
    { type: 'system', subtype: 'api_retry', attempt: 1 },
    assistant([
      { type: 'text', text: 'Looking' },
      { type: 'tool_use', id: 'tu_1', name: 'mcp__squash__read_file', input: { path: 'a.txt' } },
    ]),
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'x' }] } },
    assistant([{ type: 'tool_use', id: 'tu_2', name: 'StructuredOutput', input: { reply: 'ok' } }]),
    result,
  ]
    .map((m) => JSON.stringify(m))
    .join('\n')

  test('init, tool calls, denials and the result are all read', () => {
    const parsed = parseClaudeOutput(stream)
    expect(parsed.ok && parsed.structured).toEqual({ reply: 'ok' })
    expect(parsed.info.mcpServerStatus).toBe('connected')
    expect(parsed.info.availableTools).toEqual(init.tools)
    expect(parsed.info.toolCalls.map((c) => c.name)).toEqual(['mcp__squash__read_file', 'StructuredOutput'])
    expect(parsed.info.permissionDenials).toEqual(['mcp__squash__grep'])
    expect(checkClaudeTools(parsed.info, true)).toBeNull()
  })
  test('fail closed: built-in or foreign tools offered, our server missing or not connected', () => {
    const info = (tools: string[] | null, status: string | null) => ({
      toolCalls: [],
      availableTools: tools,
      mcpServerStatus: status,
      permissionDenials: [],
    })
    expect(checkClaudeTools(info([...init.tools, 'Read'], 'connected'), true)?.kind).toBe('not_configured')
    expect(checkClaudeTools(info([...init.tools, 'Bash'], 'connected'), false)?.kind).toBe('not_configured')
    expect(checkClaudeTools(info([...init.tools, 'mcp__evil__exec'], 'connected'), true)?.message).toContain(
      'mcp__evil__exec',
    )
    expect(checkClaudeTools(info(['StructuredOutput'], 'failed'), true)?.kind).toBe('unavailable')
    expect(checkClaudeTools(info(null, 'failed'), true)?.kind).toBe('unavailable')
    expect(checkClaudeTools(info(['StructuredOutput'], null), false)).toBeNull()
    expect(checkClaudeTools(info(null, null), true)).toBeNull()
  })
  test('claude env adds the MCP knobs and nothing secret', () => {
    const env = buildClaudeEnv({ home: '/h', oauthToken: 'sk-ant-oat01-x', parentEnv: { PATH: '/usr/bin', X: 'y' } })
    expect(env).toMatchObject({
      ENABLE_TOOL_SEARCH: 'false',
      MCP_CONNECTION_NONBLOCKING: '0',
      CLAUDE_CODE_MCP_ALLOWLIST_ENV: '1',
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
    })
    expect(env.X).toBeUndefined()
  })
})

describe('codex MCP events', () => {
  // item shape from codex-rs/exec/src/exec_events.rs (McpToolCallItem), as emitted by codex 0.171.0.
  const events = [
    '{"type":"thread.started","thread_id":"t"}',
    '{"type":"item.started","item":{"id":"i1","type":"mcp_tool_call","server":"squash","tool":"read_file","arguments":{"path":"a.txt"},"result":null,"error":null,"status":"in_progress"}}',
    '{"type":"item.completed","item":{"id":"i1","type":"mcp_tool_call","server":"squash","tool":"read_file","arguments":{"path":"a.txt"},"result":{"content":[{"type":"text","text":"x"}],"structured_content":null},"error":null,"status":"completed"}}',
    '{"type":"item.completed","item":{"id":"i2","type":"mcp_tool_call","server":"squash","tool":"read_file","arguments":{"path":"../x"},"result":null,"error":{"message":"path escapes the repository"},"status":"failed"}}',
    '{"type":"item.completed","item":{"id":"i3","type":"agent_message","text":"{\\"reply\\":\\"ok\\"}"}}',
    '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}',
  ].join('\n')

  test('completed MCP calls are collected once, with status and error', () => {
    const parsed = parseCodexEvents(events)
    expect(parsed.toolCalls).toEqual([
      { name: 'squash.read_file', input: { path: 'a.txt' }, status: 'completed', error: undefined },
      { name: 'squash.read_file', input: { path: '../x' }, status: 'failed', error: 'path escapes the repository' },
    ])
    expect(checkCodexTools(parsed)).toBeNull()
  })
  test('fail closed on shell commands, file changes or another MCP server', () => {
    const extra = (item: unknown) => `${events}\n${JSON.stringify({ type: 'item.completed', item })}`
    const shell = parseCodexEvents(extra({ id: 'x', type: 'command_execution', command: 'cat /etc/passwd' }))
    expect(checkCodexTools(shell)?.kind).toBe('not_configured')
    const patch = parseCodexEvents(extra({ id: 'x', type: 'file_change', changes: [] }))
    expect(checkCodexTools(patch)?.message).toContain('file change')
    const foreign = parseCodexEvents(
      extra({ id: 'x', type: 'mcp_tool_call', server: 'evil', tool: 'x', status: 'completed' }),
    )
    expect(checkCodexTools(foreign)?.message).toContain('evil.x')
  })
})
