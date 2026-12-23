import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'

/*
 * A software passkey for tests: what a phone or a security key does when a
 * page calls navigator.credentials, with no attestation and an ES256 key, or an
 * ML-DSA one whose key the browser can't read (`getPublicKey()` is null).
 */

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')
const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest()

export interface FakePasskey {
  credentialId: Uint8Array
  privateKey: KeyObject
  /** Whether the device checks who holds it (a PIN or a fingerprint). */
  verifiesUser: boolean
  /** COSE algorithm. */
  algorithm: number
}

export const ML_DSA_NAMES = { [-48]: 'ml-dsa-44', [-49]: 'ml-dsa-65', [-50]: 'ml-dsa-87' } as const
export type MlDsaAlgorithm = keyof typeof ML_DSA_NAMES

export function newFakePasskey(verifiesUser = true, algorithm: -7 | MlDsaAlgorithm = -7): FakePasskey {
  const privateKey =
    algorithm === -7
      ? generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
      : generateMlDsaKey(algorithm)
  return { credentialId: randomBytes(16), privateKey, verifiesUser, algorithm }
}

export function generateMlDsaKey(algorithm: MlDsaAlgorithm): KeyObject {
  return generateKeyPairSync(ML_DSA_NAMES[algorithm] as 'ml-dsa-65').privateKey
}

/** `{1: 7, 3: alg, -1: key}` in canonical CBOR — RFC 9964. */
function mlDsaCoseKey(key: FakePasskey): Buffer {
  const { pub } = createPublicKey(key.privateKey).export({ format: 'jwk' }) as { pub: string }
  const bytes = Buffer.from(pub, 'base64url')
  const length = Buffer.alloc(2)
  length.writeUInt16BE(bytes.length)
  return Buffer.concat([Buffer.from([0xa3, 1, 7, 3, 0x38, -1 - key.algorithm, 0x20, 0x59]), length, bytes])
}

function flags(key: FakePasskey, attested: boolean): number {
  return 0x01 | (key.verifiesUser ? 0x04 : 0) | (attested ? 0x40 : 0)
}

function clientData(type: string, challenge: string, origin: string): Buffer {
  return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
}

/** The answer to registration options, as the browser serializes it (getPublicKey(), getAuthenticatorData()). */
export function register(key: FakePasskey, options: { challenge: string; rp: { id: string } }, origin: string) {
  const credLength = Buffer.alloc(2)
  credLength.writeUInt16BE(key.credentialId.length)
  // Philo reads the COSE key after the id only for ML-DSA; for the rest it takes the SPKI key.
  const authData = Buffer.concat([
    sha256(options.rp.id),
    Buffer.from([flags(key, true)]),
    Buffer.alloc(4),
    Buffer.alloc(16),
    credLength,
    key.credentialId,
    ...(key.algorithm === -7 ? [] : [mlDsaCoseKey(key)]),
  ])
  const publicKey = createPublicKey(key.privateKey).export({ format: 'der', type: 'spki' })
  return {
    id: b64(key.credentialId),
    rawId: b64(key.credentialId),
    type: 'public-key' as const,
    clientExtensionResults: {},
    response: {
      clientDataJSON: b64(clientData('webauthn.create', options.challenge, origin)),
      authenticatorData: b64(authData),
      publicKey: key.algorithm === -7 ? b64(publicKey) : null,
      publicKeyAlgorithm: key.algorithm,
      transports: ['internal'],
    },
  }
}

/** The answer to sign-in options. */
export function assert(key: FakePasskey, options: { challenge: string; rpId: string }, origin: string) {
  const authData = Buffer.concat([sha256(options.rpId), Buffer.from([flags(key, false)]), Buffer.alloc(4)])
  const data = clientData('webauthn.get', options.challenge, origin)
  const signature = sign(key.algorithm === -7 ? 'sha256' : null, Buffer.concat([authData, sha256(data)]), key.privateKey)
  return {
    id: b64(key.credentialId),
    rawId: b64(key.credentialId),
    type: 'public-key' as const,
    clientExtensionResults: {},
    response: {
      clientDataJSON: b64(data),
      authenticatorData: b64(authData),
      signature: b64(signature),
    },
  }
}
