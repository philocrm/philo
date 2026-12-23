import { describe, expect, it } from 'vitest'
import { createMcpApp } from '../src/app.ts'

const app = createMcpApp({ apiBaseUrl: 'https://philo.example.com', publicUrl: 'https://philo.example.com/mcp', skills: null })

describe('server card — SEP-2127', () => {
  it('is found from the domain and says where to connect, to anyone', async () => {
    const catalog = await app.request('/.well-known/ai-catalog.json')
    expect(catalog.headers.get('content-type')).toBe('application/ai-catalog+json')
    const { entries } = (await catalog.json()) as { entries: { type: string; url: string }[] }
    expect(entries).toEqual([
      { identifier: 'urn:air:philo.example.com:mcp:philo', type: 'application/mcp-server-card+json', url: 'https://philo.example.com/mcp/server-card' },
    ])

    const res = await app.request(new URL(entries[0]!.url).pathname, { headers: { origin: 'https://client.example.com' } })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/mcp-server-card+json')
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    const card = (await res.json()) as { name: string; description: string; remotes: unknown[] }
    expect(card.name).toBe('com.example.philo/philo')
    expect(card.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/)
    expect(card.description.length).toBeLessThanOrEqual(100)
    expect(card.remotes).toEqual([
      { type: 'streamable-http', url: 'https://philo.example.com/mcp', supportedProtocolVersions: ['2026-07-28', '2025-11-25'] },
    ])
  })

  it('answers 304 to a client that has it', async () => {
    const etag = (await app.request('/mcp/server-card')).headers.get('etag')!
    const again = await app.request('/mcp/server-card', { headers: { 'if-none-match': etag } })
    expect(again.status).toBe(304)
    expect(again.headers.get('cache-control')).toBe('public, max-age=3600')
  })
})
