import { closeSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { MAX_RULE_FILE_BYTES } from '@/lib/rule-limits'
import { stripFrontmatter } from './text'

// Rule files in the checkout (architecture §9). The checkout is attacker-controlled (it is the PR
// head), so every read is confined to the checkout root after resolving symlinks, only regular
// files are read, and reads are bounded.

/** File conventions, in the order they are applied within one directory. */
export const RULE_FILE_NAMES = ['.squash/rules.md', '.cursor/BUGBOT.md'] as const

/** Never read more than this many bytes of one rule file (≥ 4 bytes per char × the per-rule cap). */
export { MAX_RULE_FILE_BYTES }

/** Upper bound on directories probed for one review (protects against enormous diffs). */
export const MAX_RULE_DIRS = 2000

export interface RuleFile {
  /** Repo-relative path of the file, e.g. `services/api/.cursor/BUGBOT.md`. */
  path: string
  /** Repo-relative directory the file governs (`''` for the root). */
  dir: string
  /** Content with frontmatter stripped and trimmed. */
  content: string
  /** True when the file was larger than `MAX_RULE_FILE_BYTES` and only the start was read. */
  partial: boolean
}

export interface RuleFileSkip {
  path: string
  reason: 'outside_checkout' | 'not_a_file' | 'unreadable'
}

/**
 * Normalize a changed path from the diff to a safe repo-relative posix path, or null if it is
 * absolute, escapes the root, or is otherwise odd.
 */
export function safeRelativePath(p: string): string | null {
  if (!p || p.includes('\0') || p.includes('\\')) return null
  if (p.startsWith('/')) return null
  const norm = path.posix.normalize(p)
  if (norm === '.' || norm.startsWith('../') || norm === '..') return null
  return norm.replace(/\/+$/, '')
}

/**
 * Directories whose rule files apply to the changed paths: the root, then every ancestor directory
 * of every changed file. Sorted root first, then by depth, then alphabetically — the order rule
 * files are applied in (general → specific).
 */
export function ruleDirectories(changedPaths: readonly string[]): string[] {
  const dirs = new Set<string>([''])
  for (const raw of changedPaths) {
    const p = safeRelativePath(raw)
    if (!p) continue
    const parts = p.split('/').slice(0, -1)
    for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
    if (dirs.size >= MAX_RULE_DIRS) break
  }
  return [...dirs].sort(compareDirs).slice(0, MAX_RULE_DIRS)
}

function depth(dir: string): number {
  return dir === '' ? 0 : dir.split('/').length
}

function compareDirs(a: string, b: string): number {
  return depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0)
}

/** Read one file confined to `rootReal`. Returns null when it does not exist. */
function readConfined(
  rootReal: string,
  relPath: string,
): { content: string; partial: boolean } | { skip: RuleFileSkip['reason'] } | null {
  const abs = path.join(rootReal, relPath)
  let real: string
  try {
    real = realpathSync(abs)
  } catch {
    return null // missing (or a dangling symlink): nothing to read
  }
  if (real !== rootReal && !real.startsWith(rootReal + path.sep)) return { skip: 'outside_checkout' }
  let fd: number | undefined
  try {
    const st = statSync(real)
    if (!st.isFile()) return { skip: 'not_a_file' }
    fd = openSync(real, 'r')
    const size = Math.min(st.size, MAX_RULE_FILE_BYTES)
    const buf = Buffer.alloc(size)
    let read = 0
    while (read < size) {
      const n = readSync(fd, buf, read, size - read, read)
      if (n === 0) break
      read += n
    }
    // A partial read may cut a multi-byte character; the decoder replaces it with U+FFFD.
    return { content: buf.subarray(0, read).toString('utf8'), partial: st.size > MAX_RULE_FILE_BYTES }
  } catch {
    return { skip: 'unreadable' }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * Find and read the rule files that apply to `changedPaths` inside the checkout at `rootDir`.
 * Order: directories root → deepest (see `ruleDirectories`), and within a directory
 * `.squash/rules.md` before `.cursor/BUGBOT.md`. Empty files (after frontmatter) are skipped.
 */
export function discoverRuleFiles(
  rootDir: string,
  changedPaths: readonly string[],
): { files: RuleFile[]; skipped: RuleFileSkip[] } {
  const files: RuleFile[] = []
  const skipped: RuleFileSkip[] = []
  let rootReal: string
  try {
    rootReal = realpathSync(rootDir)
  } catch {
    return { files, skipped }
  }
  for (const dir of ruleDirectories(changedPaths)) {
    for (const name of RULE_FILE_NAMES) {
      const rel = dir ? `${dir}/${name}` : name
      const result = readConfined(rootReal, rel)
      if (!result) continue
      if ('skip' in result) {
        skipped.push({ path: rel, reason: result.skip })
        continue
      }
      const content = stripFrontmatter(result.content)
      if (!content) continue
      files.push({ path: rel, dir, content, partial: result.partial })
    }
  }
  return { files, skipped }
}
