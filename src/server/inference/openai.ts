import OpenAI from 'openai'
import type {
  ChatCompletion,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions'
import { classifyHttpStatus, humanMessage, InferenceError } from './errors'
import type { AgentRequest, AgentResult, InferenceEngine, ModelInfo, TestResult } from './index'
import { extractJson, outputSchema, repairInstruction, validateOutput } from './output'
import { RunContext } from './run-context'
import { makeToolRunner, SUBMIT_TOOL, submitToolDef, systemFor, toolInstructions, WORKSPACE_TOOLS } from './tools'
import { guardedFetch } from './url-guard'

// One engine for OpenAI, OpenRouter and any OpenAI-compatible endpoint (architecture §8).
//
// API surface: Chat Completions with function tools — the one thing OpenAI, OpenRouter, vLLM,
// Ollama, LM Studio, LiteLLM and most gateways all implement. The final answer is a
// `submit_result` function call validated with zod (repair once, then fail). We deliberately do
// not rely on `response_format: json_schema` (spotty support) or `parallel_tool_calls` /
// `max_completion_tokens` (rejected by some servers); we never send a token cap at all.
//
// Degrading: if the endpoint/model rejects tools on the first turn, the run restarts in "JSON
// mode" — no tools, the JSON Schema in the system prompt, `response_format: json_object` when
// accepted — and the answer is pulled out of the text. The decision is remembered per
// (base URL, model). Without tools the model cannot explore the checkout; the prompt still has the diff.
//
// A call wanted in seconds (`AgentRequest.effort: "low"`) asks for low reasoning effort where the API
// has a documented way to: `reasoning_effort` on OpenAI, `reasoning.effort` on OpenRouter. Models
// that do not reason reject it on OpenAI; the call is then repeated without it, and that is
// remembered per (base URL, model). Compatible endpoints are never sent it: too many reject
// parameters they do not know.

export type OpenAiKind = 'openai' | 'openrouter' | 'openai_compatible'

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'

export interface OpenAiEngineOptions {
  kind: OpenAiKind
  apiKey?: string | null
  baseURL?: string | null
  /** openai_compatible only: allow loopback/private addresses (SQUASH_ALLOW_PRIVATE_PROVIDER_URLS). */
  allowPrivateUrls?: boolean
  /** Tests: skip the SSRF guard (fake servers listen on loopback). */
  unguarded?: boolean
  maxRetries?: number
}

type Mode = 'tools' | 'json' | 'json_plain'
const modeCache = new Map<string, Mode>()

/** (base URL, model) pairs that rejected a reasoning-effort parameter. */
const effortRejected = new Set<string>()

export function resetOpenAiModeCache(): void {
  modeCache.clear()
  effortRejected.clear()
}

const NON_CHAT_MODEL =
  /embed|tts|whisper|dall-e|davinci|babbage|moderation|transcribe|realtime|audio|image|search|sora/i

/**
 * Per-token USD prices as a model list reports them (OpenRouter: `pricing.prompt` /
 * `pricing.completion`, decimal strings). Anything else, or a nonsensical value, is "not reported".
 */
export function listedPricing(raw: unknown): ModelInfo['pricing'] {
  if (!raw || typeof raw !== 'object') return undefined
  const { prompt, completion } = raw as { prompt?: unknown; completion?: unknown }
  const input = typeof prompt === 'string' || typeof prompt === 'number' ? Number(prompt) : Number.NaN
  const output = typeof completion === 'string' || typeof completion === 'number' ? Number(completion) : Number.NaN
  if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) return undefined
  return { input, output }
}

export class OpenAiEngine implements InferenceEngine {
  readonly kind: OpenAiKind
  private readonly client: OpenAI
  private readonly baseURL: string

  constructor(options: OpenAiEngineOptions) {
    this.kind = options.kind
    this.baseURL =
      options.baseURL?.replace(/\/+$/, '') ||
      (options.kind === 'openrouter' ? OPENROUTER_BASE_URL : 'https://api.openai.com/v1')
    const guarded = options.kind === 'openai_compatible' && !options.unguarded
    this.client = new OpenAI({
      // Compatible servers without auth still need a non-empty string for the SDK.
      apiKey: options.apiKey || 'not-needed',
      baseURL: this.baseURL,
      maxRetries: options.maxRetries ?? 2,
      defaultHeaders: options.kind === 'openrouter' ? { 'X-Title': 'squash' } : undefined,
      fetch: guarded ? (guardedFetch({ allowPrivate: options.allowPrivateUrls === true }) as typeof fetch) : undefined,
    })
  }

