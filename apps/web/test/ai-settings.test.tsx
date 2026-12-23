import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Settings } from '../src/Settings.tsx'
import { installFakeApi } from './support/fake-api.ts'

// The AI settings screen — ADR-0033.

function renderAi() {
  return render(<Settings section="ai" currentUserId={7} isAdmin onSessionExpired={vi.fn()} />)
}

describe('AI settings', () => {
  it('saves an endpoint, keeps the key write-only, and turns AI on', async () => {
    const api = installFakeApi({})
    renderAi()
    fireEvent.change(await screen.findByLabelText('Endpoint'), { target: { value: 'http://localhost:11434/v1' } })
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'llama3.2' } })
    fireEvent.change(screen.getByLabelText(/API key/), { target: { value: 'sk-local' } })
    fireEvent.click(screen.getByLabelText('Turn AI on'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await screen.findByText('Saved.')
    expect(api.aiSettings).toMatchObject({ enabled: true, baseUrl: 'http://localhost:11434/v1', model: 'llama3.2' })
    expect(api.aiApiKey).toBe('sk-local')
    expect((screen.getByLabelText(/API key/) as HTMLInputElement).value).toBe('')
    expect(screen.getByText('API key (stored; type to replace)')).toBeTruthy()
  })

  it("tests the stored endpoint and shows the model's answer or its error", async () => {
    const api = installFakeApi({})
    api.aiSettings = { ...api.aiSettings, baseUrl: 'https://models.example.com/v1', model: 'small' }
    renderAi()
    fireEvent.click(await screen.findByRole('button', { name: 'Test connection' }))
    await screen.findByText('The model answered: "Hello!"')

    api.aiTestAnswer = {
      status: 502,
      body: { error: 'model_failed', detail: 'The endpoint answered 401: Incorrect API key provided' },
    }
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        'The model did not answer. The endpoint answered 401: Incorrect API key provided',
      ),
    )
  })

  it('says what to fill in before AI can be turned on', async () => {
    installFakeApi({})
    renderAi()
    fireEvent.click(await screen.findByLabelText('Turn AI on'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Fill in an endpoint and a model, then save.')
  })

  it('is gone from the settings while the deployment locks AI off, and a direct link says why', async () => {
    const api = installFakeApi({})
    api.aiLocked = true
    renderAi()
    expect((await screen.findByRole('status')).textContent).toMatch(/turned off for this server/)
    expect(screen.queryByLabelText('Turn AI on')).toBeNull()
    await waitFor(() => expect(screen.queryByRole('link', { name: 'AI' })).toBeNull())
    expect(screen.getByRole('link', { name: 'Website chat' })).toBeTruthy()
  })

  it('stays listed when AI is not locked', async () => {
    installFakeApi({})
    renderAi()
    await screen.findByLabelText('Endpoint')
    expect(screen.getByRole('link', { name: 'AI' })).toBeTruthy()
  })
})
