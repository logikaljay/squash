import type { Dirent } from 'node:fs'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'

// Read-only access to a PR checkout for the API engines (architecture §8, §12).
//
// THIS IS A SECURITY BOUNDARY. The checkout is attacker-controlled (any PR author) and the paths
// come from a model that may be prompt-injected by that checkout. Rules:
//   - Every path is relative to the workspace. Absolute paths, `~`, NUL bytes and drive letters are
//     refused before touching the filesystem.
//   - The target is resolved with `realpath` and must stay inside the workspace's own realpath, so
//     `..`, symlinks (file or directory) pointing out, and symlink chains are all refused.
//   - Directory walks (`list_dir`, `grep`) never follow symlinks.
//   - Only regular files are opened (never FIFOs, sockets, devices: they could block or leak).
//   - Credential-looking files are refused by name, on both the requested and the resolved path.
//   - Every output is size-capped; huge and binary files are handled without reading them whole.
//   - Nothing is ever executed. Regex search runs in-process with a pattern linter and a deadline.

export const WORKSPACE_LIMITS = {
  /** Max lines returned by one read_file call. */
  readMaxLines: 2000,
  /** Max bytes returned by one tool call (any tool). */
  outputMaxBytes: 48 * 1024,
  /** Longest line shown; longer lines are cut. */
  maxLineChars: 2000,
  /** read_file refuses to scan past this many bytes of a file. */
  readScanMaxBytes: 32 * 1024 * 1024,
  /** grep skips files larger than this. */
  grepMaxFileBytes: 2 * 1024 * 1024,
  /** grep visits at most this many files. */
  grepMaxFiles: 20_000,
  /** grep returns at most this many matching lines. */
  grepMaxMatches: 200,
  /** Wall-clock budget for one grep. */
  grepDeadlineMs: 3000,
  /** In regex mode, lines are truncated to this many chars before matching. */
  regexMaxLineChars: 1000,
  regexMaxPatternChars: 200,
  /** list_dir returns at most this many entries. */
  listMaxEntries: 500,
  listMaxDepth: 3,
} as const

export class WorkspaceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkspaceError'
  }
}

const ALLOWED_ENV_SUFFIXES = new Set(['example', 'sample', 'template', 'dist', 'defaults'])
const SECRET_DIRS = new Set(['.git', '.ssh', '.aws', '.gnupg', '.docker', '.kube', '.azure', '.config/gcloud'])
const SECRET_NAMES = new Set([
  '.npmrc',
  '.yarnrc.yml',
  '.pypirc',
  '.netrc',
  '_netrc',
  '.git-credentials',
  '.htpasswd',
  '.pgpass',
  '.dockercfg',
  'credentials',
  'credentials.json',
  'service-account.json',
  'auth.json',
  '.vault-token',
])
const SECRET_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.kdbx',
  '.ppk',
  '.tfstate',
  '.ovpn',
])
const SSH_KEY_PREFIXES = ['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519']

/**
 * Whether a workspace-relative path looks like it holds credentials (architecture §8: `.env*`
 * except examples, `*.pem`, `id_rsa*`, …). Pure; exported for tests and for the CLI deny lists.
 */
export function isCredentialPath(relPath: string): boolean {
  const normalized = relPath.split(/[\\/]+/).filter((s) => s && s !== '.')
  const lowered = normalized.map((s) => s.toLowerCase())
  for (let i = 0; i < lowered.length - 1; i++) {
    const seg = lowered[i] as string
    if (SECRET_DIRS.has(seg) || SECRET_DIRS.has(`${seg}/${lowered[i + 1]}`)) return true
  }
  const base = lowered[lowered.length - 1]
  if (!base) return false
  if (SECRET_DIRS.has(base)) return true
  if (base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) {
    const suffix = base.startsWith('.env.') ? base.slice(5) : ''
    return !ALLOWED_ENV_SUFFIXES.has(suffix) || base === '.env'
  }
  if (base.endsWith('.tfstate.backup')) return true
  if (SECRET_NAMES.has(base)) return true
  if (SSH_KEY_PREFIXES.some((p) => base.startsWith(p))) return true
  const ext = path.extname(base)
  return SECRET_EXTENSIONS.has(ext)
}

/**
 * Lexical validation of a model-supplied path. Returns the normalized relative path ('' for the
 * root) or throws. Pure.
 */
