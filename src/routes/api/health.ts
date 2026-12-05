import { createFileRoute } from '@tanstack/react-router'
import { sql } from 'drizzle-orm'
import { getDb } from '@/server/db/client'
import { workerStatus } from '@/server/jobs/worker'

export const Route = createFileRoute('/api/health')({
  server: {
    handlers: {
      GET: () => {
        let db: 'ok' | 'error' = 'ok'
        try {
          getDb().get(sql`select 1`)
        } catch {
          db = 'error'
        }
        const worker = workerStatus()
        return Response.json(
          { ok: db === 'ok', db, worker: { running: worker.running, inFlight: worker.inFlight } },
          { status: db === 'ok' ? 200 : 503, headers: { 'Cache-Control': 'no-store' } },
        )
      },
    },
  },
})
