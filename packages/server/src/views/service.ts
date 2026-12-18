/*
 * Saved views on the lead list — ADR-0024. A name, a search string in the
 * ADR-0022 syntax and an optional sort, personal or shared. The string is the
 * PWA's to read: it is stored and returned, never parsed here.
 */

import { and, asc, count, eq, isNull, or } from 'drizzle-orm'
import { transaction, type Executor } from '../db/transaction.ts'
import type { PhiloTenantContext } from '../tenancy/single-tenant.ts'
import { savedViews } from '../db/schema.ts'
import { LEAD_SORTS, type LeadSort } from '../leads/service.ts'
import { err, ok, type Result } from '../result.ts'

export const MAX_VIEW_NAME_LENGTH = 60
export const MAX_VIEW_QUERY_LENGTH = 1_000
/** Per user for personal views, and for the instance's shared ones. */
export const MAX_VIEWS = 50

export interface ViewRecord {
  id: number
  name: string
  /** The search box's text — ADR-0022. Empty is the whole list. */
  query: string
  sort: LeadSort | null
  order: 'asc' | 'desc' | null
  shared: boolean
  /** Who saved it; null once that user is gone. */
  createdBy: number | null
  /** Whether the caller may change or delete it. */
  canEdit: boolean
  /** Whether the caller saved it, and so may move it between personal and shared. */
  mine: boolean
  createdAt: string
  updatedAt: string
}

export type ViewError =
  | 'invalid_request'
  | 'invalid_name'
  | 'invalid_query'
  | 'invalid_sort'
  | 'too_many_views'
  | 'view_not_found'
  | 'view_forbidden'

/** Who is asking: their user and whether they are an admin. */
export interface Viewer {
  userId: number
  isAdmin: boolean
}

type Row = typeof savedViews.$inferSelect

function canEdit(row: Row, viewer: Viewer): boolean {
  if (row.ownerId !== null) return row.ownerId === viewer.userId
  return viewer.isAdmin || row.createdBy === viewer.userId
}