export function normalizeRelative(input: unknown): string {
  if (input === undefined || input === null || input === '') return ''
  if (typeof input !== 'string') throw new WorkspaceError('path must be a string')
  if (input.length > 4096) throw new WorkspaceError('path is too long')
  if (input.includes('\0')) throw new WorkspaceError('path contains a NUL byte')
  const unified = input.replace(/\\/g, '/')
  if (unified.startsWith('/') || unified.startsWith('~') || /^[a-zA-Z]:/.test(unified)) {
    throw new WorkspaceError(`absolute paths are not allowed: use a path relative to the repository root`)
  }
  const normalized = path.posix.normalize(unified)
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new WorkspaceError('path escapes the repository')
  }
  return normalized === '.' || normalized === './' ? '' : normalized.replace(/\/+$/, '')
}

interface Resolved {
  rel: string
  real: string
}

export class Workspace {
  private rootReal: Promise<string>

  constructor(readonly root: string) {
    this.rootReal = realpath(root).catch(() => {
      throw new WorkspaceError('workspace directory does not exist')
    })
  }

  /** Resolve a model-supplied path to a real path inside the workspace, or throw. */
  async resolve(input: unknown): Promise<Resolved> {
    const rel = normalizeRelative(input)
    if (rel && isCredentialPath(rel)) throw new WorkspaceError(`refused: ${rel} looks like a credentials file`)
    const root = await this.rootReal
    const candidate = path.join(root, rel)
    let real: string
    try {
      real = await realpath(candidate)
    } catch {
      throw new WorkspaceError(`not found: ${rel || '.'}`)
    }
    if (real !== root && !real.startsWith(root + path.sep)) {
      throw new WorkspaceError(`refused: ${rel} points outside the repository`)
    }
    const realRel = path.relative(root, real).split(path.sep).join('/')
    if (realRel && isCredentialPath(realRel)) {
      throw new WorkspaceError(`refused: ${rel} resolves to a credentials file`)
    }
    return { rel: rel || '.', real }
  }

