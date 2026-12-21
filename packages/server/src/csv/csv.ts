// CSV as RFC 4180 reads it: comma-separated, double quotes around a field that
// holds a comma, a quote or a line break, and a quote inside one doubled.
// DESIGN.md (CSV import and export).

/** Rows of cells. A trailing empty line is no row; a UTF-8 BOM is dropped. */
export function parseCsv(text: string): string[][] | 'unterminated_quote' {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0
  while (i < text.length) {
    const char = text[i]!
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i += 2
          continue
        }
        quoted = false
        i += 1
        continue
      }
      cell += char
      i += 1
      continue
    }
    if (char === '"' && cell.length === 0) {
      quoted = true
      i += 1
      continue
    }
    if (char === ',') {
      row.push(cell)
      cell = ''
      i += 1
      continue
    }
    if (char === '\r' || char === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      i += char === '\r' && text[i + 1] === '\n' ? 2 : 1
      continue
    }
    cell += char
    i += 1
  }
  if (quoted) return 'unterminated_quote'
  if (cell.length > 0 || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

/**
 * A cell a spreadsheet would run as a formula starts with one of these. Such a
 * value is written with a leading `'`, which spreadsheets show as text — the
 * OWASP advice for CSV injection. A lead's own answers are untrusted input.
 */
const FORMULA_START = /^[=+\-@\t\r]/

/** A phone number or a signed number: starts with + or -, and is nothing a formula could be. */
const PLAIN_NUMBER = /^[+-][\d\s().-]*$/

function cellText(value: string): string {
  const safe = FORMULA_START.test(value) && !PLAIN_NUMBER.test(value) ? `'${value}` : value
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
}

/** One CSV document, CRLF line ends as RFC 4180 has them. */
export function writeCsv(rows: readonly (readonly string[])[]): string {
  return rows.map((row) => row.map(cellText).join(',')).join('\r\n') + '\r\n'
}

/** A cell as written by `writeCsv`, read back: the guard quote before a formula character dropped. */
export function unguardCell(value: string): string {
  return value.startsWith("'") && FORMULA_START.test(value.slice(1)) ? value.slice(1) : value
}
