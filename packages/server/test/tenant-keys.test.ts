import { eq } from 'drizzle-orm'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { settings } from '../src/db/schema.ts'
import { generateSigningKey, SIGNING_KEY_FILENAME } from '../src/oauth/signing-key.ts'
import { generateVapidKeys, VAPID_KEYS_FILENAME } from '../src/push/keys.ts'
import { loadTenantKeys, SIGNING_KEY_SETTING, VAPID_KEYS_SETTING } from '../src/tenancy/keys.ts'
import { cleanupTestApps, createTestApp, type TestApp } from './support/app.ts'

const dirs: string[] = []

afterEach(async () => {
  await cleanupTestApps()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'philo-keys-'))
  dirs.push(dir)
  return dir
}

async function setting(testApp: TestApp, key: string): Promise<string | undefined> {
  const [row] = await testApp.db.select({ value: settings.value }).from(settings).where(eq(settings.key, key))
  return row?.value
}

async function clearKeys(testApp: TestApp): Promise<void> {
  for (const key of [SIGNING_KEY_SETTING, VAPID_KEYS_SETTING]) await testApp.db.delete(settings).where(eq(settings.key, key))
}

describe("a tenant's keys (ADR-0029)", () => {
  it('are generated into settings once and read back after', async () => {
    const testApp = await createTestApp()
    const { signing, vapid } = testApp.tenant.keys
    expect(signing.publicJwk).toMatchObject({ kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig' })
    expect(signing.publicJwk).not.toHaveProperty('d')
    expect(vapid.generated).toBe(true)
    expect(vapid.keys.publicKey).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(JSON.parse((await setting(testApp, VAPID_KEYS_SETTING))!)).toEqual(vapid.keys)
    expect(JSON.parse((await setting(testApp, SIGNING_KEY_SETTING))!)).toMatchObject({ kty: 'EC', d: expect.any(String) })

    const again = await loadTenantKeys(testApp.db, testApp.dataDir)
    expect(again.signing.kid).toBe(signing.kid)
    expect(again.vapid).toEqual({ keys: vapid.keys, generated: false })
  })

  it('import the key files an older release left in the data dir, and leave them there', async () => {
    const testApp = await createTestApp()
    await clearKeys(testApp)
    const dir = tempDir()
    const signing = generateSigningKey()
    const vapid = generateVapidKeys()
    writeFileSync(join(dir, SIGNING_KEY_FILENAME), signing.stored)
    writeFileSync(join(dir, VAPID_KEYS_FILENAME), JSON.stringify(vapid))

    const keys = await loadTenantKeys(testApp.db, dir)
    expect(keys.signing.kid).toBe(signing.key.kid)
    // Imported, not new: the browsers' subscriptions still match.
    expect(keys.vapid).toEqual({ keys: vapid, generated: false })
    expect(JSON.parse((await setting(testApp, VAPID_KEYS_SETTING))!)).toEqual(vapid)
  })

  // A process killed mid-write left a partial file; refusing to start behind it fixes nothing.
  it.each([
    ['empty', ''],
    ['malformed', '{not json'],
    ['missing the private key', '{"publicKey":"abc"}'],
  ])('replace an unusable (%s) key, in a file or in settings', async (_label, contents) => {
    const testApp = await createTestApp()
    await clearKeys(testApp)
    const dir = tempDir()
    writeFileSync(join(dir, SIGNING_KEY_FILENAME), contents)
    writeFileSync(join(dir, VAPID_KEYS_FILENAME), contents)
    const fromFiles = await loadTenantKeys(testApp.db, dir)
    expect(fromFiles.vapid.generated).toBe(true)

    await testApp.db.update(settings).set({ value: contents }).where(eq(settings.key, VAPID_KEYS_SETTING))
    await testApp.db.update(settings).set({ value: contents }).where(eq(settings.key, SIGNING_KEY_SETTING))
    const replaced = await loadTenantKeys(testApp.db, undefined)
    expect(replaced.vapid.generated).toBe(true)
    expect(replaced.signing.kid).not.toBe(fromFiles.signing.kid)
  })

  it('differ between instances', async () => {
    const [a, b] = [await createTestApp(), await createTestApp()]
    expect(a.tenant.keys.signing.kid).not.toBe(b.tenant.keys.signing.kid)
    expect(a.tenant.keys.vapid.keys.publicKey).not.toBe(b.tenant.keys.vapid.keys.publicKey)
  })
})
