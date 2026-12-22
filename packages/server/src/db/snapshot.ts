import type { TenantContext } from '@philo/contracts'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { Db } from './index.ts'
import { DB_KIND } from './kind.ts'
import * as sqliteSchema from './sqlite/schema.ts'
import { transaction, type Executor } from './transaction.ts'

/** How long the snapshot connection waits on a checkpoint before giving up. */
const BUSY_TIMEOUT_MS = 5_000

/**
 * Runs `work` against one consistent view of the database that does not hold
 * up writers — ADR-0039, for backups taken while Philo runs. `work` must only
 * read.
 *
 * On SQLite that is a second, read-only connection to the same file inside a
 * read transaction: in WAL mode it sees the database as of its first read
 * while the app's own connection keeps writing. On Postgres it is a
 * `REPEATABLE READ, READ ONLY` transaction, which takes no advisory lock.
 */
export async function readSnapshot<T>(
  ctx: Pick<TenantContext<Db>, 'db'>,
  work: (snapshot: Executor) => Promise<T>,
): Promise<T> {
  if (DB_KIND === 'postgres') {
    const pg = ctx.db as unknown as NodePgDatabase
    return pg.transaction((tx) => work(tx as unknown as Executor), {
      isolationLevel: 'repeatable read',
      accessMode: 'read only',
    })
  }
  const file = ctx.db.$client.name
  // An in-memory database has no file to open twice; it is a test's, so the
  // write transaction's consistency will do.
  if (file === ':memory:' || file === '') return transaction(ctx, work)
  const connection = new Database(file, { readonly: true, fileMustExist: true })
  try {
    connection.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`)
    const snapshot = drizzle(connection, { schema: sqliteSchema }) as unknown as Executor
    connection.exec('BEGIN')
    try {
      return await work(snapshot)
    } finally {
      if (connection.inTransaction) connection.exec('COMMIT')
    }
  } finally {
    connection.close()
  }
}
