import { useSyncExternalStore } from 'react'
import type { Language } from '@philo/sdk'
import { en, type Catalog, type Message } from './en.ts'

/*
 * Philo's own words in the reader's language — ADR-0040. English is the
 * source and the type; another language may leave keys out, and each one
 * missing falls back to English. What the operator typed (stage names,
 * field labels, templates) never passes through here.
 */

export type { Language }
export type Area = keyof Catalog
type Values = Record<string, string | number>
/** A key of one area, for tables of labels kept outside a component. */
export type TranslationKey<A extends Area> = keyof Catalog[A] & string
/** A catalog in another language: any area, any key, may be missing. */
export type PartialCatalog = { [A in Area]?: { [K in keyof Catalog[A]]?: Message } }

/** Each language's own name, shown in the picker. */
export const LANGUAGE_NAMES: Record<Language, string> = { en: 'English', es: 'Español' }
export const LANGUAGES = Object.keys(LANGUAGE_NAMES) as Language[]

const loaders: Record<Exclude<Language, 'en'>, () => Promise<PartialCatalog>> = {
  es: async () => (await import('./es.ts')).es,
}

/** Per browser too, so the first paint after a reload is already in the right language. */
const STORAGE_KEY = 'philo.language'

let current: Language = 'en'
let catalog: PartialCatalog = {}
let version = 0
const listeners = new Set<() => void>()

function isLanguage(value: unknown): value is Language {
  return typeof value === 'string' && (LANGUAGES as string[]).includes(value)
}

/** The browser's own choice among Philo's languages, English when none fits. */
export function browserLanguage(): Language {
  const tags = typeof navigator === 'undefined' ? [] : (navigator.languages ?? [navigator.language])
  for (const tag of tags) {
    const primary = tag?.toLowerCase().split('-')[0]
    if (isLanguage(primary)) return primary
  }
  return 'en'
}

export function currentLanguage(): Language {
  return current
}

/**
 * Switch every screen to `language`, loading its catalog first so nothing
 * flashes half-translated. Null means "follow the browser".
 */
export async function setLanguage(language: Language | null): Promise<void> {
  const next = language ?? browserLanguage()
  try {
    if (language === null) window.localStorage.removeItem(STORAGE_KEY)
    else window.localStorage.setItem(STORAGE_KEY, language)
  } catch {
    // Storage off (private mode): the account still remembers.
  }
  const loaded = next === 'en' ? {} : await loaders[next]()
  current = next
  catalog = loaded
  translators = new Map()
  version++
  if (typeof document !== 'undefined') document.documentElement.lang = next
  for (const listener of listeners) listener()
}

/** The language this browser last used, before the account is read. */
export function storedLanguage(): Language | null {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY)
    return isLanguage(stored) ? stored : null
  } catch {
    return null
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

const plurals = new Map<Language, Intl.PluralRules>()
function pluralRules(language: Language): Intl.PluralRules {
  let rules = plurals.get(language)
  if (rules === undefined) {
    rules = new Intl.PluralRules(language)
    plurals.set(language, rules)
  }
  return rules
}

/** Fill `{name}` slots; a plural message picks its form from `count`. An `{id}` is a name, not an amount: no separators. */
export function format(message: Message, values: Values | undefined, language: Language = current): string {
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
    return typeof value === 'number' && name !== 'id' ? value.toLocaleString(language) : String(value)
  })
}

/** One message, outside React (error maps, plain functions). */
export function translate<A extends Area>(area: A, key: keyof Catalog[A] & string, values?: Values): string {
  const own = catalog[area]?.[key]
  const english = en[area][key] as Message
  return format(own ?? english, values, own === undefined ? 'en' : current)
}

type Translator<A extends Area> = (key: keyof Catalog[A] & string, values?: Values) => string

/** One function per area per language, so memoized children see a new one only when the language changes. */
let translators = new Map<Area, Translator<Area>>()

function translatorFor<A extends Area>(area: A): Translator<A> {
  let translator = translators.get(area) as Translator<A> | undefined
  if (translator === undefined) {
    translator = (key, values) => translate(area, key, values)
    translators.set(area, translator as Translator<Area>)
  }
  return translator
}

/** `const t = useT('settings')`, then `t('title')`; re-renders when the language changes. */
export function useT<A extends Area>(area: A): Translator<A> {
  useSyncExternalStore(subscribe, () => version)
  return translatorFor(area)
}

/** Re-render on a language change without needing a catalog (dates, numbers). */
export function useLanguage(): Language {
  useSyncExternalStore(subscribe, () => version)
  return current
}
