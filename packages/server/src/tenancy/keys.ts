import { eq } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { settings } from '../db/schema.ts'
import { generateSigningKey, parseSigningKey, readLegacySigningKey, type SigningKey } from '../oauth/signing-key.ts'
import { generateVapidKeys, parseVapidKeys, readLegacyVapidKeys, type VapidKeysResult } from '../push/keys.ts'

/** Settings rows that hold a tenant's keys — ADR-0029. */
export const SIGNING_KEY_SETTING = 'oidc.signing_key'
export const VAPID_KEYS_SETTING = 'push.vapid_keys'

/**
 * A tenant's keys — ADR-0029: the key the built-in IdP signs id_tokens with,
 * and the VAPID pair every push is signed with. Settings rows, so they live
 * with the tenant's data: isolated with it on Postgres, carried by
 * `philo export` and by any database backup.
 */
export interface TenantKeys {
  signing: SigningKey
  /** `generated` is true when this load minted the pair, which strands every stored subscription. */
  vapid: VapidKeysResult
}

/**
 * Reads the tenant's keys. A tenant without them takes the key files an older
 * release left in `dataDir`, once — the files stay, so a downgrade still
 * finds them — or else new keys. Two processes starting together agree: the
 * first insert wins and both read it back.
 */
export async function loadTenantKeys(db: Db, dataDir: string | undefined): Promise<TenantKeys> {
  let signing = parseSigningKey((await read(db, SIGNING_KEY_SETTING)) ?? '')
  if (signing === undefined) {
    const legacy = dataDir === undefined ? undefined : readLegacySigningKey(dataDir)
    await store(db, SIGNING_KEY_SETTING, legacy ?? generateSigningKey().stored)
    signing = parseSigningKey((await read(db, SIGNING_KEY_SETTING)) ?? '')
    if (signing === undefined) throw new Error('the stored id_token signing key is not usable')
  }

  let vapid: VapidKeysResult | undefined
  const stored = parseVapidKeys((await read(db, VAPID_KEYS_SETTING)) ?? '')
  if (stored !== undefined) vapid = { keys: stored, generated: false }
  else {
    const legacy = dataDir === undefined ? undefined : readLegacyVapidKeys(dataDir)
    const minted = legacy ?? generateVapidKeys()
    await store(db, VAPID_KEYS_SETTING, JSON.stringify(minted))
    const keys = parseVapidKeys((await read(db, VAPID_KEYS_SETTING)) ?? '')
    if (keys === undefined) throw new Error('the stored VAPID keys are not usable')
    vapid = { keys, generated: legacy === undefined && keys.publicKey === minted.publicKey }
  }
  return { signing, vapid }
}

async function read(db: Db, key: string): Promise<string | undefined> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, key)).limit(1)
  return row?.value
}

/**
 * Stores a key unless one is there. A row that is there but unusable (edited
 * by hand) is replaced: as with a damaged key file before, refusing to start
 * behind it would fix nothing.
 */
async function store(db: Db, key: string, value: string): Promise<void> {
  const existing = await read(db, key)
  if (existing === undefined) {
    await db.insert(settings).values({ key, value }).onConflictDoNothing()
    return
  }
  await db.update(settings).set({ value, updatedAt: new Date() }).where(eq(settings.key, key))
}
