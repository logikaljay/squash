// Preloaded by `bun test` (bunfig.toml). Keeps tests hermetic: no writes to ./data, a fixed
// secret, no dev auth, worker off, and no GitHub App env leaking in from the developer's shell.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

process.env.NODE_ENV = 'test'
process.env.SQUASH_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'squash-test-'))
process.env.SQUASH_SECRET = 'test-secret-test-secret-test-secret-0123456789'
process.env.SQUASH_URL = 'http://localhost:3000'
process.env.SQUASH_WORKER = 'off'
delete process.env.SQUASH_DEV_AUTH
delete process.env.SQUASH_ADMINS
delete process.env.PORT
for (const key of Object.keys(process.env)) {
  if (key.startsWith('GITHUB_APP_') || key === 'GITHUB_URL') delete process.env[key]
}
