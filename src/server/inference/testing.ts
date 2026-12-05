// Test helpers for the inference engines: a scripted fake HTTP server and recorded-shape Anthropic
// SSE / OpenAI JSON responses. Not imported by production code.

export interface RecordedRequest {
  method: string
  path: string
  headers: Record<string, string>
  body: unknown
}

export type FakeResponder = (req: RecordedRequest, index: number) => Response | Promise<Response>

export interface FakeServer {
  url: string
  requests: RecordedRequest[]
  stop: () => void
}

/** A local HTTP server; `respond` gets every request (in order) and returns the response. */
export function fakeServer(respond: FakeResponder): FakeServer {
  const requests: RecordedRequest[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const url = new URL(request.url)
      const text = await request.text()
      let body: unknown = text
      try {
        body = text ? JSON.parse(text) : null
      } catch {
        // keep text
      }
      const recorded: RecordedRequest = {
        method: request.method,
        path: url.pathname,
        headers: Object.fromEntries(request.headers.entries()),
        body,
      }
      requests.push(recorded)
      return respond(recorded, requests.length - 1)
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) }
}

export type AnthropicBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'thinking'; thinking: string; signature: string }

/** A Messages API streaming response (SSE) for one assistant message, as the API sends it. */
export function anthropicSse(
  blocks: AnthropicBlock[],
  options: {
    stopReason?: string
    stopDetails?: unknown
    inputTokens?: number
    outputTokens?: number
    cacheRead?: number
    model?: string
  } = {},
): Response {
  const events: Array<[string, unknown]> = []
  events.push([
    'message_start',
    {
      type: 'message_start',
      message: {
        id: `msg_${Math.random().toString(36).slice(2)}`,
        type: 'message',
        role: 'assistant',
        model: options.model ?? 'claude-opus-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: options.inputTokens ?? 100,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: options.cacheRead ?? 0,
        },
      },
    },
  ])
  blocks.forEach((block, index) => {
    if (block.type === 'text') {
      events.push([
        'content_block_start',
        { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
      ])
      events.push([
        'content_block_delta',
        { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } },
      ])
    } else if (block.type === 'thinking') {
      events.push([
        'content_block_start',
        { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } },
      ])
      events.push([
        'content_block_delta',
        { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature } },
      ])
    } else {
      events.push([
        'content_block_start',
        {
          type: 'content_block_start',
          index,
          content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
        },
      ])
      events.push([
        'content_block_delta',
        {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
        },
      ])
    }
    events.push(['content_block_stop', { type: 'content_block_stop', index }])
  })
  events.push([
    'message_delta',
    {
      type: 'message_delta',
      delta: {
        stop_reason: options.stopReason ?? (blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn'),
        stop_sequence: null,
        stop_details: options.stopDetails ?? null,
      },
      usage: { output_tokens: options.outputTokens ?? 50 },
    },
  ])
  events.push(['message_stop', { type: 'message_stop' }])
  const body = events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join('')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

/** An Anthropic API error body. */
export function anthropicError(
  status: number,
  type: string,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return Response.json({ type: 'error', error: { type, message } }, { status, headers })
}

export interface OpenAiToolCall {
  id: string
  name: string
  arguments: unknown
}

/** A Chat Completions response. */
export function openAiCompletion(
  message: { content?: string | null; toolCalls?: OpenAiToolCall[]; refusal?: string | null },
  options: {
    finishReason?: string
    promptTokens?: number
    completionTokens?: number
    cost?: number
    noUsage?: boolean
  } = {},
): Response {
  const toolCalls = message.toolCalls?.map((c) => ({
    id: c.id,
    type: 'function',
    function: { name: c.name, arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments) },
  }))
  const usage: Record<string, unknown> = {
    prompt_tokens: options.promptTokens ?? 100,
    completion_tokens: options.completionTokens ?? 20,
    total_tokens: (options.promptTokens ?? 100) + (options.completionTokens ?? 20),
  }
  if (options.cost !== undefined) usage.cost = options.cost
  return Response.json({
    id: `chatcmpl-${Math.random().toString(36).slice(2)}`,
    object: 'chat.completion',
    created: 1_700_000_000,
    model: 'test-model',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: message.content ?? null,
          refusal: message.refusal ?? null,
          ...(toolCalls ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: options.finishReason ?? (toolCalls?.length ? 'tool_calls' : 'stop'),
      },
    ],
    ...(options.noUsage ? {} : { usage }),
  })
}

export function openAiError(
  status: number,
  message: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  return Response.json({ error: { message, type: 'invalid_request_error', ...extra } }, { status, headers })
}
