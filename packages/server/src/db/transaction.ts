import type { TenantContext } from '@philo/contracts'
import { sql } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Db } from './index.ts'
import { DB_KIND } from './kind.ts'

/**
 * What a query runs on — ADR-0028: the database, or the transaction a caller
 * is inside. On SQLite both are the one connection, so the type is the same;
 * on Postgres a transaction is its own connection, typed as the database the
 * same way the Postgres tables are typed as SQLite's (./schema.ts).
 */
export type Executor = Db

/** The transaction this async context is inside, if any, and the database it is on. */
const open = new AsyncLocalStorage<{ db: Db; tx: Executor }>()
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
 *
 * On Postgres the transaction has a connection of its own, so work inside it
 * must query `tx`, never `ctx.db`: a statement on another connection that
 * waits on a row this transaction locked would wait forever. Every
 * transaction first takes one transaction-scoped advisory lock, so write
 * transactions run one at a time across every process on the database — the
 * guarantee `BEGIN IMMEDIATE` gives on SQLite, which the quota and duplicate
 * checks above rely on.
 */
export async function transaction<T>(
  ctx: Pick<TenantContext<Db>, 'db'>,
  work: (tx: Executor) => Promise<T>,
): Promise<T> {
  const { db } = ctx
  const outer = open.getStore()
  if (outer?.db === db) return work(outer.tx)
  if (DB_KIND === 'postgres') return pgTransaction(db, work)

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
      result = await open.run({ db, tx: db }, () => work(db))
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

/** Any 64-bit key will do, so long as every Philo transaction takes the same one. */
const WRITE_LOCK = 0x7068696c6f

function pgTransaction<T>(db: Db, work: (tx: Executor) => Promise<T>): Promise<T> {
  const pg = db as unknown as NodePgDatabase
  return pg.transaction(async (pgTx) => {
    await pgTx.execute(sql`SELECT pg_advisory_xact_lock(${WRITE_LOCK})`)
    const tx = pgTx as unknown as Executor
    return open.run({ db, tx }, () => work(tx))
  })
}
