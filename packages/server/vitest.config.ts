import { defineConfig } from 'vitest/config'

const postgres = process.env['PHILO_DB'] === 'postgres'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // These open the SQLite file directly to test its opener and migrations;
    // test/pg-schema.test.ts covers the Postgres ones.
    exclude: postgres ? ['test/db.test.ts', 'test/migrate.test.ts'] : [],
    // Postgres runs (PHILO_DB=postgres) copy each test's database from a
    // template this prepares; on SQLite it does nothing.
    globalSetup: ['test/support/postgres-setup.ts'],
    // Several tests build whole databases; five seconds is too short on a busy machine.
    testTimeout: 20_000,
  },
})
