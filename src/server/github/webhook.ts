import { createHmac, timingSafeEqual } from 'node:crypto'
import { eq, lt } from 'drizzle-orm'
import type { WebhookDeliveryStatus } from '@/lib/enums'
import { getDb } from '../db/client'
import { webhookDeliveries } from '../db/schema'
import { getGitHubAppConfig } from './config'
import { type EventOutcome, routeWebhookEvent } from './webhook-events'
import { acceptedWebhookSecrets } from './webhook-secret'

// POST /api/webhooks/github (architecture §6).
//
// 1. Cap and read the raw body; verify X-Hub-Signature-256 (HMAC-SHA256, constant time) against the
//    App's webhook secret. Unsigned/invalid → 401, nothing recorded.
// 2. Dedupe on X-GitHub-Delivery via webhook_deliveries: a delivery already `processed`/`ignored` (or
//    one in flight) is acknowledged and not re-run; one that ended in `error` runs again.
// 3. Route (webhook-events.ts) and record the outcome. GitHub gives up after 10 s, so anything still
//    running after HANDLER_BUDGET_MS is answered 202 and recorded when it finishes.

/** GitHub caps webhook payloads at 25 MB. */
export const MAX_WEBHOOK_BODY_BYTES = 25 * 1024 * 1024
/** Answer before GitHub's 10 s timeout. */
export const HANDLER_BUDGET_MS = 8_000
/** A `processing` claim older than this is assumed dead (crash/restart) and may be re-run. */
export const STALE_CLAIM_MS = 5 * 60_000
/** Delivery records are kept this long. */
export const DELIVERY_RETENTION_MS = 30 * 86_400_000

const DELIVERY_ID = /^[A-Za-z0-9-]{1,100}$/
const EVENT_NAME = /^[a-z_]{1,64}$/
const SIGNATURE = /^sha256=([0-9a-f]{64})$/

/** Constant-time check of `sha256=<hex>` over the raw body. */
export function verifyWebhookSignature(secret: string, body: Uint8Array, header: string | null): boolean {
  const match = header?.trim().toLowerCase().match(SIGNATURE)
  if (!match?.[1] || !secret) return false
  const expected = createHmac('sha256', secret).update(body).digest()
  const given = Buffer.from(match[1], 'hex')
  return given.length === expected.length && timingSafeEqual(given, expected)
}

function reply(status: number, body: Record<string, unknown>): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
}

class TooLarge extends Error {}

/** Read at most `limit` bytes of the body; throws TooLarge beyond that. */
async function readCapped(request: Request, limit: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > limit) throw new TooLarge()
  if (!request.body) return new Uint8Array()
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => {})
      throw new TooLarge()
    }
    chunks.push(value)
  }
  const out = new Uint8Array(size)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return out
}

interface DeliveryMeta {
  id: string
  event: string
  action: string | null
  installationId: number | null
}

/** Claim a delivery for processing. False = already handled (or in flight): acknowledge, don't re-run. */
function claimDelivery(meta: DeliveryMeta, now = new Date()): boolean {
  return getDb().transaction((tx) => {
    const row = tx.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, meta.id)).get()
    if (row) {
      if (row.status === 'processed' || row.status === 'ignored') return false
      if (row.status === 'processing' && now.getTime() - row.receivedAt.getTime() < STALE_CLAIM_MS) return false
      tx.update(webhookDeliveries)
        .set({ ...meta, status: 'processing', error: null, receivedAt: now })
        .where(eq(webhookDeliveries.id, meta.id))
        .run()
      return true
    }
    tx.insert(webhookDeliveries)
      .values({ ...meta, status: 'processing', receivedAt: now })
      .run()
    return true
  })
}

function recordOutcome(id: string, status: WebhookDeliveryStatus, error: string | null = null): void {
  try {
    getDb().update(webhookDeliveries).set({ status, error }).where(eq(webhookDeliveries.id, id)).run()
  } catch (e) {
    console.error(`[squash] webhook ${id}: could not record outcome`, e)
  }
}

