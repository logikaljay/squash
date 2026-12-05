import { afterAll, beforeEach } from 'bun:test'
import { type DbHandle, openDatabase, setDbHandle } from './client'
import * as schema from './schema'

// Test databases are built from the LIVE schema objects in schema.ts (via drizzle-kit's API),
// not from drizzle/*.sql. So a schema edit is visible to tests immediately, even before
// `bun run db:generate` has been run.

let ddl: Promise<string[]> | null = null

/** CREATE TABLE/INDEX statements for the current schema (computed once per test process). */
export function schemaStatements(): Promise<string[]> {
  if (!ddl) {
    ddl = (async () => {
      const { generateSQLiteDrizzleJson, generateSQLiteMigration } = await import('drizzle-kit/api')
      const empty = await generateSQLiteDrizzleJson({})
      const current = await generateSQLiteDrizzleJson(schema as Record<string, unknown>)
      return generateSQLiteMigration(empty, current)
    })()
  }
  return ddl
}

/** A fresh in-memory database with the full schema. Does NOT install it globally. */
export async function createTestDb(): Promise<DbHandle> {
  const handle = openDatabase(':memory:')
  const statements = await schemaStatements()
  handle.sqlite.exec('PRAGMA foreign_keys = OFF')
  for (const statement of statements) handle.sqlite.exec(statement)
  handle.sqlite.exec('PRAGMA foreign_keys = ON')
  return handle
}

/**
 * Give this test file an isolated in-memory database, installed as the process-wide db
 * (`getDb()`), and a FRESH one before every test. Call once at the top of a test file:
 *
 *   const t = setupTestDb()
 *   test('…', () => { t.db.insert(users)… ; getDb() === t.db })
 */
export function setupTestDb(): DbHandle {
  let current: DbHandle | undefined
  const proxy = {
    get db() {
      if (!current) throw new Error('setupTestDb(): database not ready (use it inside a test or hook)')
      return current.db
    },
    get sqlite() {
      if (!current) throw new Error('setupTestDb(): database not ready (use it inside a test or hook)')
      return current.sqlite
    },
  } as DbHandle

  beforeEach(async () => {
    current?.sqlite.close()
    current = await createTestDb()
    setDbHandle(current)
  })
  afterAll(() => {
    current?.sqlite.close()
    current = undefined
    setDbHandle(undefined)
  })
  return proxy
}
