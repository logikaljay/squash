import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runLimits, ToolRunner } from './tools'
import {
  buildMatcher,
  isCredentialPath,
  normalizeRelative,
  WORKSPACE_LIMITS,
  Workspace,
  WorkspaceError,
} from './workspace'

let base: string
let root: string
let outside: string
let ws: Workspace

beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), 'squash-ws-test-'))
  root = path.join(base, 'checkout')
  outside = path.join(base, 'outside')
  mkdirSync(root)
  mkdirSync(outside)
  writeFileSync(path.join(outside, 'secret.txt'), 'TOP SECRET\n')
  writeFileSync(path.join(outside, 'squash.db'), 'database bytes\n')
  mkdirSync(path.join(outside, 'dir'))
  writeFileSync(path.join(outside, 'dir', 'x.ts'), 'export const leaked = 1\n')

  mkdirSync(path.join(root, 'src', 'deep'), { recursive: true })
  writeFileSync(path.join(root, 'src', 'app.ts'), 'const a = 1\nconst b = 2\nfunction hello() {\n  return a + b\n}\n')
  writeFileSync(path.join(root, 'src', 'deep', 'util.ts'), 'export function hello() {}\n')
  writeFileSync(path.join(root, 'README.md'), '# Project\nhello world\n')
  writeFileSync(path.join(root, '.env'), 'API_KEY=sk-live-123\n')
  writeFileSync(path.join(root, '.env.production'), 'DB=postgres://x\n')
  writeFileSync(path.join(root, '.env.example'), 'API_KEY=\n')
  writeFileSync(path.join(root, 'server.pem'), '-----BEGIN PRIVATE KEY-----\n')
  writeFileSync(path.join(root, 'id_rsa'), 'ssh key\n')
  mkdirSync(path.join(root, '.git'))
  writeFileSync(path.join(root, '.git', 'config'), '[core]\n')
  writeFileSync(path.join(root, 'binary.bin'), Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]))
  writeFileSync(path.join(root, 'empty.txt'), '')
  const big = Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`).join('\n')
  writeFileSync(path.join(root, 'big.txt'), big)
  writeFileSync(path.join(root, 'longline.txt'), `${'x'.repeat(10_000)}\nshort\n`)

  // Escapes via symlinks.
  symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link-to-secret'))
  symlinkSync(outside, path.join(root, 'link-dir'))
  symlinkSync('/etc/passwd', path.join(root, 'passwd'))
  symlinkSync(path.join(root, '.env'), path.join(root, 'innocent.txt'))
  symlinkSync(path.join(root, 'src', 'app.ts'), path.join(root, 'ok-link.ts'))
  symlinkSync('loop-b', path.join(root, 'loop-a'))
  symlinkSync('loop-a', path.join(root, 'loop-b'))
  try {
    execFileSync('mkfifo', [path.join(root, 'fifo')])
  } catch {
    // mkfifo unavailable: the FIFO test below is skipped implicitly
  }
  ws = new Workspace(root)
})

afterAll(() => {
  rmSync(base, { recursive: true, force: true })
})

const refused = async (p: Promise<unknown>, pattern: RegExp) => {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(WorkspaceError)
  expect((error as Error).message).toMatch(pattern)
}

describe('normalizeRelative (lexical)', () => {
  test('accepts relative paths and normalizes them', () => {
    expect(normalizeRelative('src/app.ts')).toBe('src/app.ts')
    expect(normalizeRelative('./src/../src/app.ts')).toBe('src/app.ts')
    expect(normalizeRelative('.')).toBe('')
    expect(normalizeRelative(undefined)).toBe('')
    expect(normalizeRelative('src/')).toBe('src')
  })
  test('refuses absolute, home, drive, NUL, traversal and non-strings', () => {
    for (const bad of [
      '/etc/passwd',
      '~/.ssh/id_rsa',
      'C:\\Windows',
      'C:/x',
      '\\\\server\\share',
      'a\0b',
      '..',
      '../x',
      'a/../../x',
      '..\\..\\x',
    ]) {
      expect(() => normalizeRelative(bad)).toThrow(WorkspaceError)
    }
    expect(() => normalizeRelative(42)).toThrow(WorkspaceError)
    expect(() => normalizeRelative('a'.repeat(5000))).toThrow(WorkspaceError)
  })
})

describe('isCredentialPath', () => {
  test.each([
    '.env',
    '.env.local',
    '.env.production',
    'config/.env',
    'prod.env',
    'certs/server.pem',
    'keys/app.key',
    'id_rsa',
    'home/.ssh/id_ed25519.pub',
    '.ssh/config',
    '.aws/credentials',
    '.git/config',
    'a/.git/HEAD',
    '.npmrc',
    '.netrc',
    '.git-credentials',
    'infra/terraform.tfstate',
    'infra/terraform.tfstate.backup',
    'store.p12',
    '.config/gcloud/application_default_credentials.json',
    'credentials.json',
    'ENV/.ENV',
  ])('refuses %s', (p) => {
    expect(isCredentialPath(p)).toBe(true)
  })
  test.each([
    '.env.example',
    '.env.sample',
    '.env.template',
    'src/env.ts',
    'environment.md',
    'keyboard.ts',
    'src/app.ts',
    '.github/workflows/ci.yml',
    'pem.md',
  ])('allows %s', (p) => {
    expect(isCredentialPath(p)).toBe(false)
  })
})

describe('read_file', () => {
  test('reads with line numbers', async () => {
    const out = await ws.readFile({ path: 'src/app.ts' })
    expect(out).toContain('src/app.ts lines 1-5 of 5')
    expect(out).toContain('     3\tfunction hello() {')
  })
  test('line ranges', async () => {
    const out = await ws.readFile({ path: 'big.txt', start_line: 100, end_line: 102 })
    expect(out).toContain('lines 100-102')
    expect(out).toContain('   101\tline 101')
    expect(out).not.toContain('line 103')
    expect(out).toContain('continue with start_line=103')
  })
  test('caps lines per call', async () => {
    const out = await ws.readFile({ path: 'big.txt' })
    expect(out).toContain(`lines 1-${WORKSPACE_LIMITS.readMaxLines}`)
    expect(out).not.toContain(`line ${WORKSPACE_LIMITS.readMaxLines + 1}\n`)
  })
  test('past the end', async () => {
    expect(await ws.readFile({ path: 'src/app.ts', start_line: 99 })).toContain('has 5 lines; nothing at line 99')
  })
  test('binary, empty and very long lines', async () => {
    expect(await ws.readFile({ path: 'binary.bin' })).toContain('binary file')
    expect(await ws.readFile({ path: 'empty.txt' })).toContain('empty file')
    const long = await ws.readFile({ path: 'longline.txt' })
    expect(long).toContain('[line truncated]')
    expect(long.length).toBeLessThan(WORKSPACE_LIMITS.maxLineChars + 500)
  })
  test('in-workspace symlinks work', async () => {
    expect(await ws.readFile({ path: 'ok-link.ts' })).toContain('function hello')
  })
  test('refuses traversal and absolute paths', async () => {
    await refused(ws.readFile({ path: '../outside/secret.txt' }), /escapes/)
    await refused(ws.readFile({ path: path.join(outside, 'secret.txt') }), /absolute/)
    await refused(ws.readFile({ path: 'src/../../outside/secret.txt' }), /escapes/)
  })
  test('refuses symlinks that point outside (file and directory)', async () => {
    await refused(ws.readFile({ path: 'link-to-secret' }), /outside/)
    await refused(ws.readFile({ path: 'link-dir/secret.txt' }), /outside/)
    await refused(ws.readFile({ path: 'passwd' }), /outside/)
  })
  test('refuses credential files, including through an innocent-looking symlink', async () => {
    await refused(ws.readFile({ path: '.env' }), /credentials/)
    await refused(ws.readFile({ path: '.env.production' }), /credentials/)
    await refused(ws.readFile({ path: 'server.pem' }), /credentials/)
    await refused(ws.readFile({ path: 'id_rsa' }), /credentials/)
    await refused(ws.readFile({ path: '.git/config' }), /credentials/)
    await refused(ws.readFile({ path: 'innocent.txt' }), /credentials/)
    expect(await ws.readFile({ path: '.env.example' })).toContain('API_KEY=')
  })
  test('symlink loops, missing files, directories and FIFOs', async () => {
    await refused(ws.readFile({ path: 'loop-a' }), /not found/)
    await refused(ws.readFile({ path: 'nope.ts' }), /not found/)
    await refused(ws.readFile({ path: 'src' }), /directory/)
    await refused(ws.readFile({ path: 'fifo' }), /not a regular file|not found/)
  })
})

describe('list_dir', () => {
  test('lists root without credentials or .git, marks symlinks without following them', async () => {
    const out = await ws.listDir({})
    expect(out).toContain('src/')
    expect(out).toContain('README.md')
    expect(out).toContain('.env.example')
    expect(out).not.toMatch(/^\.env \(/m)
    expect(out).not.toContain('.env.production')
    expect(out).not.toContain('server.pem')
    expect(out).not.toContain('.git/')
    expect(out).toContain('link-dir@ (symlink)')
    expect(out).not.toContain('x.ts')
  })
  test('depth', async () => {
    expect(await ws.listDir({ path: 'src', depth: 2 })).toContain('util.ts')
    expect(await ws.listDir({ path: 'src', depth: 1 })).not.toContain('util.ts')
  })
  test('refuses escapes', async () => {
    await refused(ws.listDir({ path: '..' }), /escapes/)
    await refused(ws.listDir({ path: 'link-dir' }), /outside/)
    await refused(ws.listDir({ path: '/' }), /absolute/)
  })
})

describe('grep', () => {
  test('literal search across the tree, with line numbers', async () => {
    const out = await ws.grep({ pattern: 'hello' })
    expect(out).toContain('src/app.ts:3: function hello() {')
    expect(out).toContain('src/deep/util.ts:1:')
    expect(out).toContain('README.md:2: hello world')
  })
  test('never searches credentials, .git, binaries or symlinked dirs', async () => {
    expect(await ws.grep({ pattern: 'sk-live' })).toBe('no matches')
    expect(await ws.grep({ pattern: 'postgres' })).toBe('no matches')
    expect(await ws.grep({ pattern: '[core]' })).toBe('no matches')
    expect(await ws.grep({ pattern: 'leaked' })).toBe('no matches')
    expect(await ws.grep({ pattern: 'TOP SECRET' })).toBe('no matches')
  })
  test('glob, ignore_case, regex', async () => {
    expect(await ws.grep({ pattern: 'HELLO', ignore_case: true, glob: '*.md' })).toContain('README.md:2')
    expect(await ws.grep({ pattern: 'hello', glob: '*.md' })).not.toContain('app.ts')
    expect(await ws.grep({ pattern: '^const [ab]', regex: true })).toContain('src/app.ts:2')
  })
  test('refuses dangerous regexes', async () => {
    await refused(ws.grep({ pattern: '(a+)+$', regex: true }), /quantified groups/)
    // exponential backtracking that the old "nested quantifier" check let through (75 s on 51 KB)
    for (const pattern of ['(a|a)*$', '((a)+)*$', '(a|a){1,999}$', '(?:a|aa)+$'])
      await refused(ws.grep({ pattern, regex: true }), /quantified groups/)
    await refused(ws.grep({ pattern: '(\\w)\\1', regex: true }), /backreferences/)
    await refused(ws.grep({ pattern: '(?=x)', regex: true }), /lookarounds/)
    await refused(ws.grep({ pattern: 'a*b*c*d*', regex: true }), /unbounded/)
    await refused(ws.grep({ pattern: '[', regex: true }), /invalid regex/)
    await refused(ws.grep({ pattern: 'x'.repeat(300), regex: true }), /too long/)
  })
  test('refuses escaping search roots', async () => {
    await refused(ws.grep({ pattern: 'x', path: '../outside' }), /escapes/)
    await refused(ws.grep({ pattern: 'x', path: 'link-dir' }), /outside/)
  })
  test('buildMatcher regex truncates long lines', () => {
    const m = buildMatcher('needle$', true, false)
    expect(m(`${'a'.repeat(WORKSPACE_LIMITS.regexMaxLineChars + 10)}needle`)).toBe(false)
    expect(m('needle')).toBe(true)
  })
})

describe('ToolRunner', () => {
  test('caps total tool calls and validates input', async () => {
    const runner = new ToolRunner(ws, { ...runLimits(2), maxToolCalls: 2 })
    expect((await runner.run('read_file', { path: 'README.md' })).isError).toBe(false)
    expect((await runner.run('read_file', { nope: 1 })).isError).toBe(true)
    const third = await runner.run('read_file', { path: 'README.md' })
    expect(third.isError).toBe(true)
    expect(third.content).toContain('budget exhausted')
  })
  test('unknown tools and no workspace', async () => {
    const runner = new ToolRunner(ws, runLimits(10))
    expect((await runner.run('bash', { command: 'cat /etc/passwd' })).content).toContain('Unknown tool')
    const none = new ToolRunner(null, runLimits(10))
    expect((await none.run('read_file', { path: 'x' })).isError).toBe(true)
  })
})
