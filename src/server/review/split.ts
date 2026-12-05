import { type DiffFile, type DiffHunk, filePath, renderDiffForPrompt } from './diff'

// Splitting a large review into parts (architecture §9.3a). A diff that fits one part is reviewed
// in one pass, exactly as before; a larger one is cut into parts a human would recognise (whole
// directories, then neighbouring directories packed together), each reviewed by its own agent run.
//
// Everything here is pure and deterministic: the same files always give the same parts.

/**
 * What one agent run is given to review. squash is bring-your-own inference, so the budget is
 * sized for the smallest context window a reviewer is likely to have (128k tokens), not the
 * largest: 150,000 characters of numbered diff is ~40k tokens, which leaves a 128k model room for
 * the system prompt, the PR map, rules and — most of all — reading the checkout. Bigger windows
 * get the same parts (more room to explore); a 1M-token window does not make one pass over 30,000
 * lines a good review. 2,500 changed lines is where the character budget lands for typical code
 * (~50-60 characters per numbered line); the file cap matches the old single-pass limit.
 */
export const PART_BUDGET = { maxChangedLines: 2_500, maxChars: 150_000, maxFiles: 150 }

export type PartBudget = typeof PART_BUDGET

export interface ReviewPart {
  /** 1-based. */
  index: number
  /** Human-readable name: the directory the part covers, or a file and its line range. */
  label: string
  files: DiffFile[]
  /** Per-path note for files only partly in this part ("lines 1–2,400; the rest is in part 5"). */
  notes: Map<string, string>
  changedLines: number
  chars: number
}

interface Unit {
  files: DiffFile[]
  lines: number
  chars: number
  /** A slice of a file too big for one part: never merged with its sibling slices. */
  slice?: { path: string; first: number; last: number }
}

// +1: the newline that separates files when several are rendered together.
const weightOf = (f: DiffFile) => ({ lines: f.additions + f.deletions, chars: renderDiffForPrompt([f]).length + 1 })

function unitOf(f: DiffFile): Unit {
  const w = weightOf(f)
  return { files: [f], lines: w.lines, chars: w.chars }
}

function fits(
  a: Pick<Unit, 'files' | 'lines' | 'chars'>,
  b: Pick<Unit, 'files' | 'lines' | 'chars'>,
  budget: PartBudget,
) {
  return (
    a.lines + b.lines <= budget.maxChangedLines &&
    a.chars + b.chars <= budget.maxChars &&
    a.files.length + b.files.length <= budget.maxFiles
  )
}

const unitFits = (u: Unit, budget: PartBudget) =>
  u.lines <= budget.maxChangedLines && u.chars <= budget.maxChars && u.files.length <= budget.maxFiles

const merge = (a: Unit, b: Unit): Unit => ({
  files: [...a.files, ...b.files],
  lines: a.lines + b.lines,
  chars: a.chars + b.chars,
})

/** Plain code-unit order: the same on every machine and locale. */
const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

// ── one file bigger than a part ─────────────────────────────────────────────────────────────────

function hunkCounts(lines: DiffHunk['lines']) {
  let additions = 0
  let deletions = 0
  for (const l of lines) {
    if (l.kind === 'add') additions++
    else if (l.kind === 'del') deletions++
  }
  return { additions, deletions }
}

/** A hunk cut to `lines`, with a header that matches them. */
function subHunk(h: DiffHunk, lines: DiffHunk['lines']): DiffHunk {
  const firstOld = lines.find((l) => l.oldLine !== null)?.oldLine
  const firstNew = lines.find((l) => l.newLine !== null)?.newLine
  const oldLines = lines.filter((l) => l.oldLine !== null).length
  const newLines = lines.filter((l) => l.newLine !== null).length
  return {
    oldStart: firstOld ?? h.oldStart,
    oldLines,
    newStart: firstNew ?? h.newStart,
    newLines,
    section: h.section,
    lines,
  }
}

/** The changed-line range a slice covers, on the side that has numbers (new file first). */
function lineRange(hunks: DiffHunk[]): { first: number; last: number } {
  const nums = hunks.flatMap((h) => h.lines.map((l) => l.newLine ?? l.oldLine ?? 0)).filter((n) => n > 0)
  return { first: Math.min(...nums), last: Math.max(...nums) }
}

/**
 * Cut a file that is bigger than a part into consecutive slices that each fit: whole hunks where
 * possible, a long hunk (a big new file is one hunk) at line boundaries. Each slice is a valid
 * DiffFile of the same path, so anchors and rendering work unchanged.
 */
