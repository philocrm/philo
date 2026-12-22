import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'

/*
 * A software passkey for tests: what a phone or a security key does when a
 * page calls navigator.credentials, with an ES256 key and no attestation.
 */

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')
const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest()

export interface FakePasskey {
  credentialId: Uint8Array
  privateKey: KeyObject
  /** Whether the device checks who holds it (a PIN or a fingerprint). */
  verifiesUser: boolean
}

export function newFakePasskey(verifiesUser = true): FakePasskey {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  return { credentialId: randomBytes(16), privateKey, verifiesUser }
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
  // The COSE key after the id is never read by Philo, which takes the SPKI key instead.
  const authData = Buffer.concat([
    sha256(options.rp.id),
    Buffer.from([flags(key, true)]),
    Buffer.alloc(4),
    Buffer.alloc(16),
    credLength,
    key.credentialId,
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
      publicKey: b64(publicKey),
      publicKeyAlgorithm: -7,
      transports: ['internal'],
    },
  }
}

/** The answer to sign-in options. */
export function assert(key: FakePasskey, options: { challenge: string; rpId: string }, origin: string) {
  const authData = Buffer.concat([sha256(options.rpId), Buffer.from([flags(key, false)]), Buffer.alloc(4)])
  const data = clientData('webauthn.get', options.challenge, origin)
  const signature = sign('sha256', Buffer.concat([authData, sha256(data)]), key.privateKey)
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
