import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getEnv } from '../env'
import { MAX_RULE_FILE_BYTES, RULE_FILE_NAMES } from '../rules/files'
import { GitError, type GitOptions, type GitResult, git, isSafeRefName, isSha } from './git'

// Review workspaces (architecture §9.2).
//
//   $SQUASH_DATA_DIR/repos/<repoId>.git     cached bare, blob-less partial clone per repo
//   $SQUASH_DATA_DIR/work/<reviewId>        detached worktree at the PR head (removed afterwards)
//   $SQUASH_DATA_DIR/work/<reviewId>.base   fork PRs only: just the rule files from the base branch
//
// The PR head is fetched through `refs/pull/<n>/head` on the *base* repository, which works for fork
// PRs and for PRs whose head branch was deleted. Operations on one bare repo are serialised by an
// in-process lock (squash is single-process); worktrees for different reviews never share a path.

export class HeadUnavailableError extends Error {
  constructor(sha: string) {
    super(`PR head ${sha.slice(0, 12)} is no longer available (force-pushed?)`)
    this.name = 'HeadUnavailableError'
  }
}

export interface WorkspaceRequest {
  reviewId: string
  repoId: string
  /** e.g. https://github.com/acme/api.git — injectable so tests can use a local bare repo. */
  remoteUrl: string
  token: string | null
  prNumber: number
  baseRef: string
  headSha: string
  /** Fetched too when given, so the incremental diff can use it if it still exists. */
  lastReviewedSha?: string | null
  /** Fork PRs read rule files from the base branch instead of the PR head. */
  isFork: boolean
  signal?: AbortSignal
}

export interface Workspace {
  /** Worktree checked out (detached) at `headSha`. */
  dir: string
  gitDir: string
  headSha: string
  /** Tip of the base branch as fetched now. */
  baseTipSha: string
  /** Only for fork PRs: a directory holding the base branch's rule files. */
  baseRulesDir: string | null
  /** Run git against the bare repo (token attached, for lazy blob fetches). */
  git(args: string[], options?: Partial<GitOptions>): Promise<GitResult>
  /**
   * After the PR moved on: fetch its head again and say whether `sha` is still part of it (an
   * ancestor of `prHeadSha`). False after a force-push removed it; null when that can't be told.
   */
  stillInPr(sha: string, prHeadSha: string): Promise<boolean | null>
  cleanup(): Promise<void>
}

export function reposRoot(): string {
  return path.join(getEnv().SQUASH_DATA_DIR, 'repos')
}

export function workRoot(): string {
  return path.join(getEnv().SQUASH_DATA_DIR, 'work')
}

const ID_RE = /^[A-Za-z0-9_-]+$/

function assertId(kind: string, value: string): void {
  if (!ID_RE.test(value)) throw new Error(`invalid ${kind}: ${value}`)
}

// ── per-repo lock ───────────────────────────────────────────────────────────────────────────────

const LOCKS_KEY = Symbol.for('squash.review.repoLocks')
type LockGlobal = { [LOCKS_KEY]?: Map<string, Promise<unknown>> }

export async function withRepoLock<T>(repoId: string, fn: () => Promise<T>): Promise<T> {
  const g = globalThis as LockGlobal
  g[LOCKS_KEY] ??= new Map()
  const locks = g[LOCKS_KEY]
  const prev = locks.get(repoId) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  const tail = run.catch(() => undefined)
  locks.set(repoId, tail)
  try {
    return await run
  } finally {
    if (locks.get(repoId) === tail) locks.delete(repoId)
  }
}

// ── active workspaces (so boot-time cleanup never removes one in use) ──────────────────────────

const ACTIVE_KEY = Symbol.for('squash.review.activeWorkspaces')
type ActiveGlobal = { [ACTIVE_KEY]?: Set<string> }
function active(): Set<string> {
  const g = globalThis as ActiveGlobal
  g[ACTIVE_KEY] ??= new Set()
  return g[ACTIVE_KEY]
}

// ── bare repo ───────────────────────────────────────────────────────────────────────────────────