export function sliceFile(f: DiffFile, budget: PartBudget = PART_BUDGET): DiffFile[] {
  // Each slice gets a little under the budget, so a slice plus its header always fits.
  const maxLines = Math.max(1, Math.floor(budget.maxChangedLines * 0.95))
  const maxChars = Math.max(1, Math.floor(budget.maxChars * 0.95))
  const slices: DiffHunk[][] = []
  let current: DiffHunk[] = []
  let lines = 0
  let chars = 0
  const flush = () => {
    if (current.length) slices.push(current)
    current = []
    lines = 0
    chars = 0
  }
  const lineChars = (l: DiffHunk['lines'][number]) => l.text.length + 10
  for (const h of f.hunks) {
    // Cut on hunk boundaries where possible: a hunk that fits an empty slice starts a new one
    // rather than being split across two.
    const whole = hunkCounts(h.lines)
    const wholeLines = whole.additions + whole.deletions
    const wholeChars = 40 + h.lines.reduce((n, l) => n + lineChars(l), 0)
    if (
      current.length &&
      wholeLines <= maxLines &&
      wholeChars <= maxChars &&
      (lines + wholeLines > maxLines || chars + wholeChars > maxChars)
    )
      flush()
    let rest = h.lines
    while (rest.length) {
      // take as many lines of this hunk as still fit in the current slice
      let take = 0
      let addChars = 40
      let addLines = 0
      for (const l of rest) {
        const changed = l.kind === 'context' ? 0 : 1
        if (take > 0 && (lines + addLines + changed > maxLines || chars + addChars + lineChars(l) > maxChars)) break
        if (take === 0 && current.length && (lines + changed > maxLines || chars + addChars + lineChars(l) > maxChars))
          break
        take++
        addLines += changed
        addChars += lineChars(l)
      }
      if (take === 0) {
        flush()
        continue
      }
      const piece = take === rest.length && rest === h.lines ? h : subHunk(h, rest.slice(0, take))
      current.push(piece)
      lines += addLines
      chars += addChars
      rest = rest.slice(take)
      if (rest.length) flush()
    }
  }
  flush()
  if (slices.length <= 1) return [f]
  return slices.map((hunks) => ({ ...f, hunks, ...hunkCounts(hunks.flatMap((h) => h.lines)) }))
}

// ── grouping by directory ───────────────────────────────────────────────────────────────────────

interface DirNode {
  dirs: Map<string, DirNode>
  files: DiffFile[]
  lines: number
  chars: number
  count: number
}

const newNode = (): DirNode => ({ dirs: new Map(), files: [], lines: 0, chars: 0, count: 0 })

function allFiles(node: DirNode): DiffFile[] {
  // Files of a directory before its subdirectories, both in path order (as a file tree lists them).
  return [...node.files, ...[...node.dirs.keys()].sort(byPath).flatMap((k) => allFiles(node.dirs.get(k) as DirNode))]
}

/**
 * Greedy first-fit over units in path order, so neighbours end up together. Then, if the parts are
 * lopsided, the same pass with a smaller target that still gives as many parts evens them out (a
 * 2,600-line directory becomes 1,300 + 1,300, not 2,500 + 100).
 */
function packUnits(units: Unit[], budget: PartBudget): Unit[] {
  const firstFit = (b: PartBudget) => {
    const out: Unit[] = []
    for (const u of units) {
      const i = u.slice ? -1 : out.findIndex((g) => !g.slice && fits(g, u, b))
      if (i < 0) out.push(u)
      else out[i] = merge(out[i] as Unit, u)
    }
    return out
  }
  const packed = firstFit(budget)
  if (packed.length < 2 || units.some((u) => u.slice)) return packed
  // The smallest line target (from an even share upwards) that still needs no more parts.
  const total = units.reduce((n, u) => n + u.lines, 0)
  const even = Math.ceil(total / packed.length)
  const step = Math.max(1, Math.ceil((budget.maxChangedLines - even) / 16))
  for (let target = even; target < budget.maxChangedLines; target += step) {
    const tried = firstFit({ ...budget, maxChangedLines: target })
    if (tried.length === packed.length) return tried
  }
  return packed
}

function packNode(node: DirNode, budget: PartBudget): Unit[] {
  if (node.lines <= budget.maxChangedLines && node.chars <= budget.maxChars && node.count <= budget.maxFiles)
    return [{ files: allFiles(node), lines: node.lines, chars: node.chars }]
  const units: Unit[] = []
  for (const f of node.files) {
    const u = unitOf(f)
    if (unitFits(u, budget)) {
      units.push(u)
      continue
    }
    const slices = sliceFile(f, budget)
    for (const s of slices) {
      const r = lineRange(s.hunks)
      units.push({ ...unitOf(s), slice: { path: filePath(f), ...r } })
    }
  }
  for (const k of [...node.dirs.keys()].sort(byPath)) units.push(...packNode(node.dirs.get(k) as DirNode, budget))
  return packUnits(units, budget)
}