  async listModels(): Promise<ModelInfo[]> {
    try {
      const out: ModelInfo[] = []
      for await (const m of this.client.models.list()) {
        const extra = m as unknown as { name?: unknown; context_length?: unknown; pricing?: unknown }
        if (this.kind === 'openai' && NON_CHAT_MODEL.test(m.id)) continue
        out.push({
          id: m.id,
          name: typeof extra.name === 'string' && extra.name ? extra.name : m.id,
          contextWindow: typeof extra.context_length === 'number' ? extra.context_length : undefined,
          pricing: listedPricing(extra.pricing),
        })
        if (out.length >= 2000) break
      }
      return out.sort((a, b) => a.id.localeCompare(b.id))
    } catch (error) {
      throw classifyOpenAiError(error)
    }
  }

  async test(model?: string): Promise<TestResult> {
    try {
      if (this.kind === 'openrouter') {
        // The model list is public on OpenRouter; /key is the authenticated, free check.
        await this.client.get('/key')
        if (model && !(await this.modelListed(model))) {
          return { ok: false, error: `OpenRouter has no model "${model}". Check the id on openrouter.ai/models.` }
        }
        return { ok: true }
      }
      if (this.kind === 'openai') {
        if (model) await this.client.models.retrieve(model)
        else await this.client.models.list()
        return { ok: true }
      }
      // openai_compatible: /models is common but not universal.
      try {
        const listed = await this.modelIds()
        if (model && listed.length > 0 && !listed.includes(model)) {
          return {
            ok: false,
            error: `The endpoint does not serve a model called "${model}". It lists: ${listed.slice(0, 10).join(', ')}.`,
          }
        }
        if (!model || listed.length > 0) return { ok: true }
      } catch (error) {
        const classified = classifyOpenAiError(error)
        if (classified.kind !== 'model_not_found' && classified.kind !== 'bad_request') throw classified
        if (!model) return { ok: true } // reachable, just no /models endpoint
      }
      // No usable /models: a one-token completion proves the endpoint and model (self-hosted, so free).
      await this.client.chat.completions.create({
        model: model as string,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
      })
      return { ok: true }
    } catch (error) {
      return { ok: false, error: humanMessage(classifyOpenAiError(error)) }
    }
  }

  private async modelIds(): Promise<string[]> {
    const ids: string[] = []
    for await (const m of this.client.models.list()) {
      ids.push(m.id)
      if (ids.length >= 5000) break
    }
    return ids
  }

  private async modelListed(model: string): Promise<boolean> {
    return (await this.modelIds()).includes(model)
  }

  async run<T>(req: AgentRequest<T>): Promise<AgentResult<T>> {
    const ctx = new RunContext(req.signal, req.timeoutMs)
    const cacheKey = `${this.baseURL}::${req.model}`
    const remember = (mode: Mode) => modeCache.set(cacheKey, mode)
    try {
      const mode = modeCache.get(cacheKey) ?? 'tools'
      try {
        return await this.loop(req, ctx, mode, remember)
      } catch (error) {
        if (!(error instanceof ToolsUnsupported)) throw error
        remember('json')
        return await this.loop(req, ctx, 'json', remember, error.usage)
      }
    } catch (error) {
      throw ctx.stopReason ?? classifyOpenAiError(error)
    } finally {
      ctx.dispose()
    }
  }

  private async loop<T>(
    req: AgentRequest<T>,
    ctx: RunContext,
    initialMode: Mode,
    remember: (mode: Mode) => void,
    carried?: Usage,
  ): Promise<AgentResult<T>> {
    let mode = initialMode
    const output = outputSchema(req.schema)
    const runner = makeToolRunner(req.workspaceDir, req.maxSteps)
    const usage: Usage = carried ?? { inputTokens: 0, outputTokens: 0 }
    const toolsMode = mode === 'tools'

    const tools: ChatCompletionTool[] = [...(req.workspaceDir ? WORKSPACE_TOOLS : []), submitToolDef(output.json)].map(
      (t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }),
    )

    const system = toolsMode
      ? `${systemFor(req.system, { workspaceTools: Boolean(req.workspaceDir) })}\n${toolInstructions(Boolean(req.workspaceDir))}`
      : `${systemFor(req.system, { workspaceTools: false })}\n\n## How to answer\nRespond with a single JSON object and nothing else (no prose, no code fences). ` +
        `It must match this JSON Schema:\n${JSON.stringify(output.json)}`
    const messages: ChatCompletionMessageParam[] = [
      { role: 'system', content: system },
      { role: 'user', content: req.prompt },
    ]
    let steps = 0
    let repairUsed = false
    const finish = (value: T): AgentResult<T> => ({ output: value, usage, steps, durationMs: ctx.elapsedMs })