const PRUNE_KEY = Symbol.for('squash.webhooks.lastPrune')
type PruneGlobal = { [PRUNE_KEY]?: number }

function pruneOldDeliveries(): void {
  const g = globalThis as PruneGlobal
  if (Date.now() - (g[PRUNE_KEY] ?? 0) < 3600_000) return
  g[PRUNE_KEY] = Date.now()
  try {
    getDb()
      .delete(webhookDeliveries)
      .where(lt(webhookDeliveries.receivedAt, new Date(Date.now() - DELIVERY_RETENTION_MS)))
      .run()
  } catch (e) {
    console.error('[squash] pruning webhook deliveries failed', e)
  }
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  return text.slice(0, 2000)
}

/** Handle one webhook request. Never throws; never echoes internal errors to the caller. */
export async function handleGitHubWebhook(request: Request, options: { budgetMs?: number } = {}): Promise<Response> {
  if (request.method !== 'POST') return reply(405, { error: 'Method not allowed.' })

  const signature = request.headers.get('x-hub-signature-256')
  if (!signature) return reply(401, { error: 'Missing signature.' })

  let body: Uint8Array
  try {
    body = await readCapped(request, MAX_WEBHOOK_BODY_BYTES)
  } catch (error) {
    if (error instanceof TooLarge) return reply(413, { error: 'Payload too large.' })
    return reply(400, { error: 'Could not read the request body.' })
  }

  const config = await getGitHubAppConfig().catch(() => null)
  if (!config) return reply(503, { error: 'The GitHub App is not configured.' })
  // Usually one secret; two for a few minutes while the admin rotates it (webhook-secret.ts).
  const secrets = acceptedWebhookSecrets(config.webhookSecret)
  if (!secrets.some((secret) => verifyWebhookSignature(secret, body, signature))) {
    return reply(401, { error: 'Invalid signature.' })
  }

  const deliveryId = request.headers.get('x-github-delivery') ?? ''
  const event = request.headers.get('x-github-event') ?? ''
  if (!DELIVERY_ID.test(deliveryId) || !EVENT_NAME.test(event)) {
    return reply(400, { error: 'Missing or malformed X-GitHub-Delivery / X-GitHub-Event.' })
  }

  let payload: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    payload = parsed as Record<string, unknown>
  } catch {
    return reply(400, { error: 'Body is not a JSON object.' })
  }

  const installation = payload.installation as { id?: unknown } | undefined
  const meta: DeliveryMeta = {
    id: deliveryId,
    event,
    action: typeof payload.action === 'string' ? payload.action.slice(0, 100) : null,
    installationId: typeof installation?.id === 'number' ? installation.id : null,
  }

  try {
    pruneOldDeliveries()
    if (!claimDelivery(meta)) return reply(200, { ok: true, duplicate: true })
  } catch (error) {
    console.error(`[squash] webhook ${deliveryId}: could not record delivery`, error)
    return reply(500, { ok: false, error: 'Webhook processing failed.' })
  }

  const work: Promise<{ ok: true; status: EventOutcome } | { ok: false }> = (async () =>
    routeWebhookEvent(event, payload))().then(
    (status) => {
      recordOutcome(deliveryId, status)
      return { ok: true as const, status }
    },
    (error: unknown) => {
      console.error(`[squash] webhook ${event}${meta.action ? `.${meta.action}` : ''} ${deliveryId} failed:`, error)
      recordOutcome(deliveryId, 'error', errorText(error))
      return { ok: false as const }
    },
  )

  let timer: ReturnType<typeof setTimeout> | undefined
  const budget = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), options.budgetMs ?? HANDLER_BUDGET_MS)
  })
  const result = await Promise.race([work, budget])
  clearTimeout(timer)

  if (result === 'timeout') return reply(202, { ok: true, status: 'processing' })
  if (!result.ok) return reply(500, { ok: false, error: 'Webhook processing failed.' })
  return reply(200, { ok: true, status: result.status })
}
