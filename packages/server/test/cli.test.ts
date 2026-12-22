import { afterEach, describe, expect, it } from 'vitest'
import { listAudit } from '../src/audit/service.ts'
import { runCli } from '../src/cli/main.ts'
import { totpFactors, users } from '../src/db/schema.ts'
import { ADMIN_EMAIL, TEST_PUBLIC_BASE_URL, cleanupTestApps, createTestApp, setupAdmin } from './support/app.ts'

afterEach(async () => {
  await cleanupTestApps()
})

async function run(args: string[], env: NodeJS.ProcessEnv) {
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(args, env, { out: (line) => out.push(line), err: (line) => err.push(line) })
  return { code, out, err }
}

describe('philo reset-link', () => {
  it('prints a working reset link for an address', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const env = { ...testApp.env, PHILO_PUBLIC_BASE_URL: TEST_PUBLIC_BASE_URL }

    const { code, out } = await run(['reset-link', ADMIN_EMAIL.toUpperCase()], env)
    expect(code).toBe(0)
    const url = new URL(out[0]!)
    expect(url.origin).toBe(TEST_PUBLIC_BASE_URL)

    const res = await testApp.app.request(url.pathname, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: TEST_PUBLIC_BASE_URL },
      body: new URLSearchParams({ password: 'a-recovered-password' }).toString(),
    })
    expect(res.status).toBe(302)
  })

  it('says so for an unknown address and bad usage', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const env = { ...testApp.env, PHILO_PUBLIC_BASE_URL: TEST_PUBLIC_BASE_URL }
    expect((await run(['reset-link', 'nobody@example.com'], env)).code).toBe(1)
    expect((await run(['reset-link'], env)).code).toBe(2)
    expect((await run(['something-else', ADMIN_EMAIL], env)).code).toBe(2)
  })
})

describe('philo reset-two-step', () => {
  it('turns off an account’s two-step sign-in and logs it', async () => {
    const testApp = await createTestApp()
    await setupAdmin(testApp)
    const [admin] = await testApp.db.select({ id: users.id }).from(users)
    await testApp.db.insert(totpFactors).values({ userId: admin!.id, secret: 'JBSWY3DPEHPK3PXP', confirmedAt: new Date() })
    const env = { ...testApp.env, PHILO_PUBLIC_BASE_URL: TEST_PUBLIC_BASE_URL }

    expect((await run(['reset-two-step', ADMIN_EMAIL], env)).code).toBe(0)
    expect(await testApp.db.select().from(totpFactors)).toEqual([])
    expect((await listAudit(testApp.db)).map((entry) => entry.action)).toEqual(['philo reset-two-step'])
    expect((await run(['reset-two-step', ADMIN_EMAIL], env)).code).toBe(1)
  })
})