    for (;;) {
      ctx.throwIfStopped()
      if (steps >= runner.limits.maxSteps + (repairUsed ? 1 : 0)) {
        throw new InferenceError('invalid_output', `no final answer after ${steps} model turns (maxSteps)`)
      }

      let completion: ChatCompletion
      try {
        completion = await this.complete(req.model, messages, toolsMode ? tools : null, mode, ctx, req.effort === 'low')
      } catch (error) {
        if (toolsMode && steps === 0 && looksLikeToolsUnsupported(error)) throw new ToolsUnsupported(usage)
        if (mode === 'json' && looksLikeResponseFormatUnsupported(error)) {
          mode = 'json_plain'
          remember(mode)
          continue
        }
        throw error
      }
      steps++
      usage.inputTokens += completion.usage?.prompt_tokens ?? 0
      usage.outputTokens += completion.usage?.completion_tokens ?? 0
      const cost = (completion.usage as { cost?: unknown } | undefined)?.cost
      if (typeof cost === 'number' && Number.isFinite(cost)) usage.costUsd = (usage.costUsd ?? 0) + cost

      const choice = completion.choices?.[0]
      if (!choice) throw new InferenceError('unavailable', 'the endpoint returned no choices')
      const msg = choice.message
      if (choice.finish_reason === 'content_filter' || (typeof msg.refusal === 'string' && msg.refusal)) {
        throw new InferenceError('refused', msg.refusal || 'the provider content filter blocked the response')
      }
      const calls = (msg.tool_calls ?? []).filter(
        (c): c is Extract<typeof c, { type: 'function' }> => c.type === 'function',
      )
      if (choice.finish_reason === 'length' && calls.length > 0) {
        throw new InferenceError('invalid_output', 'the response was cut off in the middle of a tool call')
      }

      if (calls.length === 0) {
        const text = stripThinking(msg.content ?? '')
        const candidate = extractJson(text)
        const checked = candidate === undefined ? null : validateOutput(req.schema, candidate, output.wrapped)
        if (checked?.ok) return finish(checked.value)
        if (repairUsed)
          throw new InferenceError('invalid_output', checked ? checked.error : 'the model returned no JSON answer')
        repairUsed = true
        messages.push({ role: 'assistant', content: msg.content ?? '' })
        const how = toolsMode
          ? `call ${SUBMIT_TOOL} with the corrected answer`
          : 'reply with only the corrected JSON object'
        messages.push({
          role: 'user',
          content: checked
            ? repairInstruction(checked.error, how)
            : toolsMode
              ? `You did not call ${SUBMIT_TOOL}. Call it now with your complete answer.`
              : 'Your reply was not a JSON object. Reply with only the JSON object.',
        })
        continue
      }

      messages.push({ role: 'assistant', content: msg.content ?? null, tool_calls: msg.tool_calls })
      const submitCall = calls.find((c) => c.function.name === SUBMIT_TOOL)
      const replies: Array<{ id: string; content: string }> = []
      if (submitCall) {
        const args = parseArgs(submitCall.function.arguments)
        const checked = args.ok
          ? validateOutput(req.schema, args.value, output.wrapped)
          : { ok: false as const, error: `- arguments are not valid JSON: ${args.error}` }
        if (checked.ok) return finish(checked.value)
        if (repairUsed) throw new InferenceError('invalid_output', checked.error)
        repairUsed = true
        replies.push({ id: submitCall.id, content: repairInstruction(checked.error, `call ${SUBMIT_TOOL} again`) })
      }
      const others = calls.filter((c) => c !== submitCall)
      const executed = await Promise.all(
        others.map(async (c) => {
          const args = parseArgs(c.function.arguments)
          if (!args.ok) return { content: `Arguments are not valid JSON: ${args.error}`, isError: true }
          return runner.run(c.function.name, args.value)
        }),
      )
      others.forEach((c, i) => {
        const r = executed[i] as { content: string; isError: boolean }
        replies.push({ id: c.id, content: r.isError ? `Error: ${r.content}` : r.content })
      })
      // Tool messages must follow the assistant message in tool_call order.
      for (const c of calls) {
        const reply = replies.find((r) => r.id === c.id)
        messages.push({ role: 'tool', tool_call_id: c.id, content: reply?.content ?? '' })
      }
      if (steps === runner.limits.maxSteps - 1 || (runner.exhausted && !submitCall)) {
        messages.push({
          role: 'user',
          content: `You are out of tool budget. Your next response must call ${SUBMIT_TOOL} with your final answer.`,
        })
      }
    }
  }

  private async complete(
    model: string,
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionTool[] | null,
    mode: Mode,
    ctx: RunContext,
    quick = false,
  ): Promise<ChatCompletion> {
    const params: Record<string, unknown> = { model, messages }
    if (tools) {
      params.tools = tools
      params.tool_choice = 'auto'
    }
    if (mode === 'json') params.response_format = { type: 'json_object' }
    if (this.kind === 'openrouter') params.usage = { include: true }
    const effortKey = `${this.baseURL}::${model}`
    const withEffort = quick && this.kind !== 'openai_compatible' && !effortRejected.has(effortKey)
    if (withEffort && this.kind === 'openrouter') params.reasoning = { effort: 'low' }
    else if (withEffort) params.reasoning_effort = 'low'
    const send = () =>
      this.client.chat.completions.create(params as unknown as ChatCompletionCreateParamsNonStreaming, {
        signal: ctx.signal,
        timeout: ctx.remainingMs,
      })
    try {
      return await send()
    } catch (error) {
      if (!withEffort || !looksLikeEffortUnsupported(error)) throw error
      effortRejected.add(effortKey)
      delete params.reasoning
      delete params.reasoning_effort
      return await send()
    }
  }
}

