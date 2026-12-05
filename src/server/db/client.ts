import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { type BunSQLiteDatabase, drizzle } from 'drizzle-orm/bun-sqlite'
import { getEnv } from '../env'
import * as schema from './schema'

export type Schema = typeof schema
export type Db = BunSQLiteDatabase<Schema>
/** The `tx` passed to `db.transaction((tx) => …)`. bun:sqlite transactions are synchronous. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

export interface DbHandle {
  db: Db
  sqlite: Database
}

export const DB_FILENAME = 'squash.db'

/** Open a SQLite database with squash's pragmas. `:memory:` works too. */
export function openDatabase(filename: string): DbHandle {
  if (filename !== ':memory:') mkdirSync(path.dirname(filename), { recursive: true })
  const sqlite = new Database(filename, { create: true, strict: true })
  sqlite.exec('PRAGMA journal_mode = WAL')
  sqlite.exec('PRAGMA foreign_keys = ON')
  sqlite.exec('PRAGMA busy_timeout = 5000')
  sqlite.exec('PRAGMA synchronous = NORMAL')
  return { sqlite, db: drizzle(sqlite, { schema }) }
}

// The handle lives on globalThis so Vite dev HMR (which re-evaluates modules) reuses one connection.
const KEY = Symbol.for('squash.db')
type DbGlobal = { [KEY]?: DbHandle }
const g = globalThis as DbGlobal

export function dbPath(): string {
  return path.join(getEnv().SQUASH_DATA_DIR, DB_FILENAME)
}

/** The process-wide database handle. Opens `$SQUASH_DATA_DIR/squash.db` on first use. */
export function getDbHandle(): DbHandle {
  if (!g[KEY]) g[KEY] = openDatabase(dbPath())
  return g[KEY]
}

/** The process-wide Drizzle client. Call it per use (`getDb().select()…`); don't cache it at module scope. */
export function getDb(): Db {
  return getDbHandle().db
}

/** Replace the process-wide handle (tests, scripts). Returns the previous one. */
export function setDbHandle(handle: DbHandle | undefined): DbHandle | undefined {
  const prev = g[KEY]
  g[KEY] = handle
  return prev
}

export function closeDb(): void {
  g[KEY]?.sqlite.close()
  g[KEY] = undefined
}