async function ensureBareRepo(gitDir: string, remoteUrl: string, signal?: AbortSignal): Promise<void> {
  const opts = { cwd: path.dirname(gitDir), signal }
  if (!existsSync(path.join(gitDir, 'HEAD'))) {
    rmSync(gitDir, { recursive: true, force: true })
    mkdirSync(path.dirname(gitDir), { recursive: true })
    await git(['init', '--bare', '--quiet', '--template=', gitDir], opts)
    const set = (k: string, v: string) => git(['--git-dir', gitDir, 'config', k, v], opts)
    await set('core.repositoryformatversion', '1')
    await set('extensions.partialClone', 'origin')
    await set('remote.origin.promisor', 'true')
    await set('remote.origin.partialclonefilter', 'blob:none')
    await set('gc.auto', '0')
  }
  // The URL carries no credentials; it is re-set every time so repo renames/transfers just work.
  await git(['--git-dir', gitDir, 'config', 'remote.origin.url', remoteUrl], opts)
}

async function hasCommit(gitDir: string, sha: string, signal?: AbortSignal): Promise<boolean> {
  const r = await git(['--git-dir', gitDir, 'cat-file', '-e', `${sha}^{commit}`], {
    cwd: gitDir,
    signal,
    okCodes: [1, 128],
  })
  return r.exitCode === 0
}

/** Fetch base branch + PR head (and the last reviewed commit if it went missing). */
async function fetchRefs(req: WorkspaceRequest, gitDir: string): Promise<void> {
  const opts = { cwd: gitDir, token: req.token, signal: req.signal }
  const refspecs = [
    `+refs/heads/${req.baseRef}:refs/squash/base/${req.baseRef}`,
    `+refs/pull/${req.prNumber}/head:refs/squash/pull/${req.prNumber}`,
  ]
  await git(
    ['--git-dir', gitDir, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', ...refspecs],
    opts,
  )

  // A force-push may have moved refs/pull/<n>/head past the commit this review is for. GitHub
  // serves unadvertised commits by sha, so try that before giving up.
  for (const sha of [req.headSha, req.lastReviewedSha]) {
    if (!sha || (await hasCommit(gitDir, sha, req.signal))) continue
    await git(['--git-dir', gitDir, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', sha], {
      ...opts,
      okCodes: [1, 128],
    })
  }
  if (!(await hasCommit(gitDir, req.headSha, req.signal))) throw new HeadUnavailableError(req.headSha)
}

async function extractBaseRuleFiles(
  gitDir: string,
  baseSha: string,
  dest: string,
  token: string | null,
  signal?: AbortSignal,
) {
  const opts = { cwd: gitDir, token, signal }
  // `<mode> <type> <sha>\t<path>` per entry; only regular files (100644/100755), never symlinks.
  const listing = await git(['--git-dir', gitDir, 'ls-tree', '-r', '-z', baseSha], opts)
  const entries = listing.stdout
    .split('\0')
    .map((line) => /^(100644|100755) blob ([0-9a-f]{40,64})\t(.+)$/s.exec(line))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ sha: m[2] as string, path: m[3] as string }))
    .filter((e) => RULE_FILE_NAMES.some((s) => e.path === s || e.path.endsWith(`/${s}`)))
  mkdirSync(dest, { recursive: true })
  for (const e of entries) {
    if (e.path.split('/').some((seg) => seg === '..' || seg === '' || seg === '.')) continue
    const target = path.join(dest, e.path)
    if (!target.startsWith(dest + path.sep)) continue
    const blob = await git(['--git-dir', gitDir, 'cat-file', 'blob', e.sha], opts)
    mkdirSync(path.dirname(target), { recursive: true })
    // The rules loader owns the size limits (rules/files.ts, rules/load.ts): it reads at most
    // MAX_RULE_FILE_BYTES and marks a larger file as truncated. Keep one byte more than it reads so
    // an oversized file is still seen as partial there, instead of being dropped here.
    const bytes = Buffer.from(blob.stdout, 'utf8')
    writeFileSync(target, bytes.subarray(0, MAX_RULE_FILE_BYTES + 1), { mode: 0o600 })
  }
}

