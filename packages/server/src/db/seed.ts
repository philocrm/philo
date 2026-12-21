import { randomBytes } from 'node:crypto'
import { eq, isNull } from 'drizzle-orm'
import type { Db } from './index.ts'
import { transaction, type Executor } from './transaction.ts'
import { emailTemplates, intakeForms, pipelines, settings, stages } from './schema.ts'

export const DEFAULT_PIPELINE_NAME = 'Default'

/** DESIGN.md (Data model): the operator renames these in-app to their real funnel. */
export const DEFAULT_STAGES = [
  { name: 'New', isTerminal: false },
  { name: 'Contacted', isTerminal: false },
  { name: 'Qualified', isTerminal: false },
  { name: 'Closed', isTerminal: true },
] as const

/** Handlebars, rendered against the variables listed in DESIGN.md (Email). */
export const DEFAULT_EMAIL_TEMPLATES = [
  {
    trigger: 'new_lead_notify',
    subject: 'New lead: {{lead.name}}',
    body: [
      '<p>A new lead just came in.</p>',
      '<ul>',
      '  <li><strong>Name:</strong> {{lead.name}}</li>',
      '  <li><strong>Email:</strong> {{lead.email}}</li>',
      '  <li><strong>Phone:</strong> {{lead.phone}}</li>',
      '  <li><strong>Source:</strong> {{lead.source}}</li>',
      '</ul>',
      '<p><a href="{{lead_url}}">Open the lead</a></p>',
    ].join('\n'),
  },
  {
    trigger: 'new_lead_ack',
    subject: 'Thanks for getting in touch',
    body: [
      '<p>Hi {{lead.name}},</p>',
      '<p>Thanks for reaching out to {{business.name}}. We have your details and',
      'someone will be in touch shortly.</p>',
      '<p>&mdash; {{business.name}}</p>',
    ].join('\n'),
  },
] as const

/**
 * What every funnel starts with: the default stages and the two templates.
 * Shared by the first-boot seed and by creating a funnel later (ADR-0009), so
 * a second funnel is born exactly as usable as the first.
 */
export function funnelDefaultRows(pipelineId: number): {
  stages: (typeof stages.$inferInsert)[]
  templates: (typeof emailTemplates.$inferInsert)[]
} {
  return {
    stages: DEFAULT_STAGES.map((stage, position) => ({
      pipelineId,
      name: stage.name,
      position,
      isTerminal: stage.isTerminal,
    })),
    templates: DEFAULT_EMAIL_TEMPLATES.map((template) => ({ ...template, pipelineId })),
  }
}

/** The defaults, inside a caller's transaction — ADR-0028. */
export async function insertFunnelDefaults(tx: Executor, pipelineId: number): Promise<void> {
  const rows = funnelDefaultRows(pipelineId)
  await tx.insert(stages).values(rows.stages)
  await tx.insert(emailTemplates).values(rows.templates)
}

/** Settings key recording that first-boot seeding has happened. */
export const SEEDED_AT_KEY = 'seeded_at'

/**
 * First-boot seeds, run exactly once per database and never again — an
 * operator who deletes every seeded stage or template has decided something,
 * and re-creating it on the next restart is a bug, not a repair. Checking the
 * marker rather than whether the tables are empty is what makes that hold: an
 * emptiness check resurrects a wholesale deletion on the next boot.
 *
 * Seeded data added after this point belongs in a migration, which has its own
 * once-per-database guarantee.
 *
 * Synchronous, like the migrations it follows: this is the SQLite backend
 * bringing its own file to a usable state while it opens, before any request
 * can run (ADR-0028). The Postgres opener runs `seedAsync`, the same seeds.
 */
export function seed(db: Db): void {
  db.transaction((tx) => {
    const seeded = tx
      .select({ key: settings.key })
      .from(settings)
      .where(eq(settings.key, SEEDED_AT_KEY))
      .limit(1)
      .all()
    if (seeded.length > 0) return

    const [pipeline] = tx
      .insert(pipelines)
      .values({ name: DEFAULT_PIPELINE_NAME })
      .returning({ id: pipelines.id })
      .all()
    if (pipeline === undefined) throw new Error('Failed to seed the default pipeline')

    const defaults = funnelDefaultRows(pipeline.id)
    tx.insert(stages).values(defaults.stages).run()
    tx.insert(emailTemplates).values(defaults.templates).run()
    // Migration 0002 inserted the form before there was a funnel to put it in.
    tx.update(intakeForms).set({ pipelineId: pipeline.id }).where(isNull(intakeForms.pipelineId)).run()

    tx.insert(settings).values({ key: SEEDED_AT_KEY, value: new Date().toISOString() }).run()
  })
}

/** `seed` for a backend whose queries are async — the Postgres opener (ADR-0027). */
export async function seedAsync(db: Db): Promise<void> {
  await transaction({ db }, async (tx) => {
    const seeded = await tx.select({ key: settings.key }).from(settings).where(eq(settings.key, SEEDED_AT_KEY)).limit(1)
    if (seeded.length > 0) return

    const [pipeline] = await tx.insert(pipelines).values({ name: DEFAULT_PIPELINE_NAME }).returning({ id: pipelines.id })
    if (pipeline === undefined) throw new Error('Failed to seed the default pipeline')
    await insertFunnelDefaults(tx, pipeline.id)
    // Migration 0001 inserted the form before there was a funnel to put it in.
    await tx.update(intakeForms).set({ pipelineId: pipeline.id }).where(isNull(intakeForms.pipelineId))
    // A tenant opened after the migration ran (ADR-0030) has no form yet: it
    // gets the one every instance starts with, in its default funnel.
    if ((await tx.select({ id: intakeForms.id }).from(intakeForms).limit(1)).length === 0) {
      await tx.insert(intakeForms).values({
        name: 'Default',
        formKey: randomBytes(24).toString('hex'),
        allowedOrigins: '["*"]',
        pipelineId: pipeline.id,
      })
    }
    await tx.insert(settings).values({ key: SEEDED_AT_KEY, value: new Date().toISOString() })
  })
}
