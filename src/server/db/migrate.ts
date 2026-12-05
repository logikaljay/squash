import { existsSync } from 'node:fs'
import path from 'node:path'
import { migrate } from 'drizzle-orm/bun-sqlite/migrator'
import { type Db, getDb } from './client'

/**
 * Where the generated SQL migrations live. Resolved from the working directory (the repo root in
 * dev, the app dir in the container) because the server bundle lives elsewhere at runtime.
 * Override with SQUASH_MIGRATIONS_DIR.
 */
export function migrationsFolder(): string {
  return path.resolve(process.env.SQUASH_MIGRATIONS_DIR ?? 'drizzle')
}

export function runMigrations(db: Db = getDb()): void {
  const folder = migrationsFolder()
  if (!existsSync(path.join(folder, 'meta', '_journal.json'))) {
    throw new Error(`No migrations found in ${folder}. Run from the repo root or set SQUASH_MIGRATIONS_DIR.`)
  }
  migrate(db, { migrationsFolder: folder })
}
