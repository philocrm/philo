import { createHash, createPrivateKey, generateKeyPairSync, type JsonWebKey, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Where releases before ADR-0029 kept the key, in PHILO_DATA_DIR. Read once,
 * to import it into the database; never written.
 */
export const SIGNING_KEY_FILENAME = 'oidc-signing-key.json'

export const ID_TOKEN_ALG = 'ES256'

/**
 * The key the built-in IdP signs id_tokens with. Only id_tokens: access
 * tokens stay opaque and database-backed (ADR-0006), so nothing that grants
 * access ever depends on this key.
 */
export interface SigningKey {
  /** RFC 7638 thumbprint, so a rotated key is told apart from its predecessor. */
  kid: string
  privateKey: KeyObject
  /** What `/oauth/jwks` publishes. */
  publicJwk: PublicJwk
}

export interface PublicJwk {
  kty: string
  crv: string
  x: string
  y: string
  kid: string
  alg: string
  use: string
}

function thumbprint(jwk: JsonWebKey): string {
  // RFC 7638 §3.2: the required members, lexicographic order, no whitespace.
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })
  return createHash('sha256').update(canonical).digest('base64url')
}

function toSigningKey(privateJwk: JsonWebKey): SigningKey {
  const privateKey = createPrivateKey({ key: privateJwk, format: 'jwk' })
  const { crv, kty, x, y } = privateJwk
  if (crv === undefined || kty === undefined || x === undefined || y === undefined) {
    throw new Error('signing key is missing a public component')
  }
  const kid = thumbprint(privateJwk)
  return { kid, privateKey, publicJwk: { crv, kty, x, y, kid, alg: ID_TOKEN_ALG, use: 'sig' } }
}

/** The stored form of a key: its private JWK, as JSON. Undefined for anything that is not a usable P-256 key. */
export function parseSigningKey(contents: string): SigningKey | undefined {
  try {
    const jwk = JSON.parse(contents) as JsonWebKey
    if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.d !== 'string') return undefined
    return toSigningKey(jwk)
  } catch {
    return undefined
  }
}

/** A new key, and the JSON to store it as. */
export function generateSigningKey(): { key: SigningKey; stored: string } {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = privateKey.export({ format: 'jwk' })
  return { key: toSigningKey(jwk), stored: JSON.stringify(jwk) }
}

/**
 * The key file an older release left in `dataDir`, as stored JSON, or
 * undefined when there is none or it is not a usable key — a process killed
 * mid-write leaves a partial one.
 */
export function readLegacySigningKey(dataDir: string): string | undefined {
  let contents: string
  try {
    contents = readFileSync(join(dataDir, SIGNING_KEY_FILENAME), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  return parseSigningKey(contents) === undefined ? undefined : contents.trim()
}
