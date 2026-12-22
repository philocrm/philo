import { readdirSync, readFileSync } from 'node:fs'
import { parseSync } from 'vite'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, MAX_STAGE_NAME_LENGTH } from '@philo/sdk'
import { Account } from '../src/Account.tsx'
import { apiErrorMessage, stageErrorMessage } from '../src/errors.ts'
import { ShownError } from '../src/http.ts'
import { en, type Message } from '../src/i18n/en.ts'
import { errorsEn } from '../src/i18n/errors.en.ts'
import { errorsEs } from '../src/i18n/errors.es.ts'
import { es } from '../src/i18n/es.ts'
import { format, setLanguage, translate } from '../src/i18n/index.ts'
import { installFakeApi } from './support/fake-api.ts'

// Translations — ADR-0040.

/** Screens already moved to catalogs; a word typed straight into one fails here. */
/** Every screen: words in one belong in the catalogs. */
const SCREENS = readdirSync(`${import.meta.dirname}/../src`).filter((file) => file.endsWith('.tsx'))
/** Words that are the same in every language, and example values. */
const ALLOWED = new Set(['Philo', 'start_date', 'Authorization', 'Bearer …', '+15550100', 'Postgres', 'SQLite'])
/** Attributes whose text a person reads or hears. */
const READ_ALOUD = /^(?:title|description|aria-label|ariaLabel|placeholder|label|alt)$/
const HAS_WORDS = /[A-Za-z]{2,}/
/** Example addresses and keys, which read the same in every language. */
const EXAMPLE = /^https?:\/\/|^\S*[@:…]\S*$|^\S+\.\S+$|^[a-z]+(_[a-z]+)+$/

type Node = { type: string; [key: string]: unknown }

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && typeof (value as Node).type === 'string'
}

/** What a screen's source says to a person without going through a catalog. */
function hardCodedWords(source: string, file: string): string[] {
  const found: string[] = []
  const say = (words: string) => {
    const text = words.trim().replaceAll(/\s+/g, ' ')
    if (HAS_WORDS.test(text) && !ALLOWED.has(text) && !EXAMPLE.test(text)) found.push(text)
  }
  /** `shown`: inside markup or a read-aloud attribute. `later`: inside a function, so run after the language is known. */
  const visit = (node: Node, shown: boolean, later: boolean) => {
    let inside = shown
    if (node.type === 'JSXElement') {
      // Code samples are left as written.
      const name = ((node['openingElement'] as Node)['name'] as Node)['name']
      if (name === 'code' || name === 'pre') return
      inside = true
    } else if (node.type === 'JSXAttribute') {
      inside = READ_ALOUD.test(String((node['name'] as Node)['name']))
    } else if (node.type === 'JSXText') {
      say(String(node['value']))
    } else if (node.type === 'Literal' && inside && typeof node['value'] === 'string') {
      // A value handed to a function or compared with is code; one that stands alone is shown.
      say(node['value'])
    } else if (node.type === 'TemplateLiteral' && inside) {
      say((node['quasis'] as { value: { cooked: string } }[]).map((part) => part.value.cooked).join(' '))
    } else if (node.type === 'CallExpression') {
      const callee = node['callee'] as Node
      if (callee.type === 'Identifier' && callee['name'] === 'translate' && !later) {
        found.push(`translate() before the language is known: ${source.slice(node['start'] as number, node['end'] as number)}`)
      }
      inside = false
    } else if (/^(?:BinaryExpression|MemberExpression|JSXSpreadAttribute)$/.test(node.type)) {
      inside = false
    } else if (/Function/.test(node.type)) {
      later = true
    }
    for (const [key, value] of Object.entries(node)) {
      // `a ? 'x' : 'y'`: only what comes out of it is shown.
      const kept = inside && !(node.type === 'ConditionalExpression' && key === 'test')
      for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) visit(child, kept, later)
    }
  }
  visit(parseSync(file, source).program as unknown as Node, false, false)
  return found
}

const slots = (message: Message) =>
  (typeof message === 'string' ? [message] : Object.values(message))
    .flatMap((text) => [...(text ?? '').matchAll(/\{(\w+)\}/g)].map((match) => match[1]))
    .toSorted()
    .filter((slot, index, all) => all.indexOf(slot) === index)

