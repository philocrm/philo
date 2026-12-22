/** The JSON object in a model's answer, bare or in a fenced block; undefined when there is none. */
export function jsonAnswer(text: string): Record<string, unknown> | undefined {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    // Braces at both ends: what parses is an object.
    return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    return undefined
  }
}
