import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ConversionConnection } from '../src/api.ts'
import { FunnelSettings } from '../src/FunnelSettings.tsx'
import { installFakeApi } from './support/fake-api.ts'

function metaConnection(overrides: Partial<ConversionConnection> = {}): ConversionConnection {
  return {
    id: 1,
    funnelId: 1,
    provider: 'meta',
    enabled: false,
    config: { datasetId: '987654321', testEventCode: '' },
    hasSecret: true,
    credentialLabel: null,
    stageEvents: [],
    clickIdKeys: {},
    contactFields: ['email', 'phone'],
    requirePlatformId: true,
    consentKey: '',
    phoneCountryCode: '',
    actor: 'user:1',
    createdAt: '2026-07-01T12:00:00.000Z',
    lastOutcome: null,
    sentSinceBoot: 0,
    skippedSinceBoot: 0,
    ...overrides,
  }
}

function googleConnection(overrides: Partial<ConversionConnection> = {}): ConversionConnection {
  return metaConnection({
    id: 2,
    provider: 'google',
    config: { customerId: '1234567890', loginCustomerId: '', auth: 'service_account' },
    credentialLabel: 'philo@example-project.iam.gserviceaccount.com',
    ...overrides,
  })
}

const KEY_FILE = JSON.stringify({
  type: 'service_account',
  client_email: 'philo@example-project.iam.gserviceaccount.com',
  private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
})

describe('Google Ads ad tracking', () => {
  it('connects with a pasted key, and shows only which service account it signs in as', async () => {
    const api = installFakeApi()
    render(<FunnelSettings section="tracking" onSessionExpired={vi.fn()} />)
    const form = await screen.findByRole('form', { name: 'Connect Google Ads' })
    fireEvent.change(within(form).getByLabelText(/^Customer ID/), { target: { value: '123-456-7890' } })
    fireEvent.change(within(form).getByLabelText('Service account key'), { target: { value: KEY_FILE } })
    fireEvent.click(within(form).getByRole('button', { name: 'Connect' }))

    expect(await screen.findByText('Connected to Google Ads. Pick the stages to report, then turn it on.')).toBeDefined()
    expect(api.conversions).toMatchObject([{ provider: 'google', enabled: false, config: { customerId: '1234567890' } }])
    expect(api.conversionSecrets[1]).toBe(KEY_FILE)
    expect(await screen.findByText('Signs in as philo@example-project.iam.gserviceaccount.com.')).toBeDefined()
    expect(document.body.textContent).not.toContain('PRIVATE KEY')
    // Meta can still be connected beside it.
    expect(screen.getByRole('form', { name: 'Connect Meta' })).toBeDefined()
  })

  it('reports stages as conversion action IDs and keeps the key out of the save', async () => {
    const api = installFakeApi({ conversions: [googleConnection()] })
    render(<FunnelSettings section="tracking" onSessionExpired={vi.fn()} />)
    const form = await screen.findByRole('form', { name: 'Google Ads settings' })
    fireEvent.click(within(form).getByLabelText('Contacted'))
    const action = within(form).getByLabelText('Conversion action ID for Contacted') as HTMLInputElement
    expect(action.value).toBe('')
    fireEvent.change(action, { target: { value: '987654321' } })
    fireEvent.change(within(form).getByLabelText(/^Form field with the Google click ID/), { target: { value: 'gclid' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Saved.')).toBeDefined()
    expect(api.conversions[0]).toMatchObject({
      stageEvents: [{ stageId: 2, eventName: '987654321' }],
      clickIdKeys: { gclid: 'gclid' },
      hasSecret: true,
    })
    const patch = api.calls.find((call) => call.method === 'PATCH')!.body as Record<string, unknown>
    expect(patch).not.toHaveProperty('secret')
  })

  it('warns that a new customer ID clears the saved key', async () => {
    installFakeApi({ conversions: [googleConnection()] })
    render(<FunnelSettings section="tracking" onSessionExpired={vi.fn()} />)
    const form = await screen.findByRole('form', { name: 'Google Ads settings' })
    fireEvent.change(within(form).getByLabelText(/^Customer ID/), { target: { value: '9999999999' } })
    expect(within(form).getByText('A new Google Ads account needs its key added again. The saved one will be cleared.')).toBeDefined()
  })

  it('turns on only after saying what goes to Google, and explains a refusal in Google terms', async () => {
    installFakeApi({ conversions: [googleConnection()] })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<FunnelSettings section="tracking" onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }))
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('sent to Google Ads: the click IDs Google issued'))
    expect(await screen.findByText('It needs a service account key and at least one stage before it can be on.')).toBeDefined()
  })
})