function toRecord(row: Row, viewer: Viewer): ViewRecord {
  return {
    id: row.id,
    name: row.name,
    query: row.query,
    sort: (row.sort as LeadSort | null) ?? null,
    order: (row.sortOrder as 'asc' | 'desc' | null) ?? null,
    shared: row.ownerId === null,
    createdBy: row.createdBy,
    canEdit: canEdit(row, viewer),
    mine: row.createdBy === viewer.userId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

function visibleTo(viewer: Viewer) {
  return or(isNull(savedViews.ownerId), eq(savedViews.ownerId, viewer.userId))
}

/** Shared views first, then the caller's own, each in the order saved. */
export async function listViews(ctx: PhiloTenantContext, viewer: Viewer): Promise<ViewRecord[]> {
  const rows = await ctx.db.select().from(savedViews).where(visibleTo(viewer)).orderBy(asc(savedViews.id))
  return rows
    .toSorted((a, b) => Number(b.ownerId === null) - Number(a.ownerId === null) || a.id - b.id)
    .map((row) => toRecord(row, viewer))
}

function readName(raw: unknown): Result<string, ViewError> {
  if (typeof raw !== 'string') return err('invalid_name')
  const name = raw.trim()
  if (name === '' || name.length > MAX_VIEW_NAME_LENGTH) return err('invalid_name')
  return ok(name)
}

function readQuery(raw: unknown): Result<string, ViewError> {
  if (raw === undefined || raw === null) return ok('')
  if (typeof raw !== 'string') return err('invalid_query')
  const query = raw.trim()
  if (query.length > MAX_VIEW_QUERY_LENGTH) return err('invalid_query')
  return ok(query)
}

function readSort(rawSort: unknown, rawOrder: unknown): Result<{ sort: LeadSort | null; order: 'asc' | 'desc' | null }, ViewError> {
  const sort = rawSort === undefined || rawSort === null ? null : rawSort
  const order = rawOrder === undefined || rawOrder === null ? null : rawOrder
  if (sort !== null && (typeof sort !== 'string' || !(LEAD_SORTS as readonly string[]).includes(sort))) {
    return err('invalid_sort')
  }
  if (order !== null && order !== 'asc' && order !== 'desc') return err('invalid_sort')
  // An order says which way to run a sort; with none chosen it has nothing to say.
  if (sort === null && order !== null) return err('invalid_sort')
  return ok({ sort: sort as LeadSort | null, order })
}

function readShared(raw: unknown): Result<boolean, ViewError> {
  if (raw === undefined || raw === null) return ok(false)
  if (typeof raw !== 'boolean') return err('invalid_request')
  return ok(raw)
}

async function countScope(db: Executor, ownerId: number | null): Promise<number> {
  const where = ownerId === null ? isNull(savedViews.ownerId) : eq(savedViews.ownerId, ownerId)
  const [row] = await db.select({ n: count() }).from(savedViews).where(where)
  return row?.n ?? 0
}

export interface ViewInput {
  name?: unknown
  query?: unknown
  sort?: unknown
  order?: unknown
  shared?: unknown
}

export async function createView(ctx: PhiloTenantContext, input: ViewInput, viewer: Viewer): Promise<Result<ViewRecord, ViewError>> {
  const name = readName(input.name)
  if (!name.ok) return name
  const query = readQuery(input.query)
  if (!query.ok) return query
  const sort = readSort(input.sort, input.order)
  if (!sort.ok) return sort
  const shared = readShared(input.shared)
  if (!shared.ok) return shared
  const ownerId = shared.value ? null : viewer.userId
  return transaction(ctx, async (tx) => {
    if ((await countScope(tx, ownerId)) >= MAX_VIEWS) return err('too_many_views')
    const [row] = await tx
      .insert(savedViews)
      .values({
        name: name.value,
        query: query.value,
        sort: sort.value.sort,
        sortOrder: sort.value.order,
        ownerId,
        createdBy: viewer.userId,
      })
      .returning()
    return ok(toRecord(row!, viewer))
  })
}

async function findVisible(db: Executor, id: number, viewer: Viewer): Promise<Result<Row, ViewError>> {
  const [row] = await db
    .select()
    .from(savedViews)
    .where(and(eq(savedViews.id, id), visibleTo(viewer)))
  if (row === undefined) return err('view_not_found')
  if (!canEdit(row, viewer)) return err('view_forbidden')
  return ok(row)
}

/** Changes what is given and keeps the rest. Only the user who saved a view moves it between personal and shared. */
export async function updateView(
  ctx: PhiloTenantContext,
  id: number,
  input: ViewInput,
  viewer: Viewer,
): Promise<Result<ViewRecord, ViewError>> {
  return transaction(ctx, async (tx) => {
    const found = await findVisible(tx, id, viewer)
    if (!found.ok) return found
    const row = found.value
    const patch: Partial<typeof savedViews.$inferInsert> = {}
    if (input.name !== undefined) {
      const name = readName(input.name)
      if (!name.ok) return name
      patch.name = name.value
    }
    if (input.query !== undefined) {
      const query = readQuery(input.query)
      if (!query.ok) return query
      patch.query = query.value
    }
    if (input.sort !== undefined || input.order !== undefined) {
      // A new sort without an order takes the sort's default, not the old order.
      const sort = readSort(input.sort === undefined ? row.sort : input.sort, input.order)
      if (!sort.ok) return sort
      patch.sort = sort.value.sort
      patch.sortOrder = sort.value.order
    }
    if (input.shared !== undefined) {
      const shared = readShared(input.shared)
      if (!shared.ok) return shared
      if (shared.value !== (row.ownerId === null)) {
        if (row.createdBy !== viewer.userId) return err('view_forbidden')
        const ownerId = shared.value ? null : viewer.userId
        if ((await countScope(tx, ownerId)) >= MAX_VIEWS) return err('too_many_views')
        patch.ownerId = ownerId
      }
    }
    const updated =
      Object.keys(patch).length === 0
        ? row
        : (await tx.update(savedViews).set(patch).where(eq(savedViews.id, id)).returning())[0]!
    return ok(toRecord(updated, viewer))
  })
}

export async function deleteView(ctx: PhiloTenantContext, id: number, viewer: Viewer): Promise<Result<true, ViewError>> {
  const found = await findVisible(ctx.db, id, viewer)
  if (!found.ok) return found
  await ctx.db.delete(savedViews).where(eq(savedViews.id, id))
  return ok(true)
}
