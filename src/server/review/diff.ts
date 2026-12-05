import type { FindingSide } from '@/lib/enums'
import { GitOutputTooLargeError, git, isSha } from './git'
import type { Workspace } from './workspace'

// Diffs (architecture §9.3).
//
// Two different diffs matter and must not be confused:
//   - the PR diff, merge-base(base, head)..head — what GitHub shows under "Files changed". Inline
//     review comments are only accepted on lines inside ITS hunks; one bad anchor and GitHub rejects
//     the whole review with a 422. `AnchorIndex` is built from this diff, always.
//   - the model-facing diff: the PR diff in full mode, or lastReviewedSha..head (restricted to the
//     regions the PR actually changes) in incremental mode.

// ── parsed structure ────────────────────────────────────────────────────────────────────────────

export type DiffLineKind = 'add' | 'del' | 'context'

export interface DiffLine {
  kind: DiffLineKind
  /** Line number in the old file (del + context). */
  oldLine: number | null
  /** Line number in the new file (add + context). */
  newLine: number | null
  /** Content without the leading marker. A CRLF file keeps its trailing `\r`. */
  text: string
  /** Followed by `\ No newline at end of file`. */
  noNewlineAtEof?: boolean
}

export interface DiffHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  /** Text after the second `@@` (function context), may be empty. */
  section: string
  lines: DiffLine[]
}

export type FileStatus = 'added' | 'deleted' | 'modified' | 'renamed' | 'copied'

export interface DiffFile {
  /** Null for added files. */
  oldPath: string | null
  /** Null for deleted files. */
  newPath: string | null
  status: FileStatus
  binary: boolean
  hunks: DiffHunk[]
  additions: number
  deletions: number
}

/** The path GitHub uses for review comments on this file (the new path, or the old one if deleted). */
export function filePath(f: DiffFile): string {
  return (f.newPath ?? f.oldPath) as string
}

// ── parser ──────────────────────────────────────────────────────────────────────────────────────

const C_ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', a: '\x07' }

