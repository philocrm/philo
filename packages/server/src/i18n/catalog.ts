import { en, type Catalog, type Message } from './en.ts'
import { es } from './es.ts'
import { DEFAULT_LANGUAGE, type Language } from './languages.ts'

/*
 * The server's own words for the pages and emails it renders — ADR-0040.
 * English is the source and the type; another language may leave keys out,
 * and each one missing falls back to English. What the operator typed (form
 * questions, meeting names, templates) never passes through here.
 */

export type Area = keyof Catalog
export type Values = Record<string, string | number>
/** A key of one area, for tables of words kept outside a function. */
export type TranslationKey<A extends Area> = keyof Catalog[A] & string
/** A catalog in another language: any area, any key, may be missing. */
export type PartialCatalog = { [A in Area]?: { [K in keyof Catalog[A]]?: Message } }

const CATALOGS: Record<Language, PartialCatalog> = { en, es }

const plurals = new Map<Language, Intl.PluralRules>()
function pluralRules(language: Language): Intl.PluralRules {
  let rules = plurals.get(language)
  if (rules === undefined) {
    rules = new Intl.PluralRules(language)
    plurals.set(language, rules)
  }
  return rules
}

/** Fill `{name}` slots; a plural message picks its form from `count`. */
export function format(message: Message, values: Values | undefined, language: Language): string {
  let text: string
  if (typeof message === 'string') text = message
  else {
    const count = Number(values?.['count'] ?? 0)
    const form = pluralRules(language).select(count) as keyof typeof message
    text = message[form] ?? message.other
  }
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/g, (slot, name: string) => {
    const value = values[name]
    if (value === undefined) return slot
    // An id is a name, not an amount: no separators.
    return typeof value === 'number' && name !== 'id' ? value.toLocaleString(language) : String(value)
  })
}

export type Translate = <A extends Area>(area: A, key: TranslationKey<A>, values?: Values) => string

/** `const t = translator(language)`, then `t('forms', 'answerThis')`. */
export function translator(language: Language = DEFAULT_LANGUAGE): Translate {
  const catalog = CATALOGS[language]
  return (area, key, values) => {
    const own = catalog[area]?.[key] as Message | undefined
    const english = en[area][key] as Message
    return format(own ?? english, values, own === undefined ? DEFAULT_LANGUAGE : language)
  }
}
