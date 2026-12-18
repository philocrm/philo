import { afterEach, describe, expect, it, vi } from 'vitest'
import { createExternalIdp } from '../src/auth/external-idp.ts'
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  hashPassword,
  verifyPassword,
} from '../src/auth/password.ts'
import { ConcurrencyGate, FailureThrottle } from '../src/auth/rate-limit.ts'

describe('password hashing', () => {
  it('produces an argon2id hash that verifies', async () => {
    const hash = await hashPassword('correct-horse-battery-staple')
    expect(hash).toMatch(/^\$argon2id\$/)
    await expect(verifyPassword(hash, 'correct-horse-battery-staple')).resolves.toBe(true)
  })

  it('rejects the wrong password', async () => {
    const hash = await hashPassword('correct-horse-battery-staple')
    await expect(verifyPassword(hash, 'correct-horse-battery-stapl')).resolves.toBe(false)
  })

  it('salts, so the same password hashes differently every time', async () => {
    const [first, second] = await Promise.all([hashPassword('same-password-twice'), hashPassword('same-password-twice')])
    expect(first).not.toBe(second)
  })

  it('treats a malformed stored hash as a failed login rather than throwing', async () => {
    await expect(verifyPassword('not-a-hash', 'correct-horse-battery-staple')).resolves.toBe(false)
    await expect(verifyPassword('', 'correct-horse-battery-staple')).resolves.toBe(false)
  })

  it('bounds the password length it will hash', () => {
    expect(MIN_PASSWORD_LENGTH).toBeGreaterThanOrEqual(12)
    expect(MAX_PASSWORD_LENGTH).toBeGreaterThan(MIN_PASSWORD_LENGTH)
  })
})

describe('FailureThrottle', () => {
  const OPTIONS = { windowMs: 60_000, freeAttempts: 2, baseDelayMs: 100, maxDelayMs: 800 }

  function throttle(): FailureThrottle {
    return new FailureThrottle(OPTIONS)
  }

  it('charges nothing for a key that has never been used', () => {
    expect(throttle().delayFor('a', 0)).toBe(0)
  })

  it('charges nothing within the free allowance', () => {
    const t = throttle()
    t.recordAttempt('a', 0)
    expect(t.delayFor('a', 0)).toBe(0)
    t.recordAttempt('a', 0)
    expect(t.delayFor('a', 0)).toBe(0)
  })

  it('doubles the delay per attempt past the allowance, up to the ceiling', () => {
    const t = throttle()
    for (let i = 0; i < OPTIONS.freeAttempts; i += 1) t.recordAttempt('a', 0)

    const delays: number[] = []
    for (let i = 0; i < 6; i += 1) {
      t.recordAttempt('a', 0)
      delays.push(t.delayFor('a', 0))
    }
    expect(delays).toEqual([100, 200, 400, 800, 800, 800])
  })

  /**
   * The property that makes this safe to run in front of the only credential:
   * however many attempts a key has made, the answer is a wait, never a refusal.
   */
  it('never reports an unbounded wait', () => {
    const t = throttle()
    for (let i = 0; i < 1000; i += 1) t.recordAttempt('a', 0)
    expect(t.delayFor('a', 0)).toBe(OPTIONS.maxDelayMs)
  })

  it('keys independently', () => {
    const t = throttle()
    for (let i = 0; i < 5; i += 1) t.recordAttempt('a', 0)
    expect(t.delayFor('a', 0)).toBeGreaterThan(0)
    expect(t.delayFor('b', 0)).toBe(0)
  })

  it('forgives once the window closes', () => {
    const t = throttle()
    for (let i = 0; i < 5; i += 1) t.recordAttempt('a', 0)
    expect(t.delayFor('a', OPTIONS.windowMs - 1)).toBeGreaterThan(0)
    expect(t.delayFor('a', OPTIONS.windowMs)).toBe(0)
  })

  it('restarts the window on each attempt, so pacing does not earn a free budget', () => {
    const t = throttle()
    for (let i = 0; i < 5; i += 1) t.recordAttempt('a', 0)
    // An attempt just before the window would have closed carries it forward.
    t.recordAttempt('a', OPTIONS.windowMs - 1)
    expect(t.delayFor('a', OPTIONS.windowMs)).toBeGreaterThan(0)
  })

  it('clears a key on reset, so a success wipes the accumulated delay', () => {
    const t = throttle()
    for (let i = 0; i < 5; i += 1) t.recordAttempt('a', 0)
    t.reset('a')
    expect(t.delayFor('a', 0)).toBe(0)
  })

  it('keeps an open window however many other keys arrive after it', () => {
    const t = throttle()
    for (let i = 0; i < 5; i += 1) t.recordAttempt('ip:attacker', 0)
    const before = t.delayFor('ip:attacker', 0)
    expect(before).toBeGreaterThan(0)

    for (let i = 0; i < 5000; i += 1) t.recordAttempt(`email:${i}@example.com`, 1)

    expect(t.delayFor('ip:attacker', 2)).toBe(before)
    expect(t.recordAttempt('ip:attacker', 2)).toBeGreaterThan(before)
  })

  it('charges the ceiling to a new key while every slot holds an open window', () => {
    const t = throttle()
    for (let i = 0; i < 5000; i += 1) t.recordAttempt(`email:${i}@example.com`, 0)

    expect(t.recordAttempt('email:new@example.com', 0)).toBe(OPTIONS.maxDelayMs)
    expect(t.delayFor('email:new@example.com', 0)).toBe(OPTIONS.maxDelayMs)
    // The first keys kept their windows rather than being dropped for later ones.
    expect(t.delayFor('email:0@example.com', 0)).toBe(0)
    expect(t.recordAttempt('email:0@example.com', 0)).toBe(0)
    expect(t.recordAttempt('email:0@example.com', 0)).toBe(OPTIONS.baseDelayMs)
  })

  it('makes room again once windows close', () => {
    const t = throttle()
    for (let i = 0; i < 5000; i += 1) t.recordAttempt(`email:${i}@example.com`, 0)

    expect(t.recordAttempt('email:new@example.com', OPTIONS.windowMs)).toBe(0)
    expect(t.delayFor('email:other@example.com', OPTIONS.windowMs)).toBe(0)
  })
})