/** Create the checkout for one review. Always pair with `cleanup()` in a finally. */
export async function prepareWorkspace(req: WorkspaceRequest): Promise<Workspace> {
  assertId('reviewId', req.reviewId)
  assertId('repoId', req.repoId)
  if (!isSha(req.headSha)) throw new Error(`invalid head sha: ${req.headSha}`)
  if (!isSafeRefName(req.baseRef)) throw new Error(`refusing unsafe base ref: ${req.baseRef}`)
  if (!Number.isInteger(req.prNumber) || req.prNumber <= 0) throw new Error(`invalid PR number: ${req.prNumber}`)
  const lastReviewedSha = isSha(req.lastReviewedSha) ? req.lastReviewedSha : null

  const gitDir = path.join(reposRoot(), `${req.repoId}.git`)
  const dir = path.join(workRoot(), req.reviewId)
  const baseRulesDir = req.isFork ? path.join(workRoot(), `${req.reviewId}.base`) : null
  mkdirSync(workRoot(), { recursive: true })
  active().add(req.reviewId)

  const runGit = (args: string[], options: Partial<GitOptions> = {}) =>
    git(['--git-dir', gitDir, ...args], { cwd: gitDir, token: req.token, signal: req.signal, ...options })

  let created = false
  const cleanup = async () => {
    try {
      await withRepoLock(req.repoId, async () => {
        if (created && existsSync(gitDir)) {
          await git(['--git-dir', gitDir, 'worktree', 'remove', '--force', dir], { cwd: gitDir, okCodes: [128] }).catch(
            () => undefined,
          )
        }
        rmSync(dir, { recursive: true, force: true })
        if (baseRulesDir) rmSync(baseRulesDir, { recursive: true, force: true })
        if (existsSync(gitDir))
          await git(['--git-dir', gitDir, 'worktree', 'prune'], { cwd: gitDir }).catch(() => undefined)
      })
    } finally {
      active().delete(req.reviewId)
    }
  }

  try {
    const baseTipSha = await withRepoLock(req.repoId, async () => {
      await ensureBareRepo(gitDir, req.remoteUrl, req.signal)
      await fetchRefs({ ...req, lastReviewedSha }, gitDir)
      const base = (await runGit(['rev-parse', '--verify', `refs/squash/base/${req.baseRef}^{commit}`])).stdout.trim()
      // A previous attempt of this review may have left its worktree behind.
      rmSync(dir, { recursive: true, force: true })
      await runGit(['worktree', 'prune'])
      await runGit(['worktree', 'add', '--quiet', '--detach', '--force', dir, req.headSha])
      created = true
      return base
    })
    if (baseRulesDir) await extractBaseRuleFiles(gitDir, baseTipSha, baseRulesDir, req.token, req.signal)
    const stillInPr = async (sha: string, prHeadSha: string): Promise<boolean | null> => {
      if (!isSha(sha) || !isSha(prHeadSha)) return null
      try {
        return await withRepoLock(req.repoId, async () => {
          await fetchRefs({ ...req, headSha: prHeadSha, lastReviewedSha: null }, gitDir)
          const r = await runGit(['merge-base', '--is-ancestor', sha, prHeadSha], { okCodes: [1] })
          return r.exitCode === 0
        })
      } catch (error) {
        console.warn('[squash] could not tell whether the reviewed commit is still in the PR:', error)
        return null
      }
    }
    return { dir, gitDir, headSha: req.headSha, baseTipSha, baseRulesDir, git: runGit, stillInPr, cleanup }
  } catch (error) {
    await cleanup().catch(() => undefined)
    throw error
  }
}

/**
 * Boot-time cleanup: remove workspaces left by a crashed/killed process and prune worktree
 * metadata in every cached repo. Workspaces in use by this process are kept.
 */
export async function cleanupStaleWorkspaces(): Promise<number> {
  let removed = 0
  const work = workRoot()
  if (existsSync(work)) {
    for (const entry of readdirSync(work)) {
      const reviewId = entry.replace(/\.base$/, '')
      if (active().has(reviewId)) continue
      rmSync(path.join(work, entry), { recursive: true, force: true })
      removed++
    }
  }
  const repos = reposRoot()
  if (existsSync(repos)) {
    for (const entry of readdirSync(repos)) {
      if (!entry.endsWith('.git')) continue
      const gitDir = path.join(repos, entry)
      await git(['--git-dir', gitDir, 'worktree', 'prune'], { cwd: gitDir }).catch((e: unknown) => {
        if (!(e instanceof GitError)) throw e
      })
    }
  }
  return removed
}

export function isWorkspaceActive(reviewId: string): boolean {
  return active().has(reviewId)
}
