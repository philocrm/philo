import { createHash, createPublicKey, timingSafeEqual, verify, type KeyObject } from 'node:crypto'

/*
 * The WebAuthn checks Philo needs, on node:crypto alone — ADR-0039. No
 * attestation is asked for, so registration needs only the public key the
 * browser reports (`getPublicKey()`, SPKI) and the authenticator data; a
 * sign-in is one signature over authenticator data and the client data hash.
 * Post-quantum keys come first, ML-DSA-65 (-49), -87 (-50) and -44 (-48), since
 * an authenticator makes the first kind it knows (ADR-0045). The rest get
 * ES256 (-7), EdDSA (-8) or RS256 (-257), as before.
 */

export const SUPPORTED_ALGORITHMS = [-49, -50, -48, -7, -8, -257] as const

/** FIPS 204: each parameter set's public key length, and the last byte of its object identifier. */
const ML_DSA = new Map([
  [-48, { keyBytes: 1312, oid: 0x11 }],
  [-49, { keyBytes: 1952, oid: 0x12 }],
  [-50, { keyBytes: 2592, oid: 0x13 }],
])

export interface ClientCheck {
  challenge: string
  origins: readonly string[]
  rpId: string
}

export interface AuthenticatorData {
  rpIdHash: Buffer
  userPresent: boolean
  userVerified: boolean
  signCount: number
  /** Present after registration: the credential id the authenticator made. */
  credentialId?: Buffer
  /** Present after registration: the COSE key, and any extension data after it. */
  coseKey?: Buffer
}

const b64url = (value: string): Buffer => Buffer.from(value, 'base64url')

export function parseAuthenticatorData(data: Buffer): AuthenticatorData | undefined {
  if (data.length < 37) return undefined
  const flags = data[32]!
  const parsed: AuthenticatorData = {
    rpIdHash: data.subarray(0, 32),
    userPresent: (flags & 0x01) !== 0,
    userVerified: (flags & 0x04) !== 0,
    signCount: data.readUInt32BE(33),
  }
  if ((flags & 0x40) !== 0) {
    // Attested credential data: 16-byte AAGUID, 2-byte length, the id, then the COSE key.
    if (data.length < 55) return undefined
    const length = data.readUInt16BE(53)
    if (data.length < 55 + length) return undefined
    parsed.credentialId = data.subarray(55, 55 + length)
    parsed.coseKey = data.subarray(55 + length)
  }
  return parsed
}

const uint16 = (value: number): number[] => [value >> 8, value & 0xff]

/**
 * An ML-DSA key out of its COSE form, as SPKI DER, or undefined when it is not
 * one of that algorithm. WebAuthn fixes the bytes before the key: canonical
 * CBOR, and only the required members, `{1: 7 (AKP), 3: alg, -1: key}` (RFC 9964).
 */
function mlDsaSpki(coseKey: Buffer, algorithm: number): Buffer | undefined {
  const set = ML_DSA.get(algorithm)
  if (set === undefined) return undefined
  const { keyBytes, oid } = set
  const head = Buffer.from([0xa3, 0x01, 0x07, 0x03, 0x38, -1 - algorithm, 0x20, 0x59, ...uint16(keyBytes)])
  if (coseKey.length < head.length + keyBytes || !coseKey.subarray(0, head.length).equals(head)) return undefined
  // SEQUENCE { SEQUENCE { OID 2.16.840.1.101.3.4.3.x }, BIT STRING { key } }
  const spkiHead = Buffer.from([
    0x30, 0x82, ...uint16(keyBytes + 18),
    0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, oid,
    0x03, 0x82, ...uint16(keyBytes + 1), 0x00,
  ])
  return Buffer.concat([spkiHead, coseKey.subarray(head.length, head.length + keyBytes)])
}

function sameBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b)
}

/** The client data says what was asked, where, and for which ceremony. */
function checkClientData(clientDataJSON: Buffer, type: string, expected: ClientCheck): boolean {
  let client: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown }
  try {
    client = JSON.parse(clientDataJSON.toString('utf8')) as typeof client
  } catch {
    return false
  }
  if (client.type !== type || client.crossOrigin === true) return false
  if (typeof client.challenge !== 'string' || typeof client.origin !== 'string') return false
  if (!sameBytes(b64url(client.challenge), b64url(expected.challenge))) return false
  return expected.origins.includes(client.origin)
}

