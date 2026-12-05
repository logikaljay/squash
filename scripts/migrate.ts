// `bun run db:migrate` — apply drizzle/ migrations to $SQUASH_DATA_DIR/squash.db.
// (boot() does this automatically at server start; this is for scripts and CI.)
import { closeDb, dbPath } from '@/server/db/client'
import { runMigrations } from '@/server/db/migrate'

runMigrations()
console.log(`[squash] migrated ${dbPath()}`)
closeDb()