describe('ConcurrencyGate', () => {
  it('admits up to the limit and refuses past it', () => {
    const gate = new ConcurrencyGate(2)
    expect(gate.tryAcquire()).toBe(true)
    expect(gate.tryAcquire()).toBe(true)
    expect(gate.tryAcquire()).toBe(false)
  })

  it('frees a slot on release', () => {
    const gate = new ConcurrencyGate(1)
    expect(gate.tryAcquire()).toBe(true)
    expect(gate.tryAcquire()).toBe(false)
    gate.release()
    expect(gate.tryAcquire()).toBe(true)
  })

  it('does not accumulate credit from extra releases', () => {
    const gate = new ConcurrencyGate(1)
    gate.release()
    gate.release()
    expect(gate.tryAcquire()).toBe(true)
    expect(gate.tryAcquire()).toBe(false)
  })
})

/** A provider whose every answer is this discovery document. */
function discovery(document: Record<string, unknown>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(document))
}

describe('external IdP discovery', () => {
  const ISSUER = 'https://idp.example.com/realms/philo'
  const config = { issuer: ISSUER, audience: undefined, clientId: 'web', agentClientIds: [], scope: 'openid', resource: [] }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('reads the userinfo endpoint from the discovery document, once', async () => {
    const fetchSpy = discovery({ jwks_uri: `${ISSUER}/certs`, userinfo_endpoint: `${ISSUER}/userinfo` })
    const idp = createExternalIdp(config)

    expect(await idp.userinfoEndpoint()).toBe(`${ISSUER}/userinfo`)
    expect(await idp.userinfoEndpoint()).toBe(`${ISSUER}/userinfo`)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(String(fetchSpy.mock.calls[0]![0])).toBe(`${ISSUER}/.well-known/openid-configuration`)
  })

  it.each([
    ['names none', {}],
    ['names something that is not a URL', { userinfo_endpoint: 'not a url' }],
    ['names something that is not a string', { userinfo_endpoint: 42 }],
  ])('has no userinfo endpoint when discovery %s', async (_label, extra) => {
    discovery({ jwks_uri: `${ISSUER}/certs`, ...extra })
    expect(await createExternalIdp(config).userinfoEndpoint()).toBeUndefined()
  })

  it('retries a failed discovery on the next call', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ jwks_uri: `${ISSUER}/certs`, userinfo_endpoint: `${ISSUER}/userinfo` }))
    const idp = createExternalIdp(config)

    await expect(idp.userinfoEndpoint()).rejects.toThrow(/503/)
    expect(await idp.userinfoEndpoint()).toBe(`${ISSUER}/userinfo`)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })
})
