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
 * Leads whose search text matches `match`, a query toMatchQuery built — the
 * FTS5 index of drizzle/0001_leads_fts.sql, whose rowid mirrors `leads.id`.
 */
export function leadSearchMatch(leadId: SQLWrapper, match: string): SQL<boolean> {
  return sql<boolean>`${leadId} IN (SELECT rowid FROM leads_fts WHERE leads_fts MATCH ${match})`
}

/** A condition that matches nothing: standard SQL, where a bare `0` is SQLite's alone. */
export const NEVER = sql<boolean>`1 = 0`

/** A count or sum as a number. Postgres hands `count(*)` back as a bigint string. */
export function asNumber<T>(fragment: SQL<T>): SQL<number> {
  return fragment.mapWith(Number)
}

/**
 * The text at a JSON path whose segments may be SQL — a key read from another
 * column, say. Segments are object keys; none may contain a `.`.
 */
export function jsonTextAt(column: SQLWrapper, segments: readonly (string | SQLWrapper)[]): SQL<string | null> {
  const path = sql.join(
    [sql`'$'`, ...segments.map((segment) => (typeof segment === 'string' ? sql`${`.${segment}`}` : sql`'.' || ${segment}`))],
    sql` || `,
  )
  return sql<string | null>`json_extract(${column}, ${path})`
}

/** The JSON string at a path, or null when the value there is not a string. */
export function jsonString(column: SQLWrapper, path: string): SQL<string | null> {
  return sql<string | null>`CASE WHEN json_type(${column}, ${path}) = 'text' THEN json_extract(${column}, ${path}) END`
}

/** The JSON number at a path, or null when the value there is not a number. */
export function jsonNumber(column: SQLWrapper, path: string): SQL<number | null> {
  return sql<number | null>`CASE WHEN json_type(${column}, ${path}) IN ('integer', 'real') THEN json_extract(${column}, ${path}) END`
}

/** Whether the value at a path is the JSON boolean `value`. */
export function jsonBooleanIs(column: SQLWrapper, path: string, value: boolean): SQL<boolean> {
  return sql<boolean>`json_type(${column}, ${path}) = ${value ? 'true' : 'false'}`
}

/** Whether the value at a path is a JSON boolean. */
export function jsonIsBoolean(column: SQLWrapper, path: string): SQL<boolean> {
  return sql<boolean>`json_type(${column}, ${path}) IN ('true', 'false')`
}

/**
 * No value at a path: the key is missing or null, or holds a blank string or
 * an empty array.
 */
export function jsonIsBlank(column: SQLWrapper, path: string): SQL<boolean> {
  const kind = sql`json_type(${column}, ${path})`
  return sql<boolean>`(coalesce(${kind}, 'null') = 'null' OR (${kind} = 'text' AND trim(json_extract(${column}, ${path})) = '') OR (${kind} = 'array' AND json_array_length(${column}, ${path}) = 0))`
}

/** Whether the JSON array at a path holds any of the strings `values`. */
export function jsonArrayAtHasAnyString(column: SQLWrapper, path: string, values: readonly string[]): SQL<boolean> {
  const list = sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )
  return sql<boolean>`(json_type(${column}, ${path}) = 'array' AND EXISTS (SELECT 1 FROM json_each(${column}, ${path}) WHERE type = 'text' AND value IN (${list})))`
}

/** Whether a text value is a `YYYY-MM-DD` calendar date in form. */
export function isIsoDate(value: SQLWrapper): SQL<boolean> {
  return sql<boolean>`${value} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'`
}

/** The JSON boolean at a path as SQL orders it (false before true), or null when it is not a boolean. */
export function jsonBoolean(column: SQLWrapper, path: string): SQL<unknown> {
  return sql`CASE json_type(${column}, ${path}) WHEN 'true' THEN 1 WHEN 'false' THEN 0 END`
}

/** Whether a path holds nothing: the key is missing, or its value is JSON null. */
export function jsonIsNull(column: SQLWrapper, path: string): SQL<boolean> {
  return sql<boolean>`coalesce(json_type(${column}, ${path}), 'null') = 'null'`
}
