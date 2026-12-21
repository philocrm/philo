/**
 * A language model the core can ask for text — ADR-0033. The core builds one
 * from the instance's AI settings (any OpenAI-compatible endpoint); a hosted
 * module may supply its own. Not yet a listed Module Interface: listing it
 * waits for the hosted managed-AI module (ADR-0033, Provider).
 */
export interface ModelProvider {
  /** The model name, as written to the request log. */
  readonly model: string
  complete(request: ModelRequest): Promise<ModelResult>
}

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface ModelRequest {
  messages: ModelMessage[]
  maxTokens: number
  /** Ask for a JSON object back. Endpoints that ignore it still get the instruction in the prompt. */
  json?: boolean
  temperature?: number
  signal?: AbortSignal
}

export type ModelResult =
  | { ok: true; text: string; inputTokens: number | null; outputTokens: number | null }
  | { ok: false; error: string }
