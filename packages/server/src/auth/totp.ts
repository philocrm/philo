import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/*
 * Time-based one-time passwords, RFC 6238 with the defaults every
 * authenticator app uses: HMAC-SHA1, 6 digits, 30-second steps.
 */

const STEP_SECONDS = 30
const DIGITS = 6
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

/** 20 random bytes, the size RFC 4226 recommends, as base32 for the app. */
export function newTotpSecret(): string {
  return base32Encode(randomBytes(20))
}

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31]
  return out
}

export function base32Decode(text: string): Buffer {
  const clean = text.replaceAll(/[\s=-]/g, '').toUpperCase()
  const out: number[] = []
  let bits = 0
  let value = 0
  for (const char of clean) {
    const index = BASE32.indexOf(char)
    if (index === -1) throw new Error('not base32')
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

export function totpStep(now: Date): number {
  return Math.floor(now.getTime() / 1000 / STEP_SECONDS)
}

/** The code for one step. */
export function totpCode(secret: string, step: number): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const digest = createHmac('sha1', base32Decode(secret)).update(counter).digest()
  const offset = digest[digest.length - 1]! & 15
  const binary = digest.readUInt32BE(offset) & 0x7f_ff_ff_ff
  return String(binary % 10 ** DIGITS).padStart(DIGITS, '0')
}

/**
 * The step a code matches, allowing one step either side for clock drift, or
 * undefined. Steps at or before `after` are refused, so a code seen once —
 * over a shoulder or in a proxy log — can't be replayed.
 */
export function matchTotp(secret: string, code: string, now: Date, after: number | null): number | undefined {
  const given = code.replaceAll(/\s/g, '')
  if (!/^\d{6}$/.test(given)) return undefined
  const current = totpStep(now)
  for (const step of [current - 1, current, current + 1]) {
    if (after !== null && step <= after) continue
    if (timingSafeEqual(Buffer.from(totpCode(secret, step)), Buffer.from(given))) return step
  }
  return undefined
}

/** What an authenticator app reads from the QR code. */
export function totpUri(secret: string, issuer: string, account: string): string {
  const label = encodeURIComponent(`${issuer}:${account}`)
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(DIGITS),
    period: String(STEP_SECONDS),
  })
  return `otpauth://totp/${label}?${params}`
}
