import { sql, type SQL, type SQLWrapper } from 'drizzle-orm'

/**
 * SQL that differs between databases — ADR-0028. Services build these
 * fragments here instead of writing them inline, so the Postgres backend
 * (ADR-0027, Phase 1) has one place to supply its own. SQLite is the only
 * dialect so far.
 */

/** The text at a JSON path in a JSON column, or null. `path` is `$.a.b`. */
export function jsonText(column: SQLWrapper, path: string): SQL<string | null> {
  return sql<string | null>`json_extract(${column}, ${path})`
}

/** The length of the JSON array in a column. */
export function jsonArrayLength(column: SQLWrapper): SQL<number> {
  return sql<number>`json_array_length(${column})`
}

/** The JSON text array in a column without `value`, order kept. */
export function jsonArrayWithout(column: SQLWrapper, value: string): SQL<string> {
  return sql<string>`(SELECT json_group_array(value) FROM json_each(${column}) WHERE value <> ${value})`
}

/** Whether the JSON array in a column holds `value`. */
export function jsonArrayHas(column: SQLWrapper, value: string): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM json_each(${column}) WHERE value = ${value})`
}

/**
 * The JSON value at a path in a JSON column, as SQL compares it: a string,
 * a number, or a JSON boolean as 1 or 0. Null when absent.
 */
export function jsonValue(column: SQLWrapper, path: string): SQL<unknown> {
  return sql`json_extract(${column}, ${path})`
}

/** Whether the JSON array at a path in a column holds any of `values`. */
export function jsonArrayAtHasAny(column: SQLWrapper, path: string, values: readonly (string | number)[]): SQL<boolean> {
  const list = sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )
  return sql<boolean>`EXISTS (SELECT 1 FROM json_each(${column}, ${path}) WHERE value IN (${list}))`
}

/**
 * Leads whose search text matches `match`, a query toMatchQuery built — the
 * FTS5 index of drizzle/0001_leads_fts.sql, whose rowid mirrors `leads.id`.
 */
export function leadSearchMatch(leadId: SQLWrapper, match: string): SQL<boolean> {
  return sql<boolean>`${leadId} IN (SELECT rowid FROM leads_fts WHERE leads_fts MATCH ${match})`
}