/** Decode git's C-style quoted path (`"a/caf\303\251.txt"`). Unquoted input is returned as is. */
export function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) return raw
  const body = raw.slice(1, -1)
  const bytes: number[] = []
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] as string
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'))
      continue
    }
    const next = body[i + 1] ?? ''
    if (/[0-7]/.test(next)) {
      const oct = body.slice(i + 1, i + 4)
      bytes.push(Number.parseInt(oct, 8))
      i += 3
    } else {
      bytes.push(...Buffer.from(C_ESCAPES[next] ?? next, 'utf8'))
      i += 1
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

function stripPrefix(p: string, prefix: 'a/' | 'b/'): string {
  return p.startsWith(prefix) ? p.slice(2) : p
}

/** `--- a/x` / `+++ b/x` path (possibly quoted, possibly /dev/null, possibly with a trailing tab). */
function headerPath(rest: string, prefix: 'a/' | 'b/'): string | null {
  let value = rest
  if (!value.startsWith('"')) {
    const tab = value.indexOf('\t')
    if (tab >= 0) value = value.slice(0, tab)
  }
  value = unquoteGitPath(value.trimEnd())
  if (value === '/dev/null') return null
  return stripPrefix(value, prefix)
}

/** Fallback for headers without ---/+++ (pure renames, mode changes, binaries): `diff --git a/X b/X`. */
function pathsFromDiffGitLine(rest: string): { a: string; b: string } | null {
  if (rest.startsWith('"')) {
    const m = rest.match(/^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*"|\S.*)$/)
    if (!m) return null
    return {
      a: stripPrefix(unquoteGitPath(m[1] as string), 'a/'),
      b: stripPrefix(unquoteGitPath(m[2] as string), 'b/'),
    }
  }
  // Unquoted and ambiguous when paths contain spaces; the symmetric case (same path) is exact.
  if (rest.startsWith('a/') && (rest.length - 5) % 2 === 0) {
    const half = (rest.length - 5) / 2
    const a = rest.slice(2, 2 + half)
    const b = rest.slice(2 + half + 3)
    if (rest.slice(2 + half, 2 + half + 3) === ' b/' && a === b) return { a, b }
  }
  const idx = rest.indexOf(' b/')
  if (idx < 0) return null
  return { a: stripPrefix(rest.slice(0, idx), 'a/'), b: rest.slice(idx + 3) }
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/

export function parseUnifiedDiff(text: string): DiffFile[] {
  const files: DiffFile[] = []
  const lines = text.split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()

  let file: DiffFile | null = null
  let hunk: DiffHunk | null = null
  let oldLeft = 0
  let newLeft = 0
  let oldNo = 0
  let newNo = 0
  let gitLinePaths: { a: string; b: string } | null = null
  let sawMinus = false
  let sawPlus = false

  const finishFile = () => {
    if (!file) return
    if (!sawMinus && !sawPlus && gitLinePaths) {
      if (file.status !== 'added' && file.oldPath === null) file.oldPath = gitLinePaths.a
      if (file.status !== 'deleted' && file.newPath === null) file.newPath = gitLinePaths.b
    }
    if (file.status === 'added') file.oldPath = null
    if (file.status === 'deleted') file.newPath = null
    if (file.newPath === null && file.oldPath === null) return
    files.push(file)
  }

  for (const line of lines) {
    if (hunk && file && (oldLeft > 0 || newLeft > 0)) {
      const marker = line[0]
      const body = line.slice(1)
      if (marker === '+') {
        hunk.lines.push({ kind: 'add', oldLine: null, newLine: newNo++, text: body })
        newLeft--
        file.additions++
        continue
      }
      if (marker === '-') {
        hunk.lines.push({ kind: 'del', oldLine: oldNo++, newLine: null, text: body })
        oldLeft--
        file.deletions++
        continue
      }
      if (marker === ' ' || line === '') {
        hunk.lines.push({ kind: 'context', oldLine: oldNo++, newLine: newNo++, text: body })
        oldLeft--
        newLeft--
        continue
      }
      if (marker === '\\') {
        const last = hunk.lines[hunk.lines.length - 1]
        if (last) last.noNewlineAtEof = true
        continue
      }
      // Malformed/truncated hunk: fall through and treat the line as a header.
      hunk = null
    }
    if (line.startsWith('\\') && hunk) {
      const last = hunk.lines[hunk.lines.length - 1]
      if (last) last.noNewlineAtEof = true
      continue
    }

    if (line.startsWith('diff --git ')) {
      finishFile()
      hunk = null
      gitLinePaths = pathsFromDiffGitLine(line.slice('diff --git '.length))
      sawMinus = false
      sawPlus = false
      file = { oldPath: null, newPath: null, status: 'modified', binary: false, hunks: [], additions: 0, deletions: 0 }
      continue
    }
    if (!file) continue

    const m = HUNK_RE.exec(line)
    if (m) {
      hunk = {
        oldStart: Number(m[1]),
        oldLines: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newLines: m[4] === undefined ? 1 : Number(m[4]),
        section: m[5] ?? '',
        lines: [],
      }
      oldLeft = hunk.oldLines
      newLeft = hunk.newLines
      oldNo = hunk.oldStart
      newNo = hunk.newStart
      file.hunks.push(hunk)
      continue
    }
    if (line.startsWith('--- ')) {
      sawMinus = true
      const p = headerPath(line.slice(4), 'a/')
      if (p === null) file.status = 'added'
      else file.oldPath = p
      continue
    }
    if (line.startsWith('+++ ')) {
      sawPlus = true
      const p = headerPath(line.slice(4), 'b/')
      if (p === null) file.status = 'deleted'
      else file.newPath = p
      continue
    }
    if (line.startsWith('new file mode')) file.status = 'added'
    else if (line.startsWith('deleted file mode')) file.status = 'deleted'
    else if (line.startsWith('rename from ')) {
      file.status = 'renamed'
      file.oldPath = unquoteGitPath(line.slice('rename from '.length))
    } else if (line.startsWith('rename to ')) {
      file.status = 'renamed'
      file.newPath = unquoteGitPath(line.slice('rename to '.length))
    } else if (line.startsWith('copy from ')) {
      file.status = 'copied'
      file.oldPath = unquoteGitPath(line.slice('copy from '.length))
    } else if (line.startsWith('copy to ')) {
      file.status = 'copied'
      file.newPath = unquoteGitPath(line.slice('copy to '.length))
    } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') file.binary = true
  }
  finishFile()
  return files
}

// ── anchors ─────────────────────────────────────────────────────────────────────────────────────

export interface Anchor {
  path: string
  side: FindingSide
  line: number
  startLine?: number | null
}

interface FileAnchors {
  file: DiffFile
  /** line number → index of the hunk that contains it, per side */
  right: Map<number, number>
  left: Map<number, number>
}

/** How far (in lines) a model-reported anchor may be moved to land inside a hunk. */
export const MAX_SNAP_DISTANCE = 3

/**
 * Answers "can GitHub take an inline comment at (path, side, line[, startLine])?" for the PR diff.
 * RIGHT lines are added + context lines (new-file numbering); LEFT lines are deleted + context lines
 * (old-file numbering). A multi-line range must lie within one hunk on one side.
 */
export class AnchorIndex {
  private readonly byPath = new Map<string, FileAnchors>()
  private readonly renamedFrom = new Map<string, string>()

  constructor(files: DiffFile[]) {
    for (const file of files) {
      if (file.binary) continue
      const entry: FileAnchors = { file, right: new Map(), left: new Map() }
      file.hunks.forEach((h, i) => {
        for (const l of h.lines) {
          if (l.newLine !== null) entry.right.set(l.newLine, i)
          if (l.oldLine !== null) entry.left.set(l.oldLine, i)
        }
      })
      const p = filePath(file)
      this.byPath.set(p, entry)
      if (file.oldPath && file.newPath && file.oldPath !== file.newPath)
        this.renamedFrom.set(file.oldPath, file.newPath)
    }
  }

  /** Normalise a model-supplied path: strip `./`, `a/`, `b/`, leading `/`; map a rename's old path. */
  resolvePath(raw: string): string | null {
    let p = raw.trim().replace(/\\/g, '/')
    while (p.startsWith('./')) p = p.slice(2)
    p = p.replace(/^\/+/, '')
    const candidates = [p]
    if (p.startsWith('a/') || p.startsWith('b/')) candidates.push(p.slice(2))
    for (const c of candidates) {
      if (this.byPath.has(c)) return c
      const renamed = this.renamedFrom.get(c)
      if (renamed) return renamed
    }
    return null
  }

  has(path: string): boolean {
    return this.byPath.has(path)
  }

  isCommentable(a: Anchor): boolean {
    const entry = this.byPath.get(a.path)
    if (!entry) return false
    const map = a.side === 'RIGHT' ? entry.right : entry.left
    const hunk = map.get(a.line)
    if (hunk === undefined) return false
    if (a.startLine == null || a.startLine === a.line) return true
    if (a.startLine > a.line) return false
    return map.get(a.startLine) === hunk
  }

  /** The text of a line on a side, if it is in the diff. */
  lineText(path: string, side: FindingSide, line: number): string | null {
    const entry = this.byPath.get(path)
    if (!entry) return null
    const map = side === 'RIGHT' ? entry.right : entry.left
    const hunkIdx = map.get(line)
    if (hunkIdx === undefined) return null
    const hunk = entry.file.hunks[hunkIdx] as DiffHunk
    const found = hunk.lines.find((l) => (side === 'RIGHT' ? l.newLine === line : l.oldLine === line))
    return found ? found.text : null
  }

  /** Lines startLine..line on a side, or null if the range is not commentable. */
  rangeText(a: Anchor): string[] | null {
    if (!this.isCommentable(a)) return null
    const out: string[] = []
    for (let n = a.startLine ?? a.line; n <= a.line; n++) {
      const t = this.lineText(a.path, a.side, n)
      if (t === null) return null
      out.push(t)
    }
    return out
  }

  /**
   * Turn a model-supplied anchor into one GitHub will accept, or null (→ the finding goes in the
   * review body). Never switches sides. Moves `line` at most MAX_SNAP_DISTANCE lines, staying in the
   * file; a range that crosses a hunk boundary is shrunk to the part around `line`.
   */
  snap(raw: Anchor): { anchor: Anchor; exact: boolean } | null {
    const path = this.resolvePath(raw.path)
    if (!path) return null
    const side = raw.side
    const startLine = raw.startLine != null && raw.startLine < raw.line ? raw.startLine : null
    const exact: Anchor = { path, side, line: raw.line, startLine }
    if (this.isCommentable(exact))
      return { anchor: exact, exact: path === raw.path && startLine === (raw.startLine ?? null) }

    const entry = this.byPath.get(path) as FileAnchors
    const map = side === 'RIGHT' ? entry.right : entry.left

    // The end line is fine but the range crosses hunks: keep the commentable tail of the range.
    if (map.has(raw.line)) {
      const hunk = map.get(raw.line)
      let s = raw.line
      while (startLine !== null && s - 1 >= startLine && map.get(s - 1) === hunk) s--
      return { anchor: { path, side, line: raw.line, startLine: s < raw.line ? s : null }, exact: false }
    }
    // The range has a commentable part: end it at the last commentable line inside it.
    if (startLine !== null) {
      for (let n = raw.line - 1; n >= startLine; n--) {
        if (!map.has(n)) continue
        const hunk = map.get(n)
        let s = n
        while (s - 1 >= startLine && map.get(s - 1) === hunk) s--
        return { anchor: { path, side, line: n, startLine: s < n ? s : null }, exact: false }
      }
    }
    // Nearest commentable line within the snap distance (ties go to the earlier line).
    for (let d = 1; d <= MAX_SNAP_DISTANCE; d++) {
      for (const n of [raw.line - d, raw.line + d]) {
        if (n > 0 && map.has(n)) return { anchor: { path, side, line: n, startLine: null }, exact: false }
      }
    }
    return null
  }
}

// ── exclusions ──────────────────────────────────────────────────────────────────────────────────

export type ExclusionReason = 'lockfile' | 'generated' | 'vendored' | 'binary' | 'too_large' | 'deleted'

const LOCKFILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'deno.lock',
  'cargo.lock',
  'gemfile.lock',
  'poetry.lock',
  'pipfile.lock',
  'uv.lock',
  'pdm.lock',
  'composer.lock',
  'go.sum',
  'go.work.sum',
  'flake.lock',
  'mix.lock',
  'pubspec.lock',
  'podfile.lock',
  'packages.lock.json',
  'paket.lock',
  'gradle.lockfile',
  'package.resolved',
  'cartfile.resolved',
])

const VENDORED_RE = /(^|\/)(node_modules|vendor|vendored|third_party|third-party|bower_components|\.yarn)\//
const GENERATED_RE = [
  /\.min\.(js|css|mjs)$/,
  /\.(js|css|mjs)\.map$/,
  /\.pb\.(go|cc|h|swift)$/,
  /\.pb\.gw\.go$/,
  /_pb2(_grpc)?\.pyi?$/,
  /_pb\.(js|ts|d\.ts)$/,
  /\.generated\.[a-z]+$/,
  // TanStack Router's routeTree.gen.ts, gqlgen/ent `*.gen.go`, …
  /\.gen\.[a-z]+$/,
  /\.g\.dart$/,
  /\.freezed\.dart$/,
  /(^|\/)__generated__\//,
  /(^|\/)generated\//,
  /(^|\/)__snapshots__\//,
  /\.snap$/,
  /(^|\/)dist\//,
  /\.designer\.cs$/,
  /(^|\/)\.pnp\.(c?js|loader\.mjs)$/,
]
const GENERATED_MARKER_RE =
  /@generated|\bDO NOT EDIT\b|^\s*(\/\/|#|\/\*)\s*Code generated .* DO NOT EDIT|\bfile (?:was|is|has been) (?:automatically |auto-?)generated\b|\bauto-?generated file\b/i

/** Path-based exclusion (lockfiles, vendored and generated files). */
export function excludedByPath(path: string): ExclusionReason | null {
  const base = (path.split('/').pop() ?? path).toLowerCase()
  if (LOCKFILES.has(base) || base.endsWith('.lock')) return 'lockfile'
  if (VENDORED_RE.test(path)) return 'vendored'
  if (GENERATED_RE.some((re) => re.test(path))) return 'generated'
  return null
}

/**
 * Content-based: a generated-file banner in the first lines. For an added file any of its first
 * lines count (as before); for a modified or renamed file only lines that already existed at the
 * merge base (context or deleted lines near the top), so a PR cannot hide a hand-written file by
 * adding a banner to it.
 */
export function hasGeneratedMarker(file: DiffFile): boolean {
  if (file.status === 'deleted') return false
  const first = file.hunks[0]
  if (!first) return false
  if (file.status === 'added') return first.lines.slice(0, 5).some((l) => GENERATED_MARKER_RE.test(l.text))
  return first.lines.some(
    (l) => l.kind !== 'add' && l.oldLine !== null && l.oldLine <= 5 && GENERATED_MARKER_RE.test(l.text),
  )
}

// ── limits ──────────────────────────────────────────────────────────────────────────────────────

export const DIFF_LIMITS = {
  /**
   * A single file with more changed lines than this is left out (listed as too large). Far above
   * what anyone writes by hand in one PR; a file bigger than one review part is reviewed in
   * several (review/split.ts), so this only catches data dumps and generated code without a banner.
   */
  maxFileChangedLines: 10_000,
  /** The same for data-like formats (JSON, CSV, SVG, SQL, YAML…): large changes there are data. */
  maxDataFileChangedLines: 1_500,
  /**
   * Raw `git diff` output squash will hold in memory (parsing costs ~60× this). Files over the
   * per-file limits are left out of the diff before it is read, so only long lines or very many
   * mid-sized files reach this; above it the review is skipped as too large. How much squash is
   * willing to review is a separate, configurable limit (review/ceiling.ts).
   */
  maxDiffBytes: 16 * 1024 * 1024,
}

const DATA_FILE_RE = /\.(json|jsonl|ndjson|geojson|csv|tsv|svg|xml|sql|ya?ml|toml|txt|log)$/i

/** The per-file changed-line limit for a path. */
export function fileLineLimit(path: string): number {
  return DATA_FILE_RE.test(path) ? DIFF_LIMITS.maxDataFileChangedLines : DIFF_LIMITS.maxFileChangedLines
}

// ── computing the diffs for a review ────────────────────────────────────────────────────────────

const DIFF_ARGS = [
  'diff',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '-M',
  '-U3',
  '--src-prefix=a/',
  '--dst-prefix=b/',
]

export interface ReviewDiff {
  mode: 'full' | 'incremental'
  /** Incremental was enabled and possible in principle but the last reviewed commit was unusable. */
  fellBackToFull: boolean
  mergeBaseSha: string
  /** Base of the model-facing diff: the merge base (full) or the last reviewed commit (incremental). */
  fromSha: string
  headSha: string
  /** Model-facing, reviewable files. */
  files: DiffFile[]
  /**
   * The whole PR's reviewable files (the PR diff after exclusions), whatever the mode: what a full
   * review would read. Large-PR decisions are about the PR, not the latest push (review/large.ts).
   */
  prFiles: DiffFile[]
  /** Everything in the PR diff that the model does not see, with why. */
  excluded: Array<{ path: string; reason: ExclusionReason }>
  /** Built from the full PR diff: what GitHub will accept inline comments on. */
  index: AnchorIndex
  /** Every path the PR touches (for rule lookup). */
  changedPaths: string[]
  stats: { files: number; additions: number; deletions: number }
  /** Set when the diff could not even be read (over `maxDiffBytes`); the review is skipped. */
  tooLarge: string | null
}

function rangesOverlap(aStart: number, aLen: number, bStart: number, bLen: number): boolean {
  const aEnd = aStart + Math.max(aLen, 1) - 1
  const bEnd = bStart + Math.max(bLen, 1) - 1
  return aStart <= bEnd && bStart <= aEnd
}

/**
 * Keep only the incremental hunks that touch regions the PR itself changes. After "merge main into
 * the branch", lastReviewed..head also contains main's changes; those fall outside the PR diff's
 * hunks and are dropped here.
 */
export function restrictToPrRegions(incremental: DiffFile[], full: DiffFile[]): DiffFile[] {
  const fullByPath = new Map(full.map((f) => [filePath(f), f]))
  const out: DiffFile[] = []
  for (const f of incremental) {
    const pr = fullByPath.get(filePath(f))
    if (!pr) continue
    if (f.status === 'deleted' || pr.status === 'added' || pr.binary) {
      out.push(f)
      continue
    }
    const hunks = f.hunks.filter((h) =>
      pr.hunks.some((p) => rangesOverlap(h.newStart, h.newLines, p.newStart, p.newLines)),
    )
    if (!hunks.length) continue
    let additions = 0
    let deletions = 0
    for (const h of hunks)
      for (const l of h.lines) {
        if (l.kind === 'add') additions++
        else if (l.kind === 'del') deletions++
      }
    out.push({ ...f, hunks, additions, deletions })
  }
  return out
}

async function linguistExclusions(
  ws: Workspace,
  paths: string[],
  sourceSha: string,
): Promise<Map<string, ExclusionReason>> {
  const out = new Map<string, ExclusionReason>()
  if (!paths.length) return out
  // check-attr only reads .gitattributes; nothing is executed. The attributes come from the merge
  // base (`--source`), never from the PR: otherwise a PR adding `* linguist-generated` hides every
  // change it makes from the reviewer and gets a green check. A git without `--source` (< 2.40)
  // fails here and nothing is excluded by attributes, which errs on the side of reviewing.
  const r = await git(
    ['check-attr', '-z', '--stdin', `--source=${sourceSha}`, 'linguist-generated', 'linguist-vendored'],
    {
      cwd: ws.dir,
      stdin: `${paths.join('\0')}\0`,
      okCodes: [1, 128],
    },
  ).catch(() => null)
  if (r?.exitCode !== 0) return out
  const parts = r.stdout.split('\0')
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const [p, attr, value] = [parts[i] as string, parts[i + 1], parts[i + 2]]
    if (value !== 'set' && value !== 'true') continue
    out.set(p, attr === 'linguist-vendored' ? 'vendored' : 'generated')
  }
  return out
}

export async function computeReviewDiff(
  ws: Workspace,
  args: { lastReviewedSha: string | null; incremental: boolean; signal?: AbortSignal },
): Promise<ReviewDiff> {
  const headSha = ws.headSha
  const mb = await ws.git(['merge-base', ws.baseTipSha, headSha], { okCodes: [1], signal: args.signal })
  // Unrelated histories (rare): diff against the base tip, which is what GitHub does too.
  const mergeBaseSha = mb.exitCode === 0 ? mb.stdout.trim() : ws.baseTipSha

  // Files too large to review are known from --numstat (one short line per file) and left out of the
  // full diff, so a PR adding a 100 MB file never gets read into memory and parsed.
  let oversized: string[]
  let fullText: string
  try {
    oversized = await oversizedFiles(ws, mergeBaseSha, headSha, args.signal)
    fullText = (
      await ws.git([...DIFF_ARGS, mergeBaseSha, headSha, '--', ...oversized.map((p) => `:(exclude,literal)${p}`)], {
        signal: args.signal,
        maxStdoutBytes: DIFF_LIMITS.maxDiffBytes,
      })
    ).stdout
  } catch (error) {
    if (!(error instanceof GitOutputTooLargeError)) throw error
    return tooLargeDiff({ mergeBaseSha, headSha }, `the diff is over ${DIFF_LIMITS.maxDiffBytes / 1024 / 1024} MB`)
  }
  const fullFiles = parseUnifiedDiff(fullText)
  const index = new AnchorIndex(fullFiles)

  const linguist = await linguistExclusions(
    ws,
    fullFiles.map((f) => filePath(f)),
    mergeBaseSha,
  )
  const excluded: ReviewDiff['excluded'] = oversized.map((path) => ({ path, reason: 'too_large' as const }))
  const reviewable: DiffFile[] = []
  for (const f of fullFiles) {
    const p = filePath(f)
    const reason: ExclusionReason | null = f.binary
      ? 'binary'
      : (excludedByPath(p) ??
        linguist.get(p) ??
        (hasGeneratedMarker(f) ? 'generated' : null) ??
        (f.status === 'deleted' ? 'deleted' : null) ??
        (f.additions + f.deletions > fileLineLimit(p) ? 'too_large' : null))
    if (reason) excluded.push({ path: p, reason })
    else if (f.hunks.length) reviewable.push(f)
  }

  let mode: ReviewDiff['mode'] = 'full'
  let fellBackToFull = false
  let fromSha = mergeBaseSha
  let files = reviewable
  const last = args.lastReviewedSha
  if (args.incremental && isSha(last) && last !== headSha) {
    const exists = (await ws.git(['cat-file', '-e', `${last}^{commit}`], { okCodes: [1, 128] })).exitCode === 0
    const ancestor =
      exists && (await ws.git(['merge-base', '--is-ancestor', last, headSha], { okCodes: [1, 128] })).exitCode === 0
    if (ancestor) {
      mode = 'incremental'
      fromSha = last
      const paths = reviewable.map((f) => filePath(f))
      const incText = paths.length
        ? (
            await ws.git([...DIFF_ARGS, last, headSha, '--', ...paths.map((p) => `:(literal)${p}`)], {
              signal: args.signal,
              // a subset of the full diff, which already fitted
              maxStdoutBytes: DIFF_LIMITS.maxDiffBytes,
            })
          ).stdout
        : ''
      files = restrictToPrRegions(parseUnifiedDiff(incText), reviewable)
    } else fellBackToFull = true
  }

  const stats = {
    files: files.length,
    additions: files.reduce((n, f) => n + f.additions, 0),
    deletions: files.reduce((n, f) => n + f.deletions, 0),
  }
  return {
    mode,
    fellBackToFull,
    mergeBaseSha,
    fromSha,
    headSha,
    files,
    prFiles: reviewable,
    excluded,
    index,
    changedPaths: [...fullFiles.map((f) => filePath(f)), ...oversized],
    stats,
    tooLarge: null,
  }
}

/** More files than this over the per-file limit: skip the review instead of building a huge pathspec. */
const MAX_OVERSIZED_FILES = 500

/** Paths whose changed-line count (from --numstat) is over `maxFileChangedLines`. Binary files count 0. */
async function oversizedFiles(ws: Workspace, from: string, to: string, signal?: AbortSignal): Promise<string[]> {
  const r = await ws.git(
    ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '-M', '--numstat', '-z', from, to, '--'],
    {
      signal,
      maxStdoutBytes: DIFF_LIMITS.maxDiffBytes,
    },
  )
  // -z records: "<add>\t<del>\t<path>\0" or, for renames/copies, "<add>\t<del>\t\0<old>\0<new>\0".
  const parts = r.stdout.split('\0')
  const out: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(parts[i] as string)
    if (!m) continue
    let path = m[3] as string
    if (path === '') {
      path = parts[i + 2] ?? ''
      i += 2
    }
    const lines = (m[1] === '-' ? 0 : Number(m[1])) + (m[2] === '-' ? 0 : Number(m[2]))
    if (path && lines > fileLineLimit(path)) out.push(path)
  }
  if (out.length > MAX_OVERSIZED_FILES) throw new GitOutputTooLargeError(DIFF_LIMITS.maxDiffBytes)
  return out
}

