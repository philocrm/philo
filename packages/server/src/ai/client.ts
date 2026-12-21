import type { ModelProvider, ModelRequest, ModelResult } from '@philo/contracts'
import type { AiSettings } from './settings.ts'

/** ADR-0033: one call never holds a request longer than this. */
export const MODEL_TIMEOUT_MS = 60_000
/** An answer larger than this is not a summary; refuse it rather than buffer it. */
const MAX_RESPONSE_BYTES = 1_000_000

/**
 * Any OpenAI-compatible chat-completions endpoint — ADR-0033. One `fetch`, no
 * vendor SDK. Redirects are refused so the key never follows one to another host.
 */
export function openAiCompatible(config: AiSettings, fetchImpl: typeof fetch = fetch): ModelProvider {
  return {
    model: config.model,
    async complete(request: ModelRequest): Promise<ModelResult> {
      const body: Record<string, unknown> = {
        model: config.model,
        messages: request.messages,
        max_tokens: request.maxTokens,
        temperature: request.temperature ?? 0.2,
      }
      if (request.json === true) body['response_format'] = { type: 'json_object' }
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (config.apiKey !== '') headers['authorization'] = `Bearer ${config.apiKey}`
      const timeout = AbortSignal.timeout(MODEL_TIMEOUT_MS)
      const signal = request.signal === undefined ? timeout : AbortSignal.any([timeout, request.signal])

      let response: Response
      try {
        response = await fetchImpl(`${config.baseUrl}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          redirect: 'error',
          signal,
        })
      } catch (cause) {
        const name = cause instanceof Error ? cause.name : ''
        return {
          ok: false,
          error: name === 'TimeoutError' ? 'The model did not answer in time.' : 'Could not reach the model endpoint.',
        }
      }
      const text = await readCapped(response)
      if (!response.ok) return { ok: false, error: `The endpoint answered ${response.status}${describe(text)}` }
      let parsed: unknown
      try {
        parsed = JSON.parse(text ?? '')
      } catch {
        return { ok: false, error: 'The endpoint did not answer with JSON.' }
      }
      return readCompletion(parsed)
    },
  }
}

async function readCapped(response: Response): Promise<string | undefined> {
  const length = Number(response.headers.get('content-length'))
  if (Number.isFinite(length) && length > MAX_RESPONSE_BYTES) return undefined
  const text = await response.text().catch(() => undefined)
  return text !== undefined && text.length <= MAX_RESPONSE_BYTES ? text : undefined
}

/** A short, single-line excerpt of an error body: endpoints put the reason there. */
function describe(text: string | undefined): string {
  if (text === undefined || text.trim() === '') return '.'
  let message = text
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown }
    const inner = typeof parsed.error === 'object' ? parsed.error?.message : (parsed.error ?? parsed.message)
    if (typeof inner === 'string') message = inner
  } catch {
    // Not JSON: use the text as it is.
  }
  return `: ${message.replace(/\s+/g, ' ').trim().slice(0, 200)}`
}

function readCompletion(parsed: unknown): ModelResult {
  if (typeof parsed !== 'object' || parsed === null)
    return { ok: false, error: 'The endpoint answered with no choices.' }
  const record = parsed as { choices?: unknown; usage?: unknown }
  const first = Array.isArray(record.choices)
    ? (record.choices[0] as { message?: { content?: unknown } } | undefined)
    : undefined
  const content = first?.message?.content
  if (typeof content !== 'string') return { ok: false, error: 'The endpoint answered with no choices.' }
  const usage = (typeof record.usage === 'object' && record.usage !== null ? record.usage : {}) as Record<
    string,
    unknown
  >
  return {
    ok: true,
    text: content,
    inputTokens: count(usage['prompt_tokens']),
    outputTokens: count(usage['completion_tokens']),
  }
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}