interface Usage {
  inputTokens: number
  outputTokens: number
  costUsd?: number
}

class ToolsUnsupported extends Error {
  constructor(readonly usage: Usage) {
    super('tools unsupported')
  }
}

function apiStatus(error: unknown): number | undefined {
  return error instanceof OpenAI.APIError ? error.status : undefined
}

function apiMessage(error: unknown): string {
  if (!(error instanceof OpenAI.APIError)) return error instanceof Error ? error.message : String(error)
  const body = error.error as { message?: unknown; error?: { message?: unknown } } | undefined
  const inner = typeof body?.message === 'string' ? body.message : body?.error?.message
  return typeof inner === 'string' && inner ? inner : error.message
}

/** "This model/endpoint can't do tools" errors from OpenAI, OpenRouter, Ollama, vLLM, LiteLLM. */
export function looksLikeToolsUnsupported(error: unknown): boolean {
  const status = apiStatus(error)
  if (status === undefined || ![400, 404, 405, 422, 501].includes(status)) return false
  return /\btools?\b|tool[_ ]?(use|call|choice)|function[_ ]?call/i.test(apiMessage(error))
}

export function looksLikeResponseFormatUnsupported(error: unknown): boolean {
  const status = apiStatus(error)
  if (status === undefined || ![400, 404, 422, 501].includes(status)) return false
  return /response_format|json_object|json mode/i.test(apiMessage(error))
}

/** "This model takes no reasoning effort" (OpenAI: `Unsupported parameter: 'reasoning_effort' …`). */
export function looksLikeEffortUnsupported(error: unknown): boolean {
  const status = apiStatus(error)
  if (status === undefined || ![400, 404, 422].includes(status)) return false
  return /reasoning/i.test(apiMessage(error))
}

function parseArgs(raw: string | undefined): { ok: true; value: unknown } | { ok: false; error: string } {
  if (!raw?.trim()) return { ok: true, value: {} }
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
}

/** Reasoning models served through compatible endpoints often inline <think>…</think>. */
function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
}

export function classifyOpenAiError(error: unknown): InferenceError {
  if (error instanceof InferenceError) return error
  if (error instanceof OpenAI.APIUserAbortError)
    return new InferenceError('aborted', 'request aborted', { cause: error })
  if (error instanceof OpenAI.APIConnectionTimeoutError) {
    return new InferenceError('timeout', 'the endpoint did not respond in time', { cause: error })
  }
  if (error instanceof OpenAI.APIConnectionError) {
    // Our SSRF guard throws inside fetch; the SDK wraps it as a connection error.
    let cause: unknown = error.cause
    while (cause) {
      if (cause instanceof InferenceError) return cause
      cause = (cause as { cause?: unknown }).cause
    }
    return new InferenceError('unavailable', 'could not connect to the endpoint', { cause: error })
  }
  if (error instanceof OpenAI.APIError) {
    const message = apiMessage(error)
    const code = (error as { code?: unknown }).code
    if (code === 'model_not_found')
      return new InferenceError('model_not_found', message, { status: error.status, cause: error })
    if (code === 'insufficient_quota')
      return new InferenceError('rate_limited', message, { status: error.status, cause: error })
    return classifyHttpStatus(error.status, message, error.headers as Headers | undefined, error)
  }
  return new InferenceError('unavailable', error instanceof Error ? error.message : 'unknown error', { cause: error })
}
