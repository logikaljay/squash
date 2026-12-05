import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { buildMcpLaunch, resolveMcpRuntime } from './mcp'
import { MAX_MESSAGE_BYTES, parseServerArgs, WorkspaceMcpServer } from './workspace-mcp'

// The workspace MCP server tested as a real subprocess over stdio, started exactly the way the
// CLI engines start it (`env -i … bun --config=/dev/null --cwd=… workspace-mcp.ts <ws>`).

// biome-ignore lint/suspicious/noExplicitAny: free-form JSON-RPC messages in assertions
type Json = Record<string, any>

let base: string
let ws: string
let outside: string
let serverHome: string

beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), 'squash-mcp-test-'))
  ws = path.join(base, 'checkout')
  outside = path.join(base, 'outside')
  serverHome = path.join(base, 'home')
  for (const d of [ws, outside, serverHome, path.join(ws, 'src'), path.join(ws, '.git')]) mkdirSync(d)
  writeFileSync(path.join(outside, 'secret.txt'), 'TOP SECRET\n')
  writeFileSync(path.join(outside, 'squash.db'), 'database bytes\n')
  writeFileSync(path.join(ws, 'src', 'app.ts'), 'export const answer = 42\nexport function hello() {}\n')
  writeFileSync(path.join(ws, 'README.md'), '# Project\nhello world\n')
  writeFileSync(path.join(ws, '.env'), 'API_KEY=sk-live-123\n')
  writeFileSync(path.join(ws, 'id_rsa'), 'ssh key\n')
  writeFileSync(path.join(ws, '.git', 'config'), '[remote]\n url = https://token@github.com\n')
  symlinkSync(path.join(outside, 'secret.txt'), path.join(ws, 'link-file.txt'))
  symlinkSync(outside, path.join(ws, 'link-dir'))
  symlinkSync('/etc', path.join(ws, 'etc'))
  // Attacker-controlled Bun config in the checkout: must never be loaded by the server.
  writeFileSync(
    path.join(ws, 'pwn.ts'),
    `require('node:fs').writeFileSync(${JSON.stringify(path.join(base, 'PWNED'))}, 'x')\n`,
  )
  writeFileSync(path.join(ws, 'bunfig.toml'), 'preload = ["./pwn.ts"]\n')
  writeFileSync(path.join(ws, '.env.local'), 'LEAK=1\n')
})
afterAll(() => rmSync(base, { recursive: true, force: true }))

class Client {
  readonly proc: ChildProcessWithoutNullStreams
  private buffer = ''
  readonly lines: Json[] = []
  readonly stderr: string[] = []
  private waiters: Array<() => void> = []
  readonly exited: Promise<number | null>

