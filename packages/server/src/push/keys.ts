import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import webpush from 'web-push'

/**
 * Where releases before ADR-0029 kept the pair, in PHILO_DATA_DIR. Read once,
 * to import it into the database; never written.
 */
export const VAPID_KEYS_FILENAME = 'vapid-keys.json'

/** URL-safe base64, as `generateVAPIDKeys` returns them and as the browser wants them. */
export interface VapidKeys {
  publicKey: string
  privateKey: string
}

export interface VapidKeysResult {
  keys: VapidKeys
  /**
   * Whether this call minted the pair. A subscription is bound to the key it was
   * created with, so every stored row is undeliverable once this is true — the
   * caller is expected to clear them rather than push at endpoints that can only
   * answer 403 from here on.
   */
  generated: boolean
}

function isKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/** The stored form of a pair, as JSON. Undefined for anything that is not a usable pair. */
export function parseVapidKeys(contents: string): VapidKeys | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(contents) as unknown
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const { publicKey, privateKey } = parsed as Record<string, unknown>
  if (!isKey(publicKey) || !isKey(privateKey)) return undefined
  return { publicKey, privateKey }
}

/** A new pair. ADR-0004: generated, so a self-hoster sets nothing up to get push. */
export function generateVapidKeys(): VapidKeys {
  const { publicKey, privateKey } = webpush.generateVAPIDKeys()
  return { publicKey, privateKey }
}

/**
 * The key file an older release left in `dataDir`, or undefined when there is
 * none or it is not a usable pair — a process killed mid-write leaves one.
 */
export function readLegacyVapidKeys(dataDir: string): VapidKeys | undefined {
  let contents: string
  try {
    contents = readFileSync(join(dataDir, VAPID_KEYS_FILENAME), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  return parseVapidKeys(contents)
}

/**
 * The `sub` claim in the VAPID JWT: contact information for whoever runs this
 * deployment, which a push service may use to get in touch about it. RFC 8292
 * allows any URI; `web-push` narrows that to https or mailto.
 *
 * The deployment's own URL is preferred because it identifies the instance
 * without handing a push service an operator's personal address. That leaves
 * localhost dev, where the URL is http and would be refused — the operator's
 * address is the only other contact the instance knows, and a browser will not
 * subscribe over plain http anywhere else, so this is the whole of the gap.
 */
export function vapidSubject(publicBaseUrl: string, operatorEmail: string | undefined): string | undefined {
  if (publicBaseUrl.startsWith('https://')) return publicBaseUrl
  if (operatorEmail === undefined || operatorEmail === '') return undefined
  return `mailto:${operatorEmail}`
}
