/**
 * A stored JSON object; anything else, or text that is not JSON, reads as
 * empty. Returned as data, never spread or merged: a stored payload can carry
 * a `__proto__` key — see intake/payload.ts (mapSubmission).
 */
export function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}