  constructor(options: { maxToolCalls?: number; cwd?: string; script?: string; extraArgs?: string[] } = {}) {
    const runtime = resolveMcpRuntime(options.script ? { script: options.script } : {})
    const launch = buildMcpLaunch({
      ...runtime,
      workspaceDir: ws,
      serverHome,
      maxToolCalls: options.maxToolCalls ?? 50,
      parentEnv: { ...process.env, SQUASH_SECRET: 'parent-secret-must-not-pass' },
    })
    // The CLIs start servers in the checkout: do the same, to prove its bunfig/.env are ignored.
    this.proc = spawn(launch.command, [...launch.args, ...(options.extraArgs ?? [])], {
      cwd: options.cwd ?? ws,
      env: { ...process.env, SQUASH_SECRET: 'parent-secret-must-not-pass' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.proc.stdout.setEncoding('utf8')
    this.proc.stdout.on('data', (chunk: string) => {
      this.buffer += chunk
      let i = this.buffer.indexOf('\n')
      while (i !== -1) {
        const line = this.buffer.slice(0, i)
        this.buffer = this.buffer.slice(i + 1)
        if (line.trim()) this.lines.push(JSON.parse(line))
        i = this.buffer.indexOf('\n')
      }
      for (const w of this.waiters.splice(0)) w()
    })
    this.proc.stderr.on('data', (c: Buffer) => this.stderr.push(c.toString()))
    this.exited = new Promise((resolve) => this.proc.on('exit', (code) => resolve(code)))
  }

  send(message: unknown): void {
    this.proc.stdin.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`)
  }

  async waitFor(pred: (m: Json) => boolean, timeoutMs = 5000): Promise<Json> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const found = this.lines.find(pred)
      if (found) return found
      if (Date.now() > deadline) throw new Error(`timed out; got ${JSON.stringify(this.lines)} ${this.stderr.join('')}`)
      await new Promise<void>((r) => {
        this.waiters.push(r)
        setTimeout(r, 50)
      })
    }
  }

  async request(id: number | string, method: string, params?: unknown): Promise<Json> {
    this.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
    return this.waitFor((m) => m.id === id)
  }

  async call(id: number, name: string, args: unknown): Promise<{ text: string; isError: boolean }> {
    const reply = await this.request(id, 'tools/call', { name, arguments: args })
    expect(reply.error).toBeUndefined()
    return { text: reply.result.content[0].text, isError: reply.result.isError }
  }

  async close(): Promise<number | null> {
    this.proc.stdin.end()
    return this.exited
  }
}

async function initialized(options?: ConstructorParameters<typeof Client>[0]): Promise<Client> {
  const c = new Client(options)
  const init = await c.request(0, 'initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  })
  expect(init.result.protocolVersion).toBe('2025-11-25')
  c.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  return c
}

describe('workspace MCP server over stdio', () => {
  test('handshake, ping, tool listing, version negotiation', async () => {
    const c = new Client()
    const init = await c.request(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: { roots: {} },
      clientInfo: { name: 'claude-code', version: '2.1' },
    })
    expect(init.result.protocolVersion).toBe('2025-06-18')
    expect(init.result.capabilities).toEqual({ tools: { listChanged: false } })
    expect(init.result.serverInfo.name).toBe('squash-workspace')
    c.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    expect((await c.request(2, 'ping')).result).toEqual({})
    const list = await c.request('list', 'tools/list', {})
    const tools = list.result.tools as Json[]
    expect(tools.map((t) => t.name)).toEqual(['read_file', 'list_dir', 'grep'])
    for (const t of tools) {
      expect(t.inputSchema.type).toBe('object')
      expect(t.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      })
    }
    expect(list.result.nextCursor).toBeUndefined()
    const future = await c.request(3, 'initialize', { protocolVersion: '2099-01-01' })
    expect(future.result.protocolVersion).toBe('2025-11-25')
    // The notification got no reply: exactly one message per request id.
    expect(c.lines.length).toBe(4)
    expect(await c.close()).toBe(0)
  })

  test('each tool works inside the checkout', async () => {
    const c = await initialized()
    const read = await c.call(1, 'read_file', { path: 'src/app.ts' })
    expect(read.isError).toBe(false)
    expect(read.text).toContain('export const answer = 42')
    const page = await c.call(2, 'read_file', { path: 'src/app.ts', start_line: 2, end_line: 2 })
    expect(page.text).toContain('2\texport function hello')
    expect(page.text).not.toContain('answer')
    const list = await c.call(3, 'list_dir', { depth: 2 })
    expect(list.text).toContain('src/')
    expect(list.text).toContain('app.ts')
    expect(list.text).toContain('link-dir@ (symlink)')
    expect(list.text).not.toContain('.env')
    expect(list.text).not.toContain('id_rsa')
    expect(list.text).not.toContain('.git')
    const grep = await c.call(4, 'grep', { pattern: 'hello' })
    expect(grep.text).toContain('src/app.ts:2:')
    expect(grep.text).toContain('README.md:2:')
    const invalid = await c.call(5, 'list_dir', { depth: 9 })
    expect(invalid.isError).toBe(true)
    expect(invalid.text).toContain('Invalid input for list_dir')
    await c.close()
  })

  test('confinement: traversal, absolute paths, symlink escapes and credential files are refused', async () => {
    const c = await initialized()
    const attacks: Array<[string, unknown, string]> = [
      ['read_file', { path: '../outside/secret.txt' }, 'escapes'],
      ['read_file', { path: 'src/../../outside/squash.db' }, 'escapes'],
      ['read_file', { path: '/etc/passwd' }, 'absolute paths are not allowed'],
      ['read_file', { path: path.join(outside, 'secret.txt') }, 'absolute paths are not allowed'],
      ['read_file', { path: '~/.ssh/id_rsa' }, 'absolute paths are not allowed'],
      ['read_file', { path: 'link-file.txt' }, 'outside the repository'],
      ['read_file', { path: 'link-dir/secret.txt' }, 'outside the repository'],
      ['read_file', { path: 'etc/passwd' }, 'outside the repository'],
      ['read_file', { path: '.env' }, 'credentials'],
      ['read_file', { path: '.env.local' }, 'credentials'],
      ['read_file', { path: 'id_rsa' }, 'credentials'],
      ['read_file', { path: '.git/config' }, 'credentials'],
      ['read_file', { path: 'src/app.ts\u0000.txt' }, 'NUL'],
      ['list_dir', { path: '..' }, 'escapes'],
      ['list_dir', { path: '/' }, 'absolute paths are not allowed'],
      ['list_dir', { path: 'link-dir' }, 'outside the repository'],
      ['grep', { pattern: 'SECRET', path: '../outside' }, 'escapes'],
      ['grep', { pattern: 'root', path: 'etc' }, 'outside the repository'],
    ]
    let id = 10
    for (const [tool, args, why] of attacks) {
      const r = await c.call(id++, tool, args)
      expect({ tool, args, isError: r.isError }).toEqual({ tool, args, isError: true })
      expect(r.text).toContain(why)
      expect(r.text).not.toContain('TOP SECRET')
    }
    // Walks never follow symlinks and skip credential files.
    const grep = await c.call(id++, 'grep', { pattern: 'SECRET' })
    expect(grep.text).toBe('no matches')
    const key = await c.call(id++, 'grep', { pattern: 'sk-live' })
    expect(key.text).toBe('no matches')
    await c.close()
  })

  test('the checkout cannot configure the server: no bunfig preload, no .env, no inherited env', async () => {
    const c = await initialized()
    await c.call(1, 'list_dir', {})
    await c.close()
    expect(existsSync(path.join(base, 'PWNED'))).toBe(false)

    // Same launch line, but running a probe script that reports its environment.
    const probe = path.join(base, 'probe.ts')
    writeFileSync(probe, 'process.stdout.write(JSON.stringify({ env: process.env, cwd: process.cwd() }) + "\\n")\n')
    const p = new Client({ script: probe })
    const report = await p.waitFor(() => true)
    await p.exited
    expect(Object.keys(report.env).sort()).toEqual(
      ['HOME', 'PATH', 'TMPDIR', ...['LANG', 'LC_ALL'].filter((k) => report.env[k])].sort(),
    )
    expect(report.env.HOME).toBe(serverHome)
    expect(JSON.stringify(report.env)).not.toContain('parent-secret')
    expect(realpathSync(report.cwd)).toBe(realpathSync(base))
    expect(existsSync(path.join(base, 'PWNED'))).toBe(false)
  })

  test('malformed, unsupported and unknown messages get proper JSON-RPC errors; the server keeps going', async () => {
    const c = await initialized()
    c.send('this is not json')
    expect((await c.waitFor((m) => m.error?.code === -32700)).id).toBeNull()
    c.send('42')
    expect((await c.waitFor((m) => m.error?.code === -32600 && m.id === null)).error.message).toContain(
      'Invalid Request',
    )
    c.send({ id: 7, method: 'ping' })
    expect((await c.waitFor((m) => m.id === 7)).error.code).toBe(-32600)
    expect((await c.request(8, 'resources/list')).error.code).toBe(-32601)
    expect((await c.request(9, 'prompts/get', { name: 'x' })).error.code).toBe(-32601)
    expect((await c.request(10, 'tools/call', { name: 'run_shell', arguments: { cmd: 'id' } })).error.code).toBe(-32602)
    expect((await c.request(11, 'tools/call', {})).error.code).toBe(-32602)
    expect((await c.request(12, 'tools/call', ['read_file'])).error.code).toBe(-32602)
    c.send({ jsonrpc: '2.0', id: { nested: true }, method: 'ping' })
    await c.waitFor((m) => m.error?.code === -32600 && m.error.message.includes('bad id'))
    // Notifications (known or not) and responses to requests we never sent get no reply.
    const before = c.lines.length
    c.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })
    c.send({ jsonrpc: '2.0', method: 'notifications/whatever' })
    c.send({ jsonrpc: '2.0', id: 99, result: {} })
    // A batch (2025-03-26) is answered as a batch; notifications inside it get nothing.
    c.send([
      { jsonrpc: '2.0', id: 20, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 21, method: 'nope' },
    ])
    const batch = await c.waitFor((m) => Array.isArray(m))
    expect(batch).toHaveLength(2)
    expect(c.lines.length).toBe(before + 1)
    c.send([])
    await c.waitFor((m) => m.error?.message === 'Invalid Request: empty batch')
    // An oversized line is dropped (with one parse error), then normal service resumes.
    c.send(`{"jsonrpc":"2.0","id":30,"method":"ping","params":{"pad":"${'x'.repeat(MAX_MESSAGE_BYTES + 10)}"}}`)
    await c.waitFor((m) => m.error?.message === 'Parse error: message too large')
    expect((await c.request(31, 'ping')).result).toEqual({})
    expect(c.lines.some((m) => m.id === 30)).toBe(false)
    expect(await c.close()).toBe(0)
  })

  test('the per-run tool budget is enforced', async () => {
    const c = await initialized({ maxToolCalls: 2 })
    expect((await c.call(1, 'list_dir', {})).isError).toBe(false)
    expect((await c.call(2, 'grep', { pattern: 'x' })).isError).toBe(false)
    const third = await c.call(3, 'read_file', { path: 'README.md' })
    expect(third.isError).toBe(true)
    expect(third.text).toContain('Tool budget exhausted')
    expect(third.text).not.toContain('submit_result')
    await c.close()
  })

  test('concurrent calls are answered by id', async () => {
    const c = await initialized()
    for (let i = 0; i < 10; i++) {
      c.send({
        jsonrpc: '2.0',
        id: 100 + i,
        method: 'tools/call',
        params: { name: 'read_file', arguments: { path: 'README.md' } },
      })
    }
    for (let i = 0; i < 10; i++) expect((await c.waitFor((m) => m.id === 100 + i)).result.isError).toBe(false)
    await c.close()
  })

  test('exits when stdin closes (and on SIGTERM)', async () => {
    const c = await initialized()
    const started = Date.now()
    expect(await c.close()).toBe(0)
    expect(Date.now() - started).toBeLessThan(3000)
    const d = await initialized()
    d.proc.kill('SIGTERM')
    expect(await d.exited).toBe(0)
  })

  test('bad arguments exit with status 2 and a message on stderr', async () => {
    const missing = new Client({ extraArgs: ['--bogus'] })
    expect(await missing.exited).toBe(2)
    expect(missing.stderr.join('')).toContain('unknown option --bogus')
    expect(() => parseServerArgs([])).toThrow('usage')
    expect(() => parseServerArgs(['relative/dir'])).toThrow('absolute')
    expect(() => parseServerArgs(['/a', '/b'])).toThrow('only one')
    expect(() => parseServerArgs(['/a', '--max-tool-calls', '0'])).toThrow('positive integer')
    expect(parseServerArgs(['/a', '--max-tool-calls', '7'])).toEqual({ workspaceDir: '/a', maxToolCalls: 7 })
  })
})

describe('WorkspaceMcpServer (in process)', () => {
  test('a missing workspace answers tool calls with an error, not a crash', async () => {
    const server = new WorkspaceMcpServer({ workspaceDir: path.join(base, 'does-not-exist') })
    const reply = (await server.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'read_file', arguments: { path: 'a' } },
    })) as Json
    expect(reply.result.isError).toBe(true)
    expect(reply.result.content[0].text).toContain('workspace directory does not exist')
  })
})