afterEach(async () => {
  await act(() => setLanguage(null))
})

describe('catalogs', () => {
  it('give every Spanish message a key English has, with the same slots', () => {
    for (const [area, messages] of Object.entries(es)) {
      const source = en[area as keyof typeof en] as Record<string, Message> | undefined
      expect(source, area).toBeDefined()
      for (const [key, message] of Object.entries(messages ?? {})) {
        expect(source![key], `${area}.${key}`).toBeDefined()
        expect(slots(message as Message), `${area}.${key}`).toEqual(slots(source![key]!))
      }
    }
  })

  it('picks plural forms and fills slots', () => {
    const message = { one: '{count} code', other: '{count} codes' }
    expect(format(message, { count: 1 }, 'en')).toBe('1 code')
    expect(format(message, { count: 1200 }, 'en')).toBe('1,200 codes')
    // An id is a name, not an amount.
    expect(format('Lead #{id}', { id: 1200 }, 'en')).toBe('Lead #1200')
    expect(format('Last used {date}', { date: 'today' }, 'en')).toBe('Last used today')
  })

  it('falls back to English for a key Spanish leaves out', async () => {
    await setLanguage('es')
    expect(translate('shell', 'leads')).toBe('Prospectos')
    expect(translate('settings', 'telegram')).toBe('Telegram')
  })
})

describe('errors', () => {
  it('are said in the reader’s language, with their limits', async () => {
    await setLanguage('es')
    expect(apiErrorMessage(new ApiError(404, 'not_found'))).toBe('Ese prospecto ya no existe.')
    expect(stageErrorMessage(new ApiError(422, 'invalid_name'))).toContain(`${MAX_STAGE_NAME_LENGTH} caracteres`)
    expect(apiErrorMessage(new ApiError(418, 'toString'))).toBe('Algo salió mal (HTTP 418).')
    expect(apiErrorMessage(new TypeError('Failed to fetch'))).toContain('No se pudo conectar')
  })

  it('have a Spanish message for every code', () => {
    for (const [area, messages] of Object.entries(errorsEn)) {
      expect(Object.keys(errorsEs[area as keyof typeof errorsEs]).toSorted(), area).toEqual(Object.keys(messages).toSorted())
    }
  })

  it('found on the page say what they found, not that the server is unreachable', () => {
    expect(apiErrorMessage(new ShownError('That file is too large.'))).toBe('That file is too large.')
  })
})

describe('translated screens', () => {
  it('have no words of their own, only the catalogs’', () => {
    const found = SCREENS.map((file) => [
      file,
      hardCodedWords(readFileSync(`${import.meta.dirname}/../src/${file}`, 'utf8'), file),
    ]).filter(([, words]) => words!.length > 0)
    expect(Object.fromEntries(found)).toEqual({})
  })

  it('are caught when they do', () => {
    expect(hardCodedWords('const A = () => <p title={`${name} options`}>Also here: {who}</p>', 'a.tsx')).toEqual([
      'options',
      'Also here:',
    ])
    expect(hardCodedWords("const LABELS = { a: translate('shell', 'leads') }", 'a.tsx')).toHaveLength(1)
    expect(hardCodedWords("const a = () => <p>{ok ? translate('shell', 'leads') : 'None yet'}</p>", 'a.tsx')).toEqual([
      'None yet',
    ])
  })

  it('switches the account page to Spanish and saves the choice', async () => {
    const api = installFakeApi()
    render(<Account onAccountChanged={vi.fn()} onSessionExpired={vi.fn()} />)
    fireEvent.change(await screen.findByLabelText('Language'), { target: { value: 'es' } })
    expect(await screen.findByRole('heading', { name: 'Tu cuenta' })).toBeTruthy()
    await waitFor(() => expect(api.language).toBe('es'))
    expect(document.documentElement.lang).toBe('es')
    fireEvent.change(screen.getByLabelText('Idioma'), { target: { value: '' } })
    expect(await screen.findByRole('heading', { name: 'Your account' })).toBeTruthy()
    await waitFor(() => expect(api.language).toBeNull())
  })
})
