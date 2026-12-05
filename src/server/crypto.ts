import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import { getEnv } from './env'

// AES-256-GCM encryption at rest + HMAC signing, keyed from SQUASH_SECRET via HKDF (architecture §12).
//
// Ciphertext format: `v1.<base64url(iv[12] | tag[16] | ciphertext)>`. The version prefix lets us
// rotate the scheme later without guessing.

const VERSION = 'v1'
const IV_BYTES = 12
const TAG_BYTES = 16

type Keys = { secret: string; enc: Buffer; mac: Buffer }
let cached: Keys | null = null

function keys(): Keys {
  const secret = getEnv().SQUASH_SECRET
  if (cached?.secret === secret) return cached
  const derive = (info: string) => Buffer.from(hkdfSync('sha256', secret, 'squash', info, 32))
  cached = { secret, enc: derive('squash:encrypt:v1'), mac: derive('squash:sign:v1') }
  return cached
}

export function encrypt(plaintext: string): string {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', keys().enc, iv)
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${VERSION}.${Buffer.concat([iv, tag, ct]).toString('base64url')}`
}

/** Throws if the ciphertext was tampered with, uses an unknown version, or another key. */
export function decrypt(ciphertext: string): string {
  const dot = ciphertext.indexOf('.')
  const version = ciphertext.slice(0, dot)
  if (dot < 0 || version !== VERSION) throw new Error('decrypt: unsupported ciphertext version')
  const raw = Buffer.from(ciphertext.slice(dot + 1), 'base64url')
  if (raw.length < IV_BYTES + TAG_BYTES) throw new Error('decrypt: ciphertext too short')
  const iv = raw.subarray(0, IV_BYTES)
  const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES)
  const ct = raw.subarray(IV_BYTES + TAG_BYTES)
  const decipher = createDecipheriv('aes-256-gcm', keys().enc, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
}

export function encryptJson(value: unknown): string {
  return encrypt(JSON.stringify(value))
}

export function decryptJson<T = unknown>(ciphertext: string): T {
  return JSON.parse(decrypt(ciphertext)) as T
}

function hmac(data: string): string {
  return createHmac('sha256', keys().mac).update(data).digest('base64url')
}

/**
 * Sign a short string (e.g. an OAuth/install `state`) with an expiry.
 * Format: `<base64url(payload)>.<expiresAtMs>.<hmac>`; URL-safe.
 */
export function sign(payload: string, ttlMs: number): string {
  const body = `${Buffer.from(payload, 'utf8').toString('base64url')}.${Date.now() + ttlMs}`
  return `${body}.${hmac(body)}`
}

/** Returns the payload, or null if the signature is invalid, malformed or expired. */
export function verify(token: string): string | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [encoded, exp, mac] = parts as [string, string, string]
  const body = `${encoded}.${exp}`
  if (!safeEqual(mac, hmac(body))) return null
  const expiresAt = Number(exp)
  if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return null
  return Buffer.from(encoded, 'base64url').toString('utf8')
}

/** SHA-256 hex digest. Used for session ids and setup tokens: we store only the hash. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** Cryptographically random, URL-safe token (default 32 bytes → 43 chars). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url')
}

/** Constant-time string comparison (length leaks, content does not). */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ab.length !== bb.length) {
    timingSafeEqual(ab, ab) // keep timing roughly uniform
    return false
  }
  return timingSafeEqual(ab, bb)
}
