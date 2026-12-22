import { ShownError } from './http.ts'
import { translate } from './i18n/index.ts'
import type { PasskeyCreationOptions, PasskeyRegistration } from '@philo/sdk'

/*
 * Making a passkey in this browser — ADR-0039. The server sends options as
 * JSON with base64url for binary; the browser wants ArrayBuffers both ways.
 */

function toBytes(value: string): Uint8Array<ArrayBuffer> {
  const text = atob(value.replaceAll('-', '+').replaceAll('_', '/'))
  const out = new Uint8Array(text.length)
  for (let index = 0; index < text.length; index++) out[index] = text.charCodeAt(index)
  return out
}

function toBase64url(buffer: ArrayBuffer): string {
  let text = ''
  for (const byte of new Uint8Array(buffer)) text += String.fromCharCode(byte)
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

export function passkeysSupported(): boolean {
  return typeof window !== 'undefined' && 'PublicKeyCredential' in window && navigator.credentials !== undefined
}

/** Asks the device for a new passkey; undefined when the person cancels. */
export async function createPasskey(options: PasskeyCreationOptions): Promise<PasskeyRegistration | undefined> {
  const credential = (await navigator.credentials.create({
    publicKey: {
      ...options,
      challenge: toBytes(options.challenge),
      user: { ...options.user, id: toBytes(options.user.id) },
      excludeCredentials: options.excludeCredentials.map((one) => ({
        ...one,
        id: toBytes(one.id),
        transports: one.transports as AuthenticatorTransport[],
      })),
    },
  })) as PublicKeyCredential | null
  if (credential === null) return undefined
  const response = credential.response as AuthenticatorAttestationResponse
  const publicKey = response.getPublicKey()
  if (publicKey === null) throw new ShownError(translate('failures', 'badPasskey'))
  return {
    id: credential.id,
    response: {
      clientDataJSON: toBase64url(response.clientDataJSON),
      authenticatorData: toBase64url(response.getAuthenticatorData()),
      publicKey: toBase64url(publicKey),
      publicKeyAlgorithm: response.getPublicKeyAlgorithm(),
      transports: response.getTransports(),
    },
  }
}