function checkAuthenticator(data: AuthenticatorData, expected: ClientCheck, needVerified: boolean): boolean {
  const rpIdHash = createHash('sha256').update(expected.rpId).digest()
  if (!sameBytes(data.rpIdHash, rpIdHash)) return false
  if (!data.userPresent) return false
  return !needVerified || data.userVerified
}

export interface RegistrationAnswer {
  id: string
  response: {
    clientDataJSON: string
    authenticatorData: string
    /** Null when the browser does not know the key's algorithm, as for ML-DSA in most of them. */
    publicKey: string | null
    publicKeyAlgorithm: number
    transports?: string[]
  }
}

export interface NewCredential {
  id: string
  /** SPKI DER, base64url. */
  publicKey: string
  algorithm: number
  signCount: number
  transports: string[]
}

/** The credential a registration answer makes, or undefined if any check fails. */
export function verifyRegistration(answer: RegistrationAnswer, expected: ClientCheck): NewCredential | undefined {
  const { response } = answer
  if (typeof response?.clientDataJSON !== 'string' || typeof response.authenticatorData !== 'string') return undefined
  const algorithm = response.publicKeyAlgorithm
  if (!SUPPORTED_ALGORITHMS.includes(algorithm as never)) return undefined
  if (!checkClientData(b64url(response.clientDataJSON), 'webauthn.create', expected)) return undefined
  const data = parseAuthenticatorData(b64url(response.authenticatorData))
  if (data?.credentialId === undefined || !checkAuthenticator(data, expected, false)) return undefined
  if (data.credentialId.toString('base64url') !== answer.id) return undefined
  const publicKey = ML_DSA.has(algorithm)
    ? mlDsaSpki(data.coseKey!, algorithm)?.toString('base64url')
    : response.publicKey
  if (typeof publicKey !== 'string') return undefined
  try {
    keyOf(publicKey)
  } catch {
    return undefined
  }
  return {
    id: answer.id,
    publicKey,
    algorithm,
    signCount: data.signCount,
    transports: (response.transports ?? []).filter((one) => typeof one === 'string').slice(0, 8),
  }
}

export interface AssertionAnswer {
  id: string
  response: { clientDataJSON: string; authenticatorData: string; signature: string }
}

function keyOf(spki: string): KeyObject {
  return createPublicKey({ key: b64url(spki), format: 'der', type: 'spki' })
}

/**
 * The new signature count when a sign-in answer checks out, or undefined. A
 * count that goes backwards, for an authenticator that keeps one, means a
 * cloned key and is refused.
 */
export function verifyAssertion(
  answer: AssertionAnswer,
  credential: { publicKey: string; algorithm: number; signCount: number },
  expected: ClientCheck,
  needVerified: boolean,
): number | undefined {
  const { response } = answer
  if (
    typeof response?.clientDataJSON !== 'string' ||
    typeof response.authenticatorData !== 'string' ||
    typeof response.signature !== 'string'
  ) {
    return undefined
  }
  const clientData = b64url(response.clientDataJSON)
  const authenticatorData = b64url(response.authenticatorData)
  if (!checkClientData(clientData, 'webauthn.get', expected)) return undefined
  const data = parseAuthenticatorData(authenticatorData)
  if (data === undefined || !checkAuthenticator(data, expected, needVerified)) return undefined
  if ((data.signCount !== 0 || credential.signCount !== 0) && data.signCount <= credential.signCount) return undefined
  const signed = Buffer.concat([authenticatorData, createHash('sha256').update(clientData).digest()])
  const signature = b64url(response.signature)
  let ok: boolean
  try {
    const key = keyOf(credential.publicKey)
    if (credential.algorithm === -7) ok = verify('sha256', signed, { key, dsaEncoding: 'der' }, signature)
    else if (credential.algorithm === -257) ok = verify('sha256', signed, key, signature)
    else if (credential.algorithm === -8 || ML_DSA.has(credential.algorithm)) ok = verify(null, signed, key, signature)
    else ok = false
  } catch {
    ok = false
  }
  return ok ? data.signCount : undefined
}