/** The deepest directory every path is in ('' when they share none). */
export function commonDir(paths: string[]): string {
  if (!paths.length) return ''
  const split = paths.map((p) => p.split('/').slice(0, -1))
  const first = split[0] as string[]
  let n = first.length
  for (const s of split) {
    let i = 0
    while (i < n && s[i] === first[i]) i++
    n = i
  }
  return first.slice(0, n).join('/')
}

function labelFor(u: Unit): string {
  if (u.slice) return `${u.slice.path} (lines ${u.slice.first}–${u.slice.last})`
  const paths = u.files.map(filePath)
  if (paths.length === 1) return paths[0] as string
  const common = commonDir(paths)
  // The entries directly under the shared directory that the part spans: "features/ (zones, rates)".
  const prefix = common ? `${common}/` : ''
  const children = [
    ...new Set(
      paths.map((p) => {
        const rest = p.slice(prefix.length)
        return rest.includes('/') ? `${rest.split('/')[0]}/` : rest
      }),
    ),
  ]
  const named =
    children.length <= 3 ? children.join(', ') : `${children.slice(0, 2).join(', ')} and ${children.length - 2} more`
  if (!common) return named
  // A part that is a whole directory is just that directory.
  if (children.length === 1 || paths.every((p) => !p.slice(prefix.length).includes('/'))) return prefix
  return `${prefix} (${named})`
}

/**
 * Split reviewable files into parts. One part (the whole diff) when it fits the budget, which is
 * the common case and reviewed exactly as a single pass. Otherwise parts follow the directory
 * tree: a directory that fits is one part; one that does not is split into its subdirectories and
 * files, and small neighbours are packed back together. A file bigger than a part is sliced into
 * consecutive parts of its own; nothing reviewable is ever dropped here.
 */
export function planParts(files: DiffFile[], budget: PartBudget = PART_BUDGET): ReviewPart[] {
  if (!files.length) return []
  const sorted = [...files].sort((a, b) => byPath(filePath(a), filePath(b)))
  const root = newNode()
  for (const f of sorted) {
    const w = weightOf(f)
    const dirs = filePath(f).split('/').slice(0, -1)
    let node = root
    const visit = (n: DirNode) => {
      n.lines += w.lines
      n.chars += w.chars
      n.count++
    }
    visit(node)
    for (const d of dirs) {
      let next = node.dirs.get(d)
      if (!next) {
        next = newNode()
        node.dirs.set(d, next)
      }
      node = next
      visit(node)
    }
    node.files.push(f)
  }
  const units = packNode(root, budget)
  // Parts in path order of their first file (slices of one file stay in line order).
  const ordered = units
    .map((u, i) => ({ u, i, key: filePath(u.files[0] as DiffFile) }))
    .sort((a, b) => byPath(a.key, b.key) || a.i - b.i)
    .map((x) => x.u)

  const slicesOf = new Map<string, number[]>()
  ordered.forEach((u, i) => {
    if (u.slice) slicesOf.set(u.slice.path, [...(slicesOf.get(u.slice.path) ?? []), i + 1])
  })
  return ordered.map((u, i) => {
    const notes = new Map<string, string>()
    if (u.slice) {
      const others = (slicesOf.get(u.slice.path) ?? []).filter((n) => n !== i + 1)
      notes.set(
        u.slice.path,
        `only lines ${u.slice.first}–${u.slice.last} are in this part; the rest of this file is reviewed in part${others.length === 1 ? '' : 's'} ${others.join(', ')}`,
      )
    }
    const files = [...u.files].sort((a, b) => byPath(filePath(a), filePath(b)))
    return { index: i + 1, label: labelFor(u), files, notes, changedLines: u.lines, chars: u.chars }
  })
}

/** path → the parts that review it (more than one only for a sliced file). */
export function partsByPath(parts: ReviewPart[]): Map<string, number[]> {
  const out = new Map<string, number[]>()
  for (const p of parts)
    for (const f of p.files) {
      const k = filePath(f)
      out.set(k, [...(out.get(k) ?? []), p.index])
    }
  return out
}

/**
 * Which part should be shown an open finding on `path` (to report it resolved or leave it alone):
 * the part that reviews the path, otherwise the part sharing the longest directory prefix with it
 * (its file was deleted, excluded or not touched by this push), ties to the earlier part.
 */
export function partForPath(path: string, parts: ReviewPart[], owners = partsByPath(parts)): number {
  const own = owners.get(path)
  if (own?.length) return own[0] as number
  const segs = path.split('/')
  let best = parts[0]?.index ?? 1
  let bestLen = -1
  for (const p of parts) {
    for (const f of p.files) {
      const other = filePath(f).split('/')
      let n = 0
      while (n < segs.length - 1 && n < other.length - 1 && segs[n] === other[n]) n++
      if (n > bestLen) {
        bestLen = n
        best = p.index
      }
    }
  }
  return best
}