function tooLargeDiff(shas: { mergeBaseSha: string; headSha: string }, reason: string): ReviewDiff {
  return {
    mode: 'full',
    fellBackToFull: false,
    mergeBaseSha: shas.mergeBaseSha,
    fromSha: shas.mergeBaseSha,
    headSha: shas.headSha,
    files: [],
    prFiles: [],
    excluded: [],
    index: new AnchorIndex([]),
    changedPaths: [],
    stats: { files: 0, additions: 0, deletions: 0 },
    tooLarge: reason,
  }
}

// ── rendering for the prompt ────────────────────────────────────────────────────────────────────

const STATUS_LABEL: Record<FileStatus, string> = {
  added: 'added',
  deleted: 'deleted',
  modified: 'modified',
  renamed: 'renamed',
  copied: 'copied',
}

/**
 * The diff as the model sees it: each line carries its old/new line number so the model can
 * anchor findings without counting. `R` lines are the new file (side RIGHT), `L` the old (LEFT).
 */
export function renderDiffForPrompt(files: DiffFile[], notes?: ReadonlyMap<string, string>): string {
  const out: string[] = []
  for (const f of files) {
    const p = filePath(f)
    const from = f.status === 'renamed' || f.status === 'copied' ? ` (${STATUS_LABEL[f.status]} from ${f.oldPath})` : ''
    const note = notes?.get(p)
    out.push(`### ${p} [${STATUS_LABEL[f.status]}]${from}${note ? ` (${note})` : ''}`)
    for (const h of f.hunks) {
      out.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@${h.section ? ` ${h.section}` : ''}`)
      for (const l of h.lines) {
        const text = l.text.endsWith('\r') ? l.text.slice(0, -1) : l.text
        const eof = l.noNewlineAtEof ? '  ⏎ (no newline at end of file)' : ''
        if (l.kind === 'add') out.push(`R${String(l.newLine).padStart(5)} + ${text}${eof}`)
        else if (l.kind === 'del') out.push(`L${String(l.oldLine).padStart(5)} - ${text}${eof}`)
        else out.push(`R${String(l.newLine).padStart(5)}   ${text}${eof}`)
      }
    }
    out.push('')
  }
  return out.join('\n')
}
