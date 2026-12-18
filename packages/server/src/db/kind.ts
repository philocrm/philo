/**
 * Which database this process runs on — ADR-0027: `PHILO_DB`, `sqlite` unless
 * set. Read once, at import, because the table objects services import are
 * chosen by it (./schema.ts) and a process never switches.
 */
export type DbKind = 'sqlite' | 'postgres'

function readKind(value: string | undefined): DbKind {
  if (value === undefined || value === '' || value === 'sqlite') return 'sqlite'
  if (value === 'postgres') return 'postgres'
  throw new Error(`PHILO_DB must be "sqlite" or "postgres", not "${value}"`)
}

export const DB_KIND: DbKind = readKind(process.env['PHILO_DB'])
