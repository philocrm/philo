import { eq, sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { jsonArrayLength, jsonText } from '../src/db/dialect.ts'
import { DB_KIND } from '../src/db/kind.ts'
import { settings } from '../src/db/schema.ts'
import { transaction } from '../src/db/transaction.ts'
import { cleanupTestApps, createTestApp } from './support/app.ts'

afterEach(async () => {
  await cleanupTestApps()
})

async function value(db: Awaited<ReturnType<typeof createTestApp>>['db'], key: string): Promise<string | undefined> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, key)).limit(1)
  return row?.value
}

describe('transaction()', () => {
  it('commits what the work wrote once it resolves', async () => {
    const { tenant, db } = await createTestApp()
    const answer = await transaction(tenant, async (tx) => {
      await tx.insert(settings).values({ key: 'probe', value: 'kept' })
      return 42
    })
    expect(answer).toBe(42)
    expect(await value(db, 'probe')).toBe('kept')
    if (DB_KIND === 'sqlite') expect(db.$client.inTransaction).toBe(false)
  })

  it('rolls back everything the work wrote when it throws, and rethrows', async () => {
    const { tenant, db } = await createTestApp()
    await expect(
      transaction(tenant, async (tx) => {
        await tx.insert(settings).values({ key: 'probe', value: 'gone' })
        throw new Error('changed my mind')
      }),
    ).rejects.toThrow('changed my mind')
    expect(await value(db, 'probe')).toBeUndefined()
    if (DB_KIND === 'sqlite') expect(db.$client.inTransaction).toBe(false)
  })

  it('joins an outer transaction rather than nesting, so the outer rollback undoes both', async () => {
    const { tenant, db } = await createTestApp()
    await expect(
      transaction(tenant, async (tx) => {
        await transaction(tenant, async (inner) => {
          await inner.insert(settings).values({ key: 'inner', value: 'x' })
        })
        await tx.insert(settings).values({ key: 'outer', value: 'y' })
        throw new Error('undo')
      }),
    ).rejects.toThrow('undo')
    expect(await value(db, 'inner')).toBeUndefined()
    expect(await value(db, 'outer')).toBeUndefined()
  })

  it('runs overlapping transactions one after the other, so a read-then-write cannot interleave', async () => {
    const { tenant, db } = await createTestApp()
    await db.insert(settings).values({ key: 'counter', value: '0' })
    const order: string[] = []
    const bump = (name: string) =>
      transaction(tenant, async (tx) => {
        order.push(`${name} start`)
        const current = Number(await value(tx, 'counter'))
        await tx.update(settings).set({ value: String(current + 1) }).where(eq(settings.key, 'counter'))
        order.push(`${name} end`)
      })
    await Promise.all([bump('a'), bump('b'), bump('c')])
    expect(await value(db, 'counter')).toBe('3')
    // Never interleaved: each start is followed by its own end. SQLite queues
    // them in call order; on Postgres whichever connection is ready first
    // takes the lock first.
    const pairs = [0, 2, 4].map((at) => [order[at], order[at + 1]])
    for (const [start, end] of pairs) expect(end).toBe(start!.replace('start', 'end'))
    if (DB_KIND === 'sqlite') expect(order).toEqual(['a start', 'a end', 'b start', 'b end', 'c start', 'c end'])
    else expect(pairs.map(([start]) => start).toSorted()).toEqual(['a start', 'b start', 'c start'])
  })

  it('lets the next transaction run after one fails', async () => {
    const { tenant, db } = await createTestApp()
    const failed = transaction(tenant, async () => {
      throw new Error('first fails')
    })
    const next = transaction(tenant, async (tx) => {
      await tx.insert(settings).values({ key: 'after', value: 'ok' })
    })
    await expect(failed).rejects.toThrow('first fails')
    await next
    expect(await value(db, 'after')).toBe('ok')
  })
})

describe('dialect fragments', () => {
  it('reads JSON text and array lengths on either database', async () => {
    const { db } = await createTestApp()
    const doc = sql`'{"a":{"b":"text"},"list":[1,2,3]}'`
    const [row] = await db.select({ text: jsonText(doc, '$.a.b'), length: jsonArrayLength(sql`'[1,2,3]'`) }).from(settings).limit(1)
    expect(row).toEqual({ text: 'text', length: 3 })
  })
})
