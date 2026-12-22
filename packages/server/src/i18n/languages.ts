/*
 * The languages Philo speaks — ADR-0040. English is the source; every other
 * catalog may be partial and falls back to it key by key.
 */

export const LANGUAGES = ['en', 'es'] as const

export type Language = (typeof LANGUAGES)[number]

export const DEFAULT_LANGUAGE: Language = 'en'

export function isLanguage(value: unknown): value is Language {
  return typeof value === 'string' && (LANGUAGES as readonly string[]).includes(value)
}

/**
 * The best of Philo's languages for an `Accept-Language` header: the first
 * listed whose primary tag Philo has, by quality. English when none match.
 */
export function pickLanguage(header: string | undefined): Language {
  if (header === undefined) return DEFAULT_LANGUAGE
  const ranked = header
    .split(',')
    .map((part, index) => {
      const [tag = '', ...params] = part.trim().split(';')
      const q = params.map((param) => /^\s*q=([\d.]+)\s*$/.exec(param)?.[1]).find((value) => value !== undefined)
      return { tag: tag.trim().toLowerCase().split('-')[0] ?? '', q: q === undefined ? 1 : Number(q), index }
    })
    .filter((entry) => entry.q > 0)
    .toSorted((a, b) => b.q - a.q || a.index - b.index)
  return ranked.map((entry) => entry.tag).find(isLanguage) ?? DEFAULT_LANGUAGE
}
