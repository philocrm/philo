import { describe, expect, it } from 'vitest'
import { SlotCeiling, StreamSlots } from '../src/sse.ts'

describe('stream slots across tenants (ADR-0030)', () => {
  it("refuses a stream once the process's ceiling is reached, whichever tenant holds the rest", () => {
    const ceiling = new SlotCeiling(2)
    const acme = new StreamSlots(16, 64, ceiling)
    const globex = new StreamSlots(16, 64, ceiling)

    const one = acme.acquire(1)
    const two = globex.acquire(1)
    expect(one).toBeDefined()
    expect(two).toBeDefined()
    expect(acme.acquire(2)).toBeUndefined()

    two!()
    expect(acme.acquire(2)).toBeDefined()
  })

  it("does not take a shared slot when the tenant's own limit refuses", () => {
    const ceiling = new SlotCeiling(1)
    const acme = new StreamSlots(1, 64, ceiling)
    const globex = new StreamSlots(16, 64, ceiling)
    const held = acme.acquire(7)

    expect(acme.acquire(7)).toBeUndefined()
    held!()
    held!() // a second release gives nothing back twice
    expect(globex.acquire(1)).toBeDefined()
    expect(globex.acquire(2)).toBeUndefined()
  })

  it('keeps per-user counts per tenant, since user ids repeat across tenants', () => {
    const ceiling = new SlotCeiling(64)
    const acme = new StreamSlots(1, 64, ceiling)
    const globex = new StreamSlots(1, 64, ceiling)

    expect(acme.acquire(1)).toBeDefined()
    expect(globex.acquire(1)).toBeDefined()
  })
})