describe('Sign in with Google', () => {
  it('connects with an OAuth client, then sends the browser to Google', async () => {
    const api = installFakeApi()
    const assign = vi.fn()
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, assign } as Location)
    render(<FunnelSettings section="tracking" onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByLabelText(/With Sign in with Google/))
    const form = await screen.findByRole('form', { name: 'Connect Google Ads' })
    expect(within(form).getByText(/\/conversions\/google\/callback as an authorized redirect URI/)).toBeDefined()
    fireEvent.change(within(form).getByLabelText(/^Customer ID/), { target: { value: '1234567890' } })
    fireEvent.change(within(form).getByLabelText(/^OAuth client ID/), { target: { value: '1-a.apps.googleusercontent.com' } })
    fireEvent.change(within(form).getByLabelText('OAuth client secret'), { target: { value: 'GOCSPX-secret' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Connect' }))

    expect(await screen.findByText(/Sign in with Google, pick the stages/)).toBeDefined()
    expect(api.conversions[0]).toMatchObject({ provider: 'google', config: { auth: 'oauth', clientId: '1-a.apps.googleusercontent.com' } })
    expect(await screen.findByText('Not signed in with Google yet.')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }))
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/v2/auth?state=fake'))
  })

  it('says how a sign-in ended, once', async () => {
    window.history.replaceState(null, '', '/funnel/tracking?google=failed')
    installFakeApi({
      conversions: [googleConnection({ config: { customerId: '1234567890', auth: 'oauth', clientId: 'x.apps.googleusercontent.com' }, credentialLabel: 'owner@example.com' })],
    })
    render(<FunnelSettings section="tracking" onSessionExpired={vi.fn()} />)
    expect(await screen.findByText(/Google refused the sign-in/)).toBeDefined()
    // Cleared in an effect, which may run after the text is first painted.
    await waitFor(() => expect(window.location.search).toBe(''))
    expect(await screen.findByRole('button', { name: 'Sign in again' })).toBeDefined()
  })
})

