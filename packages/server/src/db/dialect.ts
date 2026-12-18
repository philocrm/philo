import { sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import { DB_KIND } from './kind.ts'

/**
 * SQL that differs between databases — ADR-0028. Services build these
 * fragments here instead of writing them inline, so each backend supplies its
 * own in one place: SQLite's JSON1 and FTS5, or Postgres's `jsonb` and
 * `tsvector` (drizzle-pg/0001). JSON columns are text on both, so the Postgres
 * forms cast to `jsonb` where they read one.
 */

const PG = DB_KIND === 'postgres'

/** `$.a.b` as its keys. Paths here are built from slugs, so a `.` only separates. */
function pathKeys(path: string): string[] {
  if (!path.startsWith('$.')) throw new Error(`unsupported JSON path: ${path}`)
  return path.slice(2).split('.')
}

/** Postgres: the `jsonb` value at a path, or null when nothing is there. */
function pgAt(column: SQLWrapper, segments: readonly (string | SQLWrapper)[]): SQL {
  const keys = segments.map((segment) => (typeof segment === 'string' ? sql`${segment}::text` : sql`${segment}`))
  return sql`jsonb_extract_path(${column}::jsonb, ${sql.join(keys, sql`, `)})`
}

/** Postgres: a scalar `jsonb` value as text — strings unquoted. */
function pgText(value: SQL): SQL {
  return sql`(${value} #>> '{}')`
}

/** The text at a JSON path in a JSON column, or null. `path` is `$.a.b`. */
export function jsonText(column: SQLWrapper, path: string): SQL<string | null> {
  if (PG) return sql<string | null>`${pgText(pgAt(column, pathKeys(path)))}`
  return sql<string | null>`json_extract(${column}, ${path})`
}

/** The length of the JSON array in a column. */
export function jsonArrayLength(column: SQLWrapper): SQL<number> {
  if (PG) return sql<number>`jsonb_array_length(${column}::jsonb)`
  return sql<number>`json_array_length(${column})`
}

/** The JSON text array in a column without `value`, order kept. */
export function jsonArrayWithout(column: SQLWrapper, value: string): SQL<string> {
  if (PG) {
    return sql<string>`(SELECT coalesce(jsonb_agg(item ORDER BY at), '[]'::jsonb)::text FROM jsonb_array_elements(${column}::jsonb) WITH ORDINALITY AS t(item, at) WHERE item <> to_jsonb(${value}::text))`
  }
  return sql<string>`(SELECT json_group_array(value) FROM json_each(${column}) WHERE value <> ${value})`
}

/** Whether the JSON array in a column holds `value`. */
export function jsonArrayHas(column: SQLWrapper, value: string): SQL<boolean> {
  if (PG) return sql<boolean>`(${column}::jsonb @> jsonb_build_array(${value}::text))`
  return sql<boolean>`EXISTS (SELECT 1 FROM json_each(${column}) WHERE value = ${value})`
}

/**
 * Leads whose search text holds every token as a word prefix — tokens are
 * letters, digits and `_` only (leads/service.ts, searchTokens). SQLite reads
 * the FTS5 index of drizzle/0001_leads_fts.sql, whose rowid mirrors
 * `leads.id`; each token is quoted, so FTS5 hands it to its tokenizer and never
 * its query parser. Postgres reads the `leads.search` tsvector of
 * drizzle-pg/0001, which splits words at anything not a letter or digit, so a
 * token is split the same way before it becomes a prefix term.
 */
export function leadSearchMatch(leadId: SQLWrapper, tokens: readonly string[]): SQL<boolean> {
  if (PG) {
    const terms = tokens.flatMap((token) => token.split('_')).filter((term) => term.length > 0)
    if (terms.length === 0) return NEVER
    const query = terms.map((term) => `${term}:*`).join(' & ')
    return sql<boolean>`${leadId} IN (SELECT id FROM leads WHERE search @@ to_tsquery('simple', ${query}))`
  }
  const match = tokens.map((token) => `"${token}"*`).join(' ')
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
  if (PG) return sql<string | null>`${pgText(pgAt(column, segments))}`
  const path = sql.join(
    [sql`'$'`, ...segments.map((segment) => (typeof segment === 'string' ? sql`${`.${segment}`}` : sql`'.' || ${segment}`))],
    sql` || `,
  )
  return sql<string | null>`json_extract(${column}, ${path})`
}

/** The JSON string at a path, or null when the value there is not a string. */
export function jsonString(column: SQLWrapper, path: string): SQL<string | null> {
  if (PG) {
    const at = pgAt(column, pathKeys(path))
    return sql<string | null>`CASE WHEN jsonb_typeof(${at}) = 'string' THEN ${pgText(at)} END`
  }
  return sql<string | null>`CASE WHEN json_type(${column}, ${path}) = 'text' THEN json_extract(${column}, ${path}) END`
}

/** The JSON number at a path, or null when the value there is not a number. */
export function jsonNumber(column: SQLWrapper, path: string): SQL<number | null> {
  if (PG) {
    const at = pgAt(column, pathKeys(path))
    return sql<number | null>`CASE WHEN jsonb_typeof(${at}) = 'number' THEN ${pgText(at)}::numeric END`
  }
  return sql<number | null>`CASE WHEN json_type(${column}, ${path}) IN ('integer', 'real') THEN json_extract(${column}, ${path}) END`
}

/** Whether the value at a path is the JSON boolean `value`. */
export function jsonBooleanIs(column: SQLWrapper, path: string, value: boolean): SQL<boolean> {
  if (PG) return sql<boolean>`(${pgAt(column, pathKeys(path))} = ${value ? sql`'true'::jsonb` : sql`'false'::jsonb`})`
  return sql<boolean>`json_type(${column}, ${path}) = ${value ? 'true' : 'false'}`
}

/** Whether the value at a path is a JSON boolean. */
export function jsonIsBoolean(column: SQLWrapper, path: string): SQL<boolean> {
  if (PG) return sql<boolean>`(jsonb_typeof(${pgAt(column, pathKeys(path))}) = 'boolean')`
  return sql<boolean>`json_type(${column}, ${path}) IN ('true', 'false')`
}

/**
 * No value at a path: the key is missing or null, or holds a blank string or
 * an empty array.
 */
export function jsonIsBlank(column: SQLWrapper, path: string): SQL<boolean> {
  if (PG) {
    // CASE, not OR: Postgres may evaluate either side of an OR first, and
    // jsonb_array_length raises on anything but an array.
    const at = pgAt(column, pathKeys(path))
    return sql<boolean>`(CASE coalesce(jsonb_typeof(${at}), 'null') WHEN 'null' THEN true WHEN 'string' THEN trim(${pgText(at)}) = '' WHEN 'array' THEN jsonb_array_length(${at}) = 0 ELSE false END)`
  }
  const kind = sql`json_type(${column}, ${path})`
  return sql<boolean>`(coalesce(${kind}, 'null') = 'null' OR (${kind} = 'text' AND trim(json_extract(${column}, ${path})) = '') OR (${kind} = 'array' AND json_array_length(${column}, ${path}) = 0))`
}

/** Whether the JSON array at a path holds any of the strings `values`. */
export function jsonArrayAtHasAnyString(column: SQLWrapper, path: string, values: readonly string[]): SQL<boolean> {
  const list = sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )
  if (PG) {
    const at = pgAt(column, pathKeys(path))
    return sql<boolean>`(CASE WHEN jsonb_typeof(${at}) = 'array' THEN EXISTS (SELECT 1 FROM jsonb_array_elements(${at}) AS item WHERE jsonb_typeof(item) = 'string' AND item #>> '{}' IN (${list})) ELSE false END)`
  }
  return sql<boolean>`(json_type(${column}, ${path}) = 'array' AND EXISTS (SELECT 1 FROM json_each(${column}, ${path}) WHERE type = 'text' AND value IN (${list})))`
}