  async readFile(args: { path?: unknown; start_line?: unknown; end_line?: unknown }): Promise<string> {
    const { rel, real } = await this.resolve(args.path)
    const info = await stat(real)
    if (info.isDirectory()) throw new WorkspaceError(`${rel} is a directory: use list_dir`)
    if (!info.isFile()) throw new WorkspaceError(`${rel} is not a regular file`)
    const start = clampInt(args.start_line, 1, Number.MAX_SAFE_INTEGER, 1)
    const requestedEnd = clampInt(
      args.end_line,
      start,
      Number.MAX_SAFE_INTEGER,
      start + WORKSPACE_LIMITS.readMaxLines - 1,
    )
    const end = Math.min(requestedEnd, start + WORKSPACE_LIMITS.readMaxLines - 1)

    const handle = await open(real, 'r')
    try {
      const head = Buffer.alloc(Math.min(8192, info.size))
      if (head.length > 0) await handle.read(head, 0, head.length, 0)
      if (head.includes(0)) return `${rel}: binary file (${info.size} bytes), not shown.`
      if (info.size === 0) return `${rel}: empty file.`

      const out: string[] = []
      let outBytes = 0
      let lineNo = 0
      let pending = ''
      let position = 0
      let truncatedBy = null as string | null
      const chunk = Buffer.alloc(64 * 1024)
      const decoder = new TextDecoder('utf-8')
      const take = (line: string): boolean => {
        lineNo++
        if (lineNo < start) return true
        if (lineNo > end) return false
        const shown =
          line.length > WORKSPACE_LIMITS.maxLineChars
            ? `${line.slice(0, WORKSPACE_LIMITS.maxLineChars)}… [line truncated]`
            : line
        const formatted = `${String(lineNo).padStart(6)}\t${shown}`
        outBytes += Buffer.byteLength(formatted) + 1
        if (outBytes > WORKSPACE_LIMITS.outputMaxBytes) {
          truncatedBy = 'output size limit'
          return false
        }
        out.push(formatted)
        return true
      }
      let keepGoing = true
      while (keepGoing) {
        if (position >= WORKSPACE_LIMITS.readScanMaxBytes) {
          truncatedBy = `scan limit (${WORKSPACE_LIMITS.readScanMaxBytes} bytes)`
          break
        }
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
        if (bytesRead === 0) break
        position += bytesRead
        pending += decoder.decode(chunk.subarray(0, bytesRead), { stream: true })
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) {
          if (!take(line.replace(/\r$/, ''))) {
            keepGoing = false
            break
          }
        }
        // A single gigantic line without newlines: bound the buffer.
        if (pending.length > WORKSPACE_LIMITS.readScanMaxBytes) break
      }
      if (keepGoing && pending) take(pending.replace(/\r$/, ''))
      const totalKnown = keepGoing && !truncatedBy ? lineNo : null
      if (out.length === 0) {
        return totalKnown !== null
          ? `${rel}: has ${totalKnown} lines; nothing at line ${start}.`
          : `${rel}: nothing shown (${truncatedBy ?? 'empty range'}).`
      }
      const first = start
      const last = start + out.length - 1
      const header = `${rel} lines ${first}-${last}${totalKnown !== null ? ` of ${totalKnown}` : ''} (${info.size} bytes)`
      const footer =
        truncatedBy !== null
          ? `\n[truncated by ${truncatedBy}; continue with start_line=${last + 1}]`
          : totalKnown === null || last < totalKnown
            ? `\n[more lines follow; continue with start_line=${last + 1}]`
            : ''
      return `${header}\n${out.join('\n')}${footer}`
    } finally {
      await handle.close()
    }
  }

  async listDir(args: { path?: unknown; depth?: unknown }): Promise<string> {
    const { rel, real } = await this.resolve(args.path)
    const info = await stat(real)
    if (!info.isDirectory()) throw new WorkspaceError(`${rel} is not a directory`)
    const depth = clampInt(args.depth, 1, WORKSPACE_LIMITS.listMaxDepth, 1)
    const lines: string[] = []
    let truncated = false
    const walk = async (dir: string, relDir: string, level: number): Promise<void> => {
      if (truncated) return
      const entries = await safeReaddir(dir)
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (lines.length >= WORKSPACE_LIMITS.listMaxEntries) {
          truncated = true
          return
        }
        const childRel = relDir ? `${relDir}/${entry.name}` : entry.name
        if (isCredentialPath(childRel)) continue
        const indent = '  '.repeat(level - 1)
        if (entry.isSymbolicLink()) {
          lines.push(`${indent}${entry.name}@ (symlink)`)
        } else if (entry.isDirectory()) {
          lines.push(`${indent}${entry.name}/`)
          if (level < depth) await walk(path.join(dir, entry.name), childRel, level + 1)
        } else if (entry.isFile()) {
          const size = await lstat(path.join(dir, entry.name)).then(
            (s) => s.size,
            () => 0,
          )
          lines.push(`${indent}${entry.name} (${size} bytes)`)
        }
      }
    }
    await walk(real, rel === '.' ? '' : rel, 1)
    const body = lines.length ? lines.join('\n') : '(empty)'
    return capOutput(
      `${rel}/\n${body}${truncated ? `\n[truncated at ${WORKSPACE_LIMITS.listMaxEntries} entries]` : ''}`,
    )
  }

  async grep(args: {
    pattern?: unknown
    path?: unknown
    regex?: unknown
    ignore_case?: unknown
    glob?: unknown
  }): Promise<string> {
    if (typeof args.pattern !== 'string' || args.pattern.length === 0) throw new WorkspaceError('pattern is required')
    const ignoreCase = args.ignore_case === true
    const matcher = buildMatcher(args.pattern, args.regex === true, ignoreCase)
    const globPattern = typeof args.glob === 'string' && args.glob.trim() ? args.glob.trim() : null
    const glob = globPattern ? new Bun.Glob(globPattern) : null
    const { rel, real } = await this.resolve(args.path)
    const deadline = Date.now() + WORKSPACE_LIMITS.grepDeadlineMs
    const results: string[] = []
    let outBytes = 0
    let filesVisited = 0
    let stoppedBy = null as string | null

    const searchFile = async (file: string, fileRel: string): Promise<void> => {
      if (glob && !glob.match(fileRel) && !glob.match(path.posix.basename(fileRel))) return
      filesVisited++
      const info = await lstat(file).catch(() => null)
      if (!info?.isFile() || info.size === 0 || info.size > WORKSPACE_LIMITS.grepMaxFileBytes) return
      const buf = await readBytes(file, info.size)
      if (buf.subarray(0, 8192).includes(0)) return
      const lines = buf.toString('utf8').split('\n')
      for (let i = 0; i < lines.length; i++) {
        // Every line: one regex line is bounded (no quantified groups, ≤ 2 unbounded quantifiers,
        // lines cut to regexMaxLineChars), so the deadline holds to within one line.
        if (Date.now() > deadline) {
          stoppedBy = `time limit (${WORKSPACE_LIMITS.grepDeadlineMs} ms)`
          return
        }
        const line = (lines[i] as string).replace(/\r$/, '')
        if (!matcher(line)) continue
        const shown = line.length > 300 ? `${line.slice(0, 300)}…` : line
        const entry = `${fileRel}:${i + 1}: ${shown}`
        outBytes += Buffer.byteLength(entry) + 1
        if (results.length >= WORKSPACE_LIMITS.grepMaxMatches || outBytes > WORKSPACE_LIMITS.outputMaxBytes) {
          stoppedBy = 'match limit'
          return
        }
        results.push(entry)
      }
    }

    const walk = async (dir: string, relDir: string): Promise<void> => {
      const entries = await safeReaddir(dir)
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (stoppedBy) return
        if (Date.now() > deadline) {
          stoppedBy = `time limit (${WORKSPACE_LIMITS.grepDeadlineMs} ms)`
          return
        }
        if (filesVisited >= WORKSPACE_LIMITS.grepMaxFiles) {
          stoppedBy = `file limit (${WORKSPACE_LIMITS.grepMaxFiles})`
          return
        }
        const childRel = relDir ? `${relDir}/${entry.name}` : entry.name
        if (entry.isSymbolicLink() || isCredentialPath(childRel)) continue
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) await walk(full, childRel)
        else if (entry.isFile()) await searchFile(full, childRel)
      }
    }

    const top = await stat(real)
    if (top.isDirectory()) await walk(real, rel === '.' ? '' : rel)
    else if (top.isFile()) await searchFile(real, rel)
    else throw new WorkspaceError(`${rel} is not a file or directory`)

    const header = results.length
      ? `${results.length} match${results.length === 1 ? '' : 'es'}${stoppedBy ? ` (stopped: ${stoppedBy})` : ''}`
      : `no matches${stoppedBy ? ` (stopped: ${stoppedBy})` : ''}`
    return capOutput(results.length ? `${header}\n${results.join('\n')}` : header)
  }
}

