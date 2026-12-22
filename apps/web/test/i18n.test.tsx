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
const TRANSLATED_SCREENS = [
  'AppShell.tsx',
  'AccountMenu.tsx',
  'Account.tsx',
  'TwoStepSignIn.tsx',
  'LeadList.tsx',
  'LeadDetail.tsx',
  'LeadMessages.tsx',
  'LeadNextStep.tsx',
  'LeadFields.tsx',
  'LeadChecklist.tsx',
  'LeadBrief.tsx',
  'LeadViews.tsx',
  'LeadSearchBox.tsx',
  'NewLead.tsx',
  'LeadBookings.tsx',
  'LeadChats.tsx',
  'LeadSequence.tsx',
  'LeadVisits.tsx',
  'StageColumn.tsx',
  'PortalRequestsEditor.tsx',
  'FunnelBoard.tsx',
  'Desk.tsx',
  'ChatSettings.tsx',
  'AiSettings.tsx',
  'SavedReplies.tsx',
  'AiSearch.tsx',
  'App.tsx',
  'FunnelSwitcher.tsx',
  'FunnelPicker.tsx',
  'StageEmailPrompt.tsx',
  'StageFieldPrompt.tsx',
  'Settings.tsx',
  'People.tsx',
  'Reports.tsx',
  'ServerStatus.tsx',
  'BackupSettings.tsx',
  'ApiKeys.tsx',
  'AuditLog.tsx',
  'UnfiledEmail.tsx',
  'InstallHelper.tsx',
  'AdOptOuts.tsx',
  'TrackingSettings.tsx',
  'PortalSettings.tsx',
  'LeadPortal.tsx',
  'GatewaySettings.tsx',
  'ScheduleSettings.tsx',
  'TelegramSettings.tsx',
  'Webhooks.tsx',
  'EmailTemplates.tsx',
  'IntakeDetails.tsx',
  'FunnelSettings.tsx',
  'FunnelFields.tsx',
  'FunnelChecklist.tsx',
  'FunnelRules.tsx',
  'FunnelBookings.tsx',
  'FunnelSequences.tsx',
  'FunnelImport.tsx',
  'FormBuilder.tsx',
  'FunnelConversions.tsx',
]
/** Words that are the same in every language. */
const ALLOWED = new Set(['Philo', 'start_date', 'Authorization', 'Bearer …'])
/** Text between a `>` and the next `<`, after any leading punctuation. Code samples are left as written. */
const MARKUP_TEXT = /(?<![=-])(?<!<code)>\s*[,.;:!?]*\s*([A-Za-z][^<>{}]*?)\s*</g
/** A `{…}` with no markup inside: a value dropped into the sentence around it. */
const EXPRESSION = /\{[^{}<>]*\}/g
/** Comments, which hold prose that is never shown. */
const COMMENT = /\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm
/** Code, and example addresses and keys, which read the same in every language. */
const TYPE_CODE = /:\s*(?:boolean|string|number|\(|[A-Z]\w*$)|&&|=>|\breturn\b|^https?:\/\/|^\S*[@:…]\S*$|^\S+\.\S+$|^[a-z]+(_[a-z]+)+$/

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

describe('translated screens', () => {
  it('have no words typed straight into their markup', () => {
    for (const file of TRANSLATED_SCREENS) {
      const source = readFileSync(`${import.meta.dirname}/../src/${file}`, 'utf8')
        .replaceAll(COMMENT, '')
        // Inner values first, so a sentence with a value in it reads as one piece of text.
        .replaceAll(EXPRESSION, ' ')
        .replaceAll(EXPRESSION, ' ')
        .replaceAll(EXPRESSION, ' ')
      const text = [...source.matchAll(MARKUP_TEXT)].map((match) => match[1]!)
      const attributes = [
        ...source.matchAll(/\b(?:title|description|aria-label|ariaLabel|placeholder|label)="([^"]*[A-Za-z][^"]*)"/g),
      ].map((match) => match[1]!)
      const found = [...text, ...attributes].filter((words) => !ALLOWED.has(words.trim()) && !TYPE_CODE.test(words))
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
