import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { verifyAssertion, verifyRegistration } from '../src/auth/webauthn.ts'
import { newFakePasskey, register } from './support/authenticator.ts'

// The WebAuthn checks on node:crypto — ADR-0039.

const RP = 'crm.example.com'
const ORIGIN = 'https://crm.example.com'
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')
const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest()

function answer(
  key: KeyObject,
  algorithm: 'es256' | 'eddsa' | 'rs256',
  options: { challenge: string; rpId?: string; origin?: string; count?: number; verified?: boolean },
) {
  const count = Buffer.alloc(4)
  count.writeUInt32BE(options.count ?? 0)
  const authData = Buffer.concat([
    sha256(options.rpId ?? RP),
    Buffer.from([0x01 | (options.verified === false ? 0 : 0x04)]),
    count,
  ])
  const clientData = Buffer.from(
    JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin: options.origin ?? ORIGIN }),
  )
  const signed = Buffer.concat([authData, sha256(clientData)])
  const signature = algorithm === 'eddsa' ? sign(null, signed, key) : sign('sha256', signed, key)
  return {
    id: 'x',
    response: { clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(signature) },
  }
}

const spki = (key: KeyObject) => b64(createPublicKey(key).export({ format: 'der', type: 'spki' }))
const expected = (challenge: string) => ({ challenge, origins: [ORIGIN], rpId: RP })

describe('verifyAssertion', () => {
  const challenge = b64(randomBytes(32))

  it('checks ES256, EdDSA and RS256 signatures', () => {
    const cases = [
      ['es256', -7, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey],
      ['eddsa', -8, generateKeyPairSync('ed25519').privateKey],
      ['rs256', -257, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey],
    ] as const
    for (const [name, algorithm, key] of cases) {
      const credential = { publicKey: spki(key), algorithm, signCount: 0 }
      expect(verifyAssertion(answer(key, name, { challenge }), credential, expected(challenge), true), name).toBe(0)
    }
  })

  it('refuses another origin, another site, another challenge, a forged signature, or no user check when one is needed', () => {
    const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
    const credential = { publicKey: spki(key), algorithm: -7, signCount: 0 }
    const check = (built: ReturnType<typeof answer>, needVerified = true) =>
      verifyAssertion(built, credential, expected(challenge), needVerified)
    expect(check(answer(key, 'es256', { challenge, origin: 'https://evil.example' }))).toBeUndefined()
    expect(check(answer(key, 'es256', { challenge, rpId: 'evil.example' }))).toBeUndefined()
    expect(check(answer(key, 'es256', { challenge: b64(randomBytes(32)) }))).toBeUndefined()
    expect(check(answer(other, 'es256', { challenge }))).toBeUndefined()
    expect(check(answer(key, 'es256', { challenge, verified: false }))).toBeUndefined()
    expect(check(answer(key, 'es256', { challenge, verified: false }), false)).toBe(0)
  })

  it('refuses a signature count that goes backwards, the sign of a cloned key', () => {
    const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
    const credential = { publicKey: spki(key), algorithm: -7, signCount: 5 }
    expect(verifyAssertion(answer(key, 'es256', { challenge, count: 5 }), credential, expected(challenge), true)).toBe(
      undefined,
    )
    expect(verifyAssertion(answer(key, 'es256', { challenge, count: 6 }), credential, expected(challenge), true)).toBe(
      6,
    )
  })
})

describe('verifyRegistration', () => {
  it('takes the reported key when the authenticator data names the same credential', () => {
    const challenge = b64(randomBytes(32))
    const built = register(newFakePasskey(), { challenge, rp: { id: RP } }, ORIGIN)
    expect(verifyRegistration(built, expected(challenge))).toMatchObject({ id: built.id, algorithm: -7 })
    expect(verifyRegistration({ ...built, id: b64(randomBytes(16)) }, expected(challenge))).toBeUndefined()
    expect(verifyRegistration(built, { ...expected(challenge), origins: ['https://other.example'] })).toBeUndefined()
    const unsupported = { ...built, response: { ...built.response, publicKeyAlgorithm: -999 } }
    expect(verifyRegistration(unsupported, expected(challenge))).toBeUndefined()
  })
})
