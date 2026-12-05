import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

// A local stand-in for a GitHub repository: a bare "origin" (served over file://, with partial
// clone and fetch-by-sha enabled like GitHub) plus a working clone to author commits in. PR heads
// are published as `refs/pull/<n>/head`, exactly where squash fetches them from.

const ENV = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: tmpdir(),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_TERMINAL_PROMPT: '0',
}

export function sh(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', ...args], { cwd, env: ENV, stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

export class GitFixture {
  readonly root: string
  readonly origin: string
  readonly work: string

  constructor() {
    this.root = mkdtempSync(path.join(tmpdir(), 'squash-git-'))
    this.origin = path.join(this.root, 'origin.git')
    this.work = path.join(this.root, 'work')
    sh(this.root, 'init', '--bare', '--quiet', '-b', 'main', this.origin)
    sh(this.origin, 'config', 'uploadpack.allowFilter', 'true')
    sh(this.origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
    sh(this.root, 'init', '--quiet', '-b', 'main', this.work)
    sh(this.work, 'config', 'core.autocrlf', 'false')
    sh(this.work, 'remote', 'add', 'origin', this.origin)
  }

  get url(): string {
    return `file://${this.origin}`
  }

  write(files: Record<string, string | null>): void {
    for (const [p, content] of Object.entries(files)) {
      const full = path.join(this.work, p)
      if (content === null) rmSync(full, { force: true })
      else {
        mkdirSync(path.dirname(full), { recursive: true })
        writeFileSync(full, content)
      }
    }
  }

  commit(message: string, files: Record<string, string | null> = {}): string {
    this.write(files)
    sh(this.work, 'add', '-A')
    sh(this.work, 'commit', '--quiet', '--allow-empty', '-m', message)
    return this.head()
  }

  head(): string {
    return sh(this.work, 'rev-parse', 'HEAD')
  }

  checkout(ref: string, create = false): void {
    if (create) sh(this.work, 'checkout', '--quiet', '-b', ref)
    else sh(this.work, 'checkout', '--quiet', ref)
  }

  pushBranch(branch: string): void {
    sh(this.work, 'push', '--quiet', '--force', 'origin', `${branch}:refs/heads/${branch}`)
  }

  /** Publish the current HEAD as PR `n`'s head (what GitHub does on every push to the PR). */
  publishPr(n: number, sha = this.head()): void {
    sh(this.work, 'push', '--quiet', '--force', 'origin', `${sha}:refs/pull/${n}/head`)
  }

  cleanup(): void {
    rmSync(this.root, { recursive: true, force: true })
  }
}
