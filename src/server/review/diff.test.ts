import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync } from 'node:fs'
import {
  AnchorIndex,
  type DiffFile,
  excludedByPath,
  filePath,
  hasGeneratedMarker,
  parseUnifiedDiff,
  renderDiffForPrompt,
  restrictToPrRegions,
  unquoteGitPath,
} from './diff'
import { GitFixture, sh } from './testing/git-fixture'

const byPath = (files: DiffFile[], p: string) => files.find((f) => filePath(f) === p) as DiffFile

describe('parseUnifiedDiff (literal fixtures)', () => {
  test('multi-hunk modification with exact line numbers', () => {
    const files = parseUnifiedDiff(
      [
        'diff --git a/src/a.ts b/src/a.ts',
        'index 111..222 100644',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1,4 +1,5 @@ export function a() {',
        ' one',
        '-two',
        '+TWO',
        '+two-and-a-half',
        ' three',
        ' four',
        '@@ -20,3 +21,2 @@',
        ' twenty',
        '-twenty-one',
        ' twenty-two',
        '',
      ].join('\n'),
    )
    expect(files).toHaveLength(1)
    const f = files[0] as DiffFile
    expect(f).toMatchObject({
      oldPath: 'src/a.ts',
      newPath: 'src/a.ts',
      status: 'modified',
      additions: 2,
      deletions: 2,
    })
    expect(f.hunks).toHaveLength(2)
    expect(f.hunks[0]?.section).toBe('export function a() {')
    expect(f.hunks[0]?.lines.map((l) => [l.kind, l.oldLine, l.newLine])).toEqual([
      ['context', 1, 1],
      ['del', 2, null],
      ['add', null, 2],
      ['add', null, 3],
      ['context', 3, 4],
      ['context', 4, 5],
    ])
    expect(f.hunks[1]?.lines.map((l) => [l.kind, l.oldLine, l.newLine])).toEqual([
      ['context', 20, 21],
      ['del', 21, null],
      ['context', 22, 22],
    ])
  })

  test('omitted hunk counts default to 1; empty context lines survive', () => {
    const files = parseUnifiedDiff(
      [
        'diff --git a/x b/x',
        '--- a/x',
        '+++ b/x',
        '@@ -3 +3 @@',
        '-a',
        '+b',
        '@@ -10,3 +10,3 @@',
        ' p',
        '',
        '-q',
        '+r',
        '',
      ].join('\n'),
    )
    const h = files[0]?.hunks ?? []
    expect(h[0]).toMatchObject({ oldStart: 3, oldLines: 1, newStart: 3, newLines: 1 })
    expect(h[1]?.lines.map((l) => [l.kind, l.oldLine, l.newLine, l.text])).toEqual([
      ['context', 10, 10, 'p'],
      ['context', 11, 11, ''],
      ['del', 12, null, 'q'],
      ['add', null, 12, 'r'],
    ])
  })

  test('a line that looks like a header inside a hunk is content', () => {
    const files = parseUnifiedDiff(
      ['diff --git a/x.md b/x.md', '--- a/x.md', '+++ b/x.md', '@@ -1,1 +1,2 @@', ' a', '+--- b/not-a-header', ''].join(
        '\n',
      ),
    )
    expect(files).toHaveLength(1)
    expect(files[0]?.hunks[0]?.lines[1]).toMatchObject({ kind: 'add', text: '--- b/not-a-header', newLine: 2 })
  })

  test('quoted paths are decoded', () => {
    expect(unquoteGitPath('"a/caf\\303\\251 \\"x\\".txt"')).toBe('a/café "x".txt')
    expect(unquoteGitPath('"tab\\there"')).toBe('tab\there')
    expect(unquoteGitPath('plain path')).toBe('plain path')
  })
})

describe('parseUnifiedDiff + AnchorIndex against real git output', () => {
  const fx = new GitFixture()
  afterAll(() => fx.cleanup())

  const lines = (n: number, prefix = 'line') => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join('\n')

  const base = fx.commit('base', {
    'multi.txt': `${lines(40)}\n`,
    'old-name.ts': `${lines(30, 'keep')}\n`,
    'pure-rename.ts': `${lines(5, 'same')}\n`,
    'gone.ts': 'a\nb\nc\n',
    'no-eol-add.txt': 'x\ny',
    'no-eol-remove.txt': 'x\ny\n',
    'crlf.txt': 'one\r\ntwo\r\nthree\r\n',
    'bin.dat': Buffer.from([0, 1, 2, 3, 0, 255]).toString('latin1'),
    'mode.sh': 'echo hi\n',
  })
  const multi = lines(40).split('\n')
  multi[2] = 'CHANGED 3'
  multi.splice(30, 1, 'CHANGED 31a', 'CHANGED 31b')
  const renamed = lines(30, 'keep').split('\n')
  renamed[14] = 'edited 15'
  fx.write({
    'multi.txt': `${multi.join('\n')}\n`,
    'old-name.ts': null,
    'new-name.ts': `${renamed.join('\n')}\n`,
    'pure-rename.ts': null,
    'moved/pure-rename.ts': `${lines(5, 'same')}\n`,
    'gone.ts': null,
    'no-eol-add.txt': 'x\ny\nz',
    'no-eol-remove.txt': 'x\ny',
    'crlf.txt': 'one\r\nTWO\r\nthree\r\n',
    'bin.dat': Buffer.from([0, 9, 9, 9, 0, 255]).toString('latin1'),
    'café dir/naïve file.txt': 'hello\n',
  })
  chmodSync(`${fx.work}/mode.sh`, 0o755)
  const head = fx.commit('change')
  const text = sh(
    fx.work,
    '-c',
    'core.quotePath=false',
    'diff',
    '--no-color',
    '--no-ext-diff',
    '-M',
    '-U3',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    base,
    head,
  )
  const files = parseUnifiedDiff(`${text}\n`)
  const index = new AnchorIndex(files)

  test('every file is recognised with the right status and paths', () => {
    const summary = Object.fromEntries(files.map((f) => [filePath(f), [f.status, f.oldPath, f.binary]]))
    expect(summary).toEqual({
      'bin.dat': ['modified', 'bin.dat', true],
      'café dir/naïve file.txt': ['added', null, false],
      'crlf.txt': ['modified', 'crlf.txt', false],
      'gone.ts': ['deleted', 'gone.ts', false],
      'mode.sh': ['modified', 'mode.sh', false],
      'moved/pure-rename.ts': ['renamed', 'pure-rename.ts', false],
      'multi.txt': ['modified', 'multi.txt', false],
      'new-name.ts': ['renamed', 'old-name.ts', false],
      'no-eol-add.txt': ['modified', 'no-eol-add.txt', false],
      'no-eol-remove.txt': ['modified', 'no-eol-remove.txt', false],
    })
  })

  test('multi-hunk file: only lines inside hunks are commentable, per side', () => {
    const f = byPath(files, 'multi.txt')
    expect(f.hunks).toHaveLength(2)
    // hunk 1: new lines 1..6 (context 1-2, changed 3, context 4-6)
    for (let n = 1; n <= 6; n++) expect(index.isCommentable({ path: 'multi.txt', side: 'RIGHT', line: n })).toBe(true)
    expect(index.isCommentable({ path: 'multi.txt', side: 'RIGHT', line: 7 })).toBe(false)
    expect(index.isCommentable({ path: 'multi.txt', side: 'RIGHT', line: 20 })).toBe(false)
    // hunk 2 around old line 31 → new lines 28..35 (one line became two)
    expect(index.isCommentable({ path: 'multi.txt', side: 'RIGHT', line: 31 })).toBe(true)
    expect(index.isCommentable({ path: 'multi.txt', side: 'RIGHT', line: 32 })).toBe(true)
    expect(index.lineText('multi.txt', 'RIGHT', 32)).toBe('CHANGED 31b')
    expect(index.lineText('multi.txt', 'LEFT', 31)).toBe('line 31')
    expect(index.lineText('multi.txt', 'LEFT', 3)).toBe('line 3')
    // LEFT: deleted + context lines with old numbering
    expect(index.isCommentable({ path: 'multi.txt', side: 'LEFT', line: 3 })).toBe(true)
    expect(index.isCommentable({ path: 'multi.txt', side: 'LEFT', line: 1 })).toBe(true)
    expect(index.isCommentable({ path: 'multi.txt', side: 'LEFT', line: 15 })).toBe(false)
  })

  test('ranges must stay within one hunk and one side', () => {
    expect(index.isCommentable({ path: 'multi.txt', side: 'RIGHT', startLine: 2, line: 5 })).toBe(true)
    expect(index.isCommentable({ path: 'multi.txt', side: 'RIGHT', startLine: 5, line: 31 })).toBe(false)
    expect(index.isCommentable({ path: 'multi.txt', side: 'RIGHT', startLine: 5, line: 2 })).toBe(false)
    expect(index.isCommentable({ path: 'multi.txt', side: 'RIGHT', startLine: 3, line: 3 })).toBe(true)
    expect(index.rangeText({ path: 'multi.txt', side: 'RIGHT', startLine: 2, line: 4 })).toEqual([
      'line 2',
      'CHANGED 3',
      'line 4',
    ])
  })

  test('renames: comments use the new path; the old path resolves to it; pure renames have no lines', () => {
    expect(index.isCommentable({ path: 'new-name.ts', side: 'RIGHT', line: 15 })).toBe(true)
    expect(index.isCommentable({ path: 'new-name.ts', side: 'LEFT', line: 15 })).toBe(true)
    expect(index.isCommentable({ path: 'new-name.ts', side: 'RIGHT', line: 1 })).toBe(false)
    expect(index.isCommentable({ path: 'old-name.ts', side: 'RIGHT', line: 15 })).toBe(false)
    expect(index.resolvePath('old-name.ts')).toBe('new-name.ts')
    expect(index.resolvePath('./b/new-name.ts')).toBe('new-name.ts')
    expect(index.isCommentable({ path: 'moved/pure-rename.ts', side: 'RIGHT', line: 1 })).toBe(false)
    expect(byPath(files, 'moved/pure-rename.ts').hunks).toHaveLength(0)
  })

  test('deleted files: LEFT only; added files: RIGHT only', () => {
    expect(index.isCommentable({ path: 'gone.ts', side: 'LEFT', line: 2 })).toBe(true)
    expect(index.isCommentable({ path: 'gone.ts', side: 'RIGHT', line: 2 })).toBe(false)
    expect(index.isCommentable({ path: 'café dir/naïve file.txt', side: 'RIGHT', line: 1 })).toBe(true)
    expect(index.isCommentable({ path: 'café dir/naïve file.txt', side: 'LEFT', line: 1 })).toBe(false)
  })

  test('no newline at end of file, both directions', () => {
    const add = byPath(files, 'no-eol-add.txt')
    expect(add.hunks[0]?.lines.map((l) => [l.kind, l.text, !!l.noNewlineAtEof])).toEqual([
      ['context', 'x', false],
      ['del', 'y', true],
      ['add', 'y', false],
      ['add', 'z', true],
    ])
    expect(index.isCommentable({ path: 'no-eol-add.txt', side: 'RIGHT', line: 3 })).toBe(true)
    expect(index.isCommentable({ path: 'no-eol-add.txt', side: 'RIGHT', line: 4 })).toBe(false)
    const rm = byPath(files, 'no-eol-remove.txt')
    expect(rm.additions).toBe(1)
    expect(rm.deletions).toBe(1)
    expect(rm.hunks[0]?.lines.at(-1)).toMatchObject({ kind: 'add', text: 'y', noNewlineAtEof: true })
  })

  test('CRLF files keep numbering; text keeps the \\r; the prompt hides it', () => {
    const f = byPath(files, 'crlf.txt')
    expect(f.hunks[0]?.lines.map((l) => [l.kind, l.oldLine, l.newLine, l.text])).toEqual([
      ['context', 1, 1, 'one\r'],
      ['del', 2, null, 'two\r'],
      ['add', null, 2, 'TWO\r'],
      ['context', 3, 3, 'three\r'],
    ])
    expect(renderDiffForPrompt([f])).not.toContain('\r')
  })

  test('binary and mode-only changes have no commentable lines', () => {
    expect(index.has('bin.dat')).toBe(false)
    expect(byPath(files, 'mode.sh').hunks).toHaveLength(0)
    expect(index.isCommentable({ path: 'mode.sh', side: 'RIGHT', line: 1 })).toBe(false)
  })

  test('snap: exact, range shrinking, nearby lines, and refusal', () => {
    expect(index.snap({ path: 'multi.txt', side: 'RIGHT', line: 3 })).toEqual({
      anchor: { path: 'multi.txt', side: 'RIGHT', line: 3, startLine: null },
      exact: true,
    })
    // range crossing out of the hunk keeps the part that touches `line`
    expect(index.snap({ path: 'multi.txt', side: 'RIGHT', startLine: 20, line: 30 })?.anchor).toEqual({
      path: 'multi.txt',
      side: 'RIGHT',
      line: 30,
      startLine: 28,
    })
    // end outside, start inside: end moves back to the last commentable line in the range
    expect(index.snap({ path: 'multi.txt', side: 'RIGHT', startLine: 4, line: 12 })?.anchor).toEqual({
      path: 'multi.txt',
      side: 'RIGHT',
      line: 6,
      startLine: 4,
    })
    // a couple of lines outside a hunk snaps to the nearest line
    expect(index.snap({ path: 'multi.txt', side: 'RIGHT', line: 8 })?.anchor).toMatchObject({ line: 6 })
    expect(index.snap({ path: 'multi.txt', side: 'RIGHT', line: 8 })?.exact).toBe(false)
    // too far, unknown file, or wrong side for a deleted file: not anchorable
    expect(index.snap({ path: 'multi.txt', side: 'RIGHT', line: 15 })).toBeNull()
    expect(index.snap({ path: 'nope.ts', side: 'RIGHT', line: 1 })).toBeNull()
    expect(index.snap({ path: 'gone.ts', side: 'RIGHT', line: 2 })).toBeNull()
    // old path of a rename is mapped
    expect(index.snap({ path: 'old-name.ts', side: 'RIGHT', line: 15 })?.anchor.path).toBe('new-name.ts')
    // every snapped anchor is commentable
    for (let line = 1; line <= 45; line++)
      for (const side of ['LEFT', 'RIGHT'] as const) {
        const s = index.snap({ path: 'multi.txt', side, line, startLine: line > 3 ? line - 3 : null })
        if (s) expect(index.isCommentable(s.anchor)).toBe(true)
      }
  })
})

describe('incremental restriction', () => {
  test('keeps only hunks overlapping the PR diff (drops changes merged in from main)', () => {
    const pr = parseUnifiedDiff(
      ['diff --git a/f b/f', '--- a/f', '+++ b/f', '@@ -10,3 +10,4 @@', ' a', '+mine', ' b', ' c', ''].join('\n'),
    )
    const inc = parseUnifiedDiff(
      [
        'diff --git a/f b/f',
        '--- a/f',
        '+++ b/f',
        '@@ -2,1 +2,1 @@',
        '-from main',
        '+from main v2',
        '@@ -11,1 +11,1 @@',
        '-mine',
        '+mine v2',
        'diff --git a/g b/g',
        '--- a/g',
        '+++ b/g',
        '@@ -1 +1 @@',
        '-x',
        '+y',
        '',
      ].join('\n'),
    )
    const out = restrictToPrRegions(inc, pr)
    expect(out).toHaveLength(1)
    expect(out[0]?.hunks.map((h) => h.newStart)).toEqual([11])
    expect(out[0]).toMatchObject({ additions: 1, deletions: 1 })
  })
})

describe('exclusions', () => {
  test('lockfiles, vendored and generated paths', () => {
    expect(excludedByPath('package-lock.json')).toBe('lockfile')
    expect(excludedByPath('apps/web/pnpm-lock.yaml')).toBe('lockfile')
    expect(excludedByPath('bun.lock')).toBe('lockfile')
    expect(excludedByPath('go.sum')).toBe('lockfile')
    expect(excludedByPath('Cargo.lock')).toBe('lockfile')
    expect(excludedByPath('vendor/github.com/x/y.go')).toBe('vendored')
    expect(excludedByPath('web/node_modules/a/index.js')).toBe('vendored')
    expect(excludedByPath('static/app.min.js')).toBe('generated')
    expect(excludedByPath('api/v1/service.pb.go')).toBe('generated')
    expect(excludedByPath('src/routeTree.gen.ts')).toBe('generated')
    expect(excludedByPath('src/__snapshots__/a.test.ts.snap')).toBe('generated')
    expect(excludedByPath('src/server/review/diff.ts')).toBeNull()
    expect(excludedByPath('docs/locking.md')).toBeNull()
  })

  test('generated-file banners on added files', () => {
    const [f] = parseUnifiedDiff(
      [
        'diff --git a/x.go b/x.go',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/x.go',
        '@@ -0,0 +1,2 @@',
        '+// Code generated by protoc-gen-go. DO NOT EDIT.',
        '+package x',
        '',
      ].join('\n'),
    )
    expect(hasGeneratedMarker(f as DiffFile)).toBe(true)
  })
})

describe('renderDiffForPrompt', () => {
  test('numbers every line with its side', () => {
    const files = parseUnifiedDiff(
      ['diff --git a/a b/a', '--- a/a', '+++ b/a', '@@ -1,2 +1,2 @@', ' keep', '-old', '+new', ''].join('\n'),
    )
    expect(renderDiffForPrompt(files)).toBe(
      ['### a [modified]', '@@ -1,2 +1,2 @@', 'R    1   keep', 'L    2 - old', 'R    2 + new', ''].join('\n'),
    )
  })
})