/** Whether a text value is a `YYYY-MM-DD` calendar date in form. */
export function isIsoDate(value: SQLWrapper): SQL<boolean> {
  if (PG) return sql<boolean>`(${value} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')`
  return sql<boolean>`${value} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'`
}

/** The JSON boolean at a path as SQL orders it (false before true), or null when it is not a boolean. */
export function jsonBoolean(column: SQLWrapper, path: string): SQL<unknown> {
  if (PG) {
    const at = pgAt(column, pathKeys(path))
    return sql`CASE WHEN jsonb_typeof(${at}) = 'boolean' THEN CASE WHEN ${at} = 'true'::jsonb THEN 1 ELSE 0 END END`
  }
  return sql`CASE json_type(${column}, ${path}) WHEN 'true' THEN 1 WHEN 'false' THEN 0 END`
}

/** Whether a path holds nothing: the key is missing, or its value is JSON null. */
export function jsonIsNull(column: SQLWrapper, path: string): SQL<boolean> {
  if (PG) return sql<boolean>`(coalesce(jsonb_typeof(${pgAt(column, pathKeys(path))}), 'null') = 'null')`
  return sql<boolean>`coalesce(json_type(${column}, ${path}), 'null') = 'null'`
}

/**
 * An upsert's conflict target for a key that is unique per business — ADR-0027.
 * On Postgres every table carries `tenant_id` and such keys are unique with it
 * (drizzle-pg/0002); a SQLite file holds one business, so the key alone.
 */
export function perTenant<C>(table: object, ...columns: C[]): C[] {
  return PG ? [(table as { tenantId: C }).tenantId, ...columns] : columns
}