describe('funnel ad tracking settings', () => {
  it('connects Meta off, without ever showing the token back', async () => {
    const api = installFakeApi()
    render(<FunnelSettings section="tracking" onSessionExpired={vi.fn()} />)
    const form = await screen.findByRole('form', { name: 'Connect Meta' })
    fireEvent.change(within(form).getByLabelText('Dataset ID'), { target: { value: '987654321' } })
    fireEvent.change(within(form).getByLabelText('Access token'), { target: { value: 'EAA-secret' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Connect' }))

    expect(await screen.findByText('Connected to Meta. Pick the stages to report, then turn it on.')).toBeDefined()
    expect(api.conversions).toMatchObject([{ provider: 'meta', enabled: false, config: { datasetId: '987654321' } }])
    expect(api.conversionSecrets[1]).toBe('EAA-secret')
    expect(await screen.findByText(/Meta/, { selector: 'strong' })).toBeDefined()
    expect(document.body.textContent).not.toContain('EAA-secret')
    const token = screen.getByLabelText(/^Access token/) as HTMLInputElement
    expect(token.value).toBe('')
    expect(token.placeholder).toBe('Saved. Enter a new one to replace it.')
  })

  it('saves the stages, names and matching settings', async () => {
    const api = installFakeApi({ conversions: [metaConnection()] })
    render(<FunnelSettings section="tracking" onSessionExpired={vi.fn()} />)
    const form = await screen.findByRole('form', { name: 'Meta settings' })
    fireEvent.click(within(form).getByLabelText('Contacted'))
    fireEvent.change(within(form).getByLabelText('Event name for Contacted'), { target: { value: 'QualifiedLead' } })
    fireEvent.click(within(form).getByLabelText('Closed'))
    fireEvent.change(within(form).getByLabelText(/^Form field with the Meta lead ID/), { target: { value: 'meta_lead_id' } })
    fireEvent.change(within(form).getByLabelText(/^Phone country code/), { target: { value: '1' } })
    fireEvent.click(within(form).getByLabelText(/Only send leads that came from Meta/))
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Saved.')).toBeDefined()
    expect(api.conversions[0]).toMatchObject({
      stageEvents: [
        { stageId: 2, eventName: 'QualifiedLead' },
        { stageId: 3, eventName: 'Closed' },
      ],
      clickIdKeys: { lead_id: 'meta_lead_id', fbc: '' },
      phoneCountryCode: '1',
      requirePlatformId: false,
      hasSecret: true,
    })
    const patch = api.calls.find((call) => call.method === 'PATCH')!.body as Record<string, unknown>
    expect(patch).not.toHaveProperty('secret')
  })

  it('chooses which identifiers go, one box each (ADR-0023)', async () => {
    const api = installFakeApi({ conversions: [metaConnection()] })
    render(<FunnelSettings section="tracking" onSessionExpired={vi.fn()} />)
    const form = await screen.findByRole('form', { name: 'Meta settings' })
    expect((within(form).getByLabelText('Email') as HTMLInputElement).checked).toBe(true)
    fireEvent.click(within(form).getByLabelText('Phone'))
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Saved.')).toBeDefined()
    expect(api.conversions[0]!.contactFields).toEqual(['email'])
    const patch = api.calls.find((call) => call.method === 'PATCH')!.body as Record<string, unknown>
    expect(patch).not.toHaveProperty('sendContact')
  })

  it('turns on only after saying what will be shared', async () => {
    const api = installFakeApi({ conversions: [metaConnection({ stageEvents: [{ stageId: 2, eventName: 'Contacted' }] })] })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    render(<FunnelSettings section="tracking" onSessionExpired={vi.fn()} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }))
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('SHA-256 hashes of the email and phone'))
    expect(api.conversions[0]!.enabled).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }))
    expect(await screen.findByText(/Meta tracking is on/)).toBeDefined()
    expect(api.conversions[0]!.enabled).toBe(true)

    fireEvent.click(await screen.findByRole('button', { name: 'Turn off' }))
    expect(await screen.findByText('Meta tracking turned off.')).toBeDefined()
    expect(api.conversions[0]!.enabled).toBe(false)
  })

  it('says why it cannot turn on without a stage', async () => {
    installFakeApi({ conversions: [metaConnection()] })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<FunnelSettings section="tracking" onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }))
    expect(await screen.findByText('It needs an access token and at least one stage before it can be on.')).toBeDefined()
  })

  it('tests the connection and shows how it went', async () => {
    installFakeApi({
      conversions: [metaConnection()],
      conversionTestResult: { at: '2026-07-01T12:00:00.000Z', status: 400, ok: false, error: 'HTTP 400: Invalid OAuth access token' },
    })
    render(<FunnelSettings section="tracking" onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Test' }))
    expect(await screen.findByText('Test failed: HTTP 400: Invalid OAuth access token.')).toBeDefined()
  })

  it('warns that a new dataset clears the saved token', async () => {
    installFakeApi({ conversions: [metaConnection()] })
    render(<FunnelSettings section="tracking" onSessionExpired={vi.fn()} />)
    const form = await screen.findByRole('form', { name: 'Meta settings' })
    fireEvent.change(within(form).getByLabelText('Dataset ID'), { target: { value: '111' } })
    expect(within(form).getByText('A new dataset needs its own access token. The saved one will be cleared.')).toBeDefined()
  })

  it('disconnects after a confirm', async () => {
    const api = installFakeApi({ conversions: [metaConnection()] })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<FunnelSettings section="tracking" onSessionExpired={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))
    expect(await screen.findByText('Disconnected from Meta.')).toBeDefined()
    expect(api.conversions).toEqual([])
    expect(await screen.findByRole('form', { name: 'Connect Meta' })).toBeDefined()
  })
})
