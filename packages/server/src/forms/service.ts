import { eq } from 'drizzle-orm'
import { intakeForms } from '../db/schema.ts'
import { fieldsOf } from '../fields/service.ts'
import { defaultFunnelId } from '../funnels/service.ts'
import { err, ok, type Result } from '../result.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { parseDefinition, type FormDefinition } from './definition.ts'

/** An intake form and the page Philo serves for it — ADR-0032. */
export interface FormRecord {
  id: number
  name: string
  formKey: string
  funnelId: number
  definition: FormDefinition | null
}

export type FormError = 'not_found' | 'invalid_definition'

/** A stored definition, read back. One that no longer parses is served as none. */
export function readDefinition(raw: string | null): FormDefinition | null {
  if (raw === null) return null
  try {
    return JSON.parse(raw) as FormDefinition
  } catch {
    return null
  }
}

export async function getForm(ctx: PhiloTenantContext, id: number): Promise<FormRecord | undefined> {
  const [row] = await ctx.db
    .select({
      id: intakeForms.id,
      name: intakeForms.name,
      formKey: intakeForms.formKey,
      pipelineId: intakeForms.pipelineId,
      definition: intakeForms.definition,
    })
    .from(intakeForms)
    .where(eq(intakeForms.id, id))
    .limit(1)
  if (row === undefined) return undefined
  const funnelId = row.pipelineId ?? (await defaultFunnelId(ctx.db))
  if (funnelId === undefined) return undefined
  return {
    id: row.id,
    name: row.name,
    formKey: row.formKey,
    funnelId,
    definition: readDefinition(row.definition),
  }
}

/**
 * Sets, or with `null` clears, the page Philo serves for a form. Checked
 * against the funnel's typed fields as they are now (ADR-0032); a field
 * deleted later leaves its question to be skipped on the page.
 */
export async function setFormDefinition(
  ctx: PhiloTenantContext,
  id: number,
  raw: unknown,
): Promise<Result<FormRecord, FormError>> {
  const form = await getForm(ctx, id)
  if (form === undefined) return err('not_found')
  let definition: FormDefinition | null = null
  if (raw !== null) {
    const parsed = parseDefinition(raw, await fieldsOf(ctx.db, form.funnelId))
    if (!parsed.ok) return parsed
    definition = parsed.value
  }
  await ctx.db
    .update(intakeForms)
    .set({ definition: definition === null ? null : JSON.stringify(definition) })
    .where(eq(intakeForms.id, id))
  return ok({ ...form, definition })
}