/**
 * Literal search by default. Regex mode is opt-in and linted against catastrophic backtracking:
 * no backreferences or lookarounds, no quantified groups, at most two unbounded quantifiers, and
 * lines are cut to `regexMaxLineChars` before matching. Pure.
 */
export function buildMatcher(pattern: string, regex: boolean, ignoreCase: boolean): (line: string) => boolean {
  if (!regex) {
    const needle = ignoreCase ? pattern.toLowerCase() : pattern
    return ignoreCase ? (line) => line.toLowerCase().includes(needle) : (line) => line.includes(needle)
  }
  if (pattern.length > WORKSPACE_LIMITS.regexMaxPatternChars) {
    throw new WorkspaceError(`regex is too long (max ${WORKSPACE_LIMITS.regexMaxPatternChars} chars)`)
  }
  if (/\\[1-9]|\\k<|\(\?<?[=!]/.test(pattern)) {
    throw new WorkspaceError('backreferences and lookarounds are not supported; use a simpler regex')
  }
  // No quantified groups at all: `(a|a)*`, `((a)+)*`, `(a|a){1,999}` backtrack exponentially, and
  // telling the safe ones apart is a regex-engine project. Groups without a quantifier are fine.
  if (/(?<!\\)\)\s*[*+?{]/.test(pattern)) {
    throw new WorkspaceError('quantified groups are not supported (e.g. "(ab)+"); use a simpler regex')
  }
  const unbounded = pattern.match(/(?<!\\)(?:[*+]|\{\d+,\d{3,}\}|\{\d+,\})/g)?.length ?? 0
  if (unbounded > 2) throw new WorkspaceError('too many unbounded quantifiers (max 2); use a simpler regex')
  let re: RegExp
  try {
    re = new RegExp(pattern, ignoreCase ? 'i' : '')
  } catch (error) {
    throw new WorkspaceError(`invalid regex: ${(error as Error).message}`)
  }
  const max = WORKSPACE_LIMITS.regexMaxLineChars
  return (line) => re.test(line.length > max ? line.slice(0, max) : line)
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

async function safeReaddir(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

async function readBytes(file: string, size: number): Promise<Buffer> {
  const handle = await open(file, 'r')
  try {
    const buf = Buffer.alloc(size)
    const { bytesRead } = await handle.read(buf, 0, size, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

function capOutput(text: string): string {
  if (Buffer.byteLength(text) <= WORKSPACE_LIMITS.outputMaxBytes) return text
  return `${Buffer.from(text).subarray(0, WORKSPACE_LIMITS.outputMaxBytes).toString('utf8')}\n[output truncated]`
}
