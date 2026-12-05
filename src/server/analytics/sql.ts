import type { SQL } from 'drizzle-orm'
import { getDb } from '../db/client'

// Raw-SQL helpers. On bun:sqlite, drizzle's `db.get(sql…)` returns a row as an array of values,
// while `db.all(sql…)` returns objects keyed by column alias — so single rows go through `all`.

/** First row of a raw query as an object keyed by column alias, or undefined. */
export function one<T>(query: SQL): T | undefined {
  return getDb().all<T>(query)[0]
}
