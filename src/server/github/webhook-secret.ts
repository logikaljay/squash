import type { getDb, Tx } from '../db/client'
import { deleteInstanceValue, readInstanceValue, writeInstanceValue } from '../instance/store'

// Webhook secret rotation state (architecture §6, "Managing the connection"). Rotating the secret
// changes two places that cannot be updated atomically: the App's webhook on GitHub and squash's
// stored config. While a rotation is under way the receiver accepts more than one secret, so a
// failure halfway never leaves GitHub and squash disagreeing:
//
//   pending   the new secret, accepted from before squash asks GitHub to use it until it is saved
//             as the App's webhook secret (or dropped because GitHub definitely refused it).
//   previous  the old secret, accepted for a few minutes after the switch, for deliveries GitHub
//             signed before it changed (and retries of them).

export const ROTATION_KEY = 'github_webhook_secret_rotation'
/** How long the old secret keeps working after a rotation. */
export const PREVIOUS_SECRET_GRACE_MS = 10 * 60_000

export interface RotationState {
  pending?: string
  previous?: { secret: string; until: number }
}

export function readRotation(): RotationState {
  return readInstanceValue<RotationState>(ROTATION_KEY) ?? {}
}

export function writeRotation(state: RotationState): void {
  if (!state.pending && !state.previous) deleteInstanceValue(ROTATION_KEY)
  else writeInstanceValue(ROTATION_KEY, state)
}

export function clearRotation(db?: ReturnType<typeof getDb> | Tx): void {
  deleteInstanceValue(ROTATION_KEY, db)
}

/** Every secret a delivery may be signed with right now; the App's own first. */
export function acceptedWebhookSecrets(current: string, now = Date.now()): string[] {
  const rotation = readRotation()
  const out = [current]
  if (rotation.pending && rotation.pending !== current) out.push(rotation.pending)
  if (rotation.previous && rotation.previous.until > now && rotation.previous.secret !== current) {
    out.push(rotation.previous.secret)
  }
  return out
}
