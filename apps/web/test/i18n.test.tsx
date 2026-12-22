import { readFileSync } from 'node:fs'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Account } from '../src/Account.tsx'
import { en, type Message } from '../src/i18n/en.ts'
import { es } from '../src/i18n/es.ts'
import { format, setLanguage, translate } from '../src/i18n/index.ts'
import { installFakeApi } from './support/fake-api.ts'

// Translations — ADR-0040.

/** Screens already moved to catalogs; a word typed straight into one fails here. */
const TRANSLATED_SCREENS = ['AppShell.tsx', 'AccountMenu.tsx', 'Account.tsx', 'TwoStepSignIn.tsx']
/** Words that are the same in every language. */
const ALLOWED = new Set(['Philo'])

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
    expect(format('Last used {date}', { date: 'today' }, 'en')).toBe('Last used today')
  })

  it('falls back to English for a key Spanish leaves out', async () => {
    await setLanguage('es')
    expect(translate('shell', 'leads')).toBe('Prospectos')
    expect(translate('settings', 'telegram')).toBe('Telegram')
  })
})

describe('translated screens', () => {
  it('have no words typed straight into their markup', () => {
    for (const file of TRANSLATED_SCREENS) {
      const source = readFileSync(`${import.meta.dirname}/../src/${file}`, 'utf8')
      const text = [...source.matchAll(/(?<![=-])>\s*([A-Za-z][^<>{}]*?)\s*</g)].map((match) => match[1]!)
      const attributes = [
        ...source.matchAll(/\b(?:title|description|aria-label|ariaLabel|placeholder|label)="([^"]*[A-Za-z][^"]*)"/g),
      ].map((match) => match[1]!)
      const found = [...text, ...attributes].filter((words) => !ALLOWED.has(words.trim()))
      expect(found, file).toEqual([])
    }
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
