import type { TenantContext } from '@philo/contracts'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Db } from './index.ts'

/**
 * What a query runs on — ADR-0028: the database, or the transaction a caller
 * is inside. On SQLite both are the one connection, so the type is the same;
 * the Postgres backend will make it a union of the two.
 */
export type Executor = Db

/** The SQLite transaction this async context is inside, if any. */
const open = new AsyncLocalStorage<Db>()
/** One writer at a time per connection: the tail of each database's queue. */
const queues = new WeakMap<Db, Promise<unknown>>()

/**
 * Runs `work` in one transaction — ADR-0028. Commits when it resolves, rolls
 * back when it throws. A call made inside another on the same database joins
 * the outer transaction rather than nesting.
 *
 * On SQLite, `BEGIN IMMEDIATE` takes the write lock up front, so a read made
 * to decide a write (a quota, a duplicate check) cannot go stale before the
 * write commits. The connection is shared with every other request, so
 * `work` must await only queries: a timer, a fetch or a file write inside it
 * would let another request's statements run in this transaction. Do that
 * work before or after.
 */
export async function transaction<T>(
  ctx: Pick<TenantContext<Db>, 'db'>,
  work: (tx: Executor) => Promise<T>,
): Promise<T> {
  const { db } = ctx
  if (open.getStore() === db) return work(db)

  const previous = queues.get(db) ?? Promise.resolve()
  let release!: () => void
  const done = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => done)
  queues.set(db, tail)
  await previous

  const client = db.$client
  try {
    client.exec('BEGIN IMMEDIATE')
    let result: T
    try {
      result = await open.run(db, () => work(db))
    } catch (error: unknown) {
      if (client.inTransaction) client.exec('ROLLBACK')
      throw error
    }
    client.exec('COMMIT')
    return result
  } finally {
    release()
    if (queues.get(db) === tail) queues.delete(db)
  }
}
