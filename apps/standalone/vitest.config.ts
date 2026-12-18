import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url))

export default defineConfig({
  // Every workspace from source: this app is composition, and testing it
  // against stale builds would test nothing.
  resolve: {
    alias: {
      '@philo/sdk': source('../../packages/sdk/src/index.ts'),
      '@philo/server': source('../../packages/server/src/boot.ts'),
      '@philo/mcp': source('../mcp/src/app.ts'),
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
    // With PHILO_DB=postgres, the server's test support copies each test's
    // database from a template this prepares — see packages/server/test/support.
    globalSetup: ['../../packages/server/test/support/postgres-setup.ts'],
    // The chunked-body test collects garbage between samples. Without this,
    // discarded chunks still count toward heapUsed and a fix looks like the bug.
    execArgv: ['--expose-gc'],
  },
})
