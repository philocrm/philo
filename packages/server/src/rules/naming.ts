import { asc, eq } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { stageRules } from '../db/schema.ts'

// What a rule names among a funnel's fields and checklist items — ADR-0016.
// Kept apart from the rest of the rules code, which reaches into leads, fields
// and checklists, so those services can ask without an import cycle.

/**
 * The rules of a funnel whose answer conditions name a field — or, with
 * `options`, name any of those option values of it. A field, or an option, a
 * rule names cannot be removed until the rule is changed.
 */
export async function rulesNamingField(
  db: Pick<Db, 'select'>,
  funnelId: number,
  key: string,
  options?: readonly string[],
): Promise<number[]> {
  return rulesWhere(db, funnelId, (answer) => names(answer, key, options))
}

/** The rules of a funnel with a condition on one checklist item. Testing the overall result names no item. */
export async function rulesNamingItem(db: Pick<Db, 'select'>, funnelId: number, key: string): Promise<number[]> {
  return rulesWhere(db, funnelId, (answer) => typeof answer === 'object' && answer !== null && (answer as { check?: unknown }).check === key)
}

async function rulesWhere(db: Pick<Db, 'select'>, funnelId: number, test: (answer: unknown) => boolean): Promise<number[]> {
  const rows = await db
    .select({ id: stageRules.id, answers: stageRules.answers })
    .from(stageRules)
    .where(eq(stageRules.pipelineId, funnelId))
    .orderBy(asc(stageRules.id))
  return rows.filter((row) => answersOf(row.answers).some(test)).map((row) => row.id)
}

function answersOf(raw: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function names(answer: unknown, key: string, options: readonly string[] | undefined): boolean {
  if (typeof answer !== 'object' || answer === null) return false
  const { field, value } = answer as { field?: unknown; value?: unknown }
  if (field !== key) return false
  if (options === undefined) return true
  return Array.isArray(value) && value.some((item) => typeof item === 'string' && options.includes(item))
}
