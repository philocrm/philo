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
