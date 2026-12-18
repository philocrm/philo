import { defineConfig } from 'drizzle-kit'

/**
 * Authoring-time only, like drizzle.config.ts: `npm run db:generate:pg` diffs
 * the Postgres schema against its own migration history in `drizzle-pg/`.
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/pg/schema.ts',
  out: './drizzle-pg',
})
