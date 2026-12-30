import Anthropic from '@anthropic-ai/sdk'
import type {
  BetaContentBlock,
  BetaMessage,
  MessageCreateParamsNonStreaming as BetaMessageCreateParamsNonStreaming,
  BetaMessageParam,
  BetaToolResultBlockParam,
  BetaToolUnion,
} from '@anthropic-ai/sdk/resources/beta/messages/messages'
import { classifyHttpStatus, humanMessage, InferenceError } from './errors'
import type { AgentRequest, AgentResult, InferenceEngine, ModelInfo, TestResult } from './index'
import { extractJson, outputSchema, repairInstruction, validateOutput } from './output'
import { RunContext } from './run-context'
import { makeToolRunner, SUBMIT_TOOL, submitToolDef, systemFor, toolInstructions, WORKSPACE_TOOLS } from './tools'

// Anthropic engine on the official SDK (architecture §8).
//
// Design notes (Claude API as of late 2026; see the claude-api skill):
// - Manual streaming tool loop (`beta.messages.stream` + `finalMessage()`): long agentic turns must
//   stream, and we need our own step cap, abort handling and workspace sandbox.
// - The final answer is a `submit_result` tool call validated client-side with zod. That works on
//   every model in the family (structured outputs / strict tools are not on all of them) and keeps
//   `tool_choice: auto`: current models reject forced tool_choice and assistant prefill.
// - Adaptive thinking + `output_config.effort` on models that support them (4.6+, Fable, Mythos);
//   legacy models get neither. Unknown ids are treated as current. If a model still rejects a
//   feature with a 400, the feature is dropped for that model and the turn is retried.
//   `AgentRequest.effort: 'low'` (a call wanted in seconds) sends effort `low` and no `thinking`.
// - Server-side refusal fallbacks (`fallbacks: "default"`, beta header): on a policy decline the
//   API retries on the model's default fallback inside the same call; models without fallbacks
//   just run alone. A final `refusal` stop reason becomes InferenceError('refused').
// - The conversation is append-only (thinking blocks are passed back unchanged; the tool list
//   never changes mid-run) so preserved thinking and the prompt cache both hold.

const FALLBACK_BETA = 'server-side-fallback-2026-07-01'

export interface ModelTraits {
  adaptiveThinking: boolean
  effort: boolean
  maxTokens: number
}

/** What a model id supports. Pure; unknown ids are assumed to be current models. */
export function anthropicModelTraits(model: string): ModelTraits {
  const id = model.toLowerCase()
  const current: ModelTraits = { adaptiveThinking: true, effort: true, maxTokens: 64000 }
  if (/claude-(?:3|2|instant)/.test(id)) return { adaptiveThinking: false, effort: false, maxTokens: 8192 }
  const m = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?!\d)/.exec(id)
  if (!m) return current
  const family = m[1] as string
  if (family === 'fable' || family === 'mythos') return current
  const version = Number(m[2]) + (m[3] ? Number(m[3]) / 10 : 0)
  if (version >= 4.6) return current
  return {
    adaptiveThinking: false,
    effort: family === 'opus' && version >= 4.5,
    maxTokens: version >= 4.5 ? 64000 : 32000,
  }
}

type Feature = 'thinking' | 'effort' | 'fallbacks' | 'cache' | 'eager'
/** Features a model rejected at runtime (process-wide, so later runs skip the failed attempt). */
const rejectedFeatures = new Map<string, Set<Feature>>()

export function resetAnthropicFeatureCache(): void {
  rejectedFeatures.clear()
}

function featureFromError(message: string): Feature | null {
  const m = message.toLowerCase()
  if (m.includes('fallback')) return 'fallbacks'
  if (m.includes('eager_input_streaming')) return 'eager'
  if (m.includes('thinking') || m.includes('adaptive')) return 'thinking'
  if (m.includes('effort') || m.includes('output_config')) return 'effort'
  if (m.includes('cache_control')) return 'cache'
  return null
}

export interface AnthropicEngineOptions {
  apiKey: string
  /** Tests point this at a fake server. */
  baseURL?: string
  maxRetries?: number
}

export class AnthropicEngine implements InferenceEngine {
  readonly kind = 'anthropic' as const
  private readonly client: Anthropic

  constructor(options: AnthropicEngineOptions) {
    this.client = new Anthropic({
      apiKey: options.apiKey,
      baseURL: options.baseURL,
      maxRetries: options.maxRetries ?? 2,
    })
  }

  async listModels(): Promise<ModelInfo[]> {
    try {
      const out: ModelInfo[] = []
      for await (const m of this.client.models.list({ limit: 100 })) {
        out.push({ id: m.id, name: m.display_name || m.id, contextWindow: m.max_input_tokens ?? undefined })
      }
      return out
    } catch (error) {
      throw classifyAnthropicError(error)
    }
  }

  async test(model?: string): Promise<TestResult> {
    try {
      // Both endpoints are free and authenticated: they prove the key works (and the model exists).
      if (model) await this.client.models.retrieve(model)
      else await this.client.models.list({ limit: 1 })
      return { ok: true }
    } catch (error) {
      return { ok: false, error: humanMessage(classifyAnthropicError(error)) }
    }
  }

  async run<T>(req: AgentRequest<T>): Promise<AgentResult<T>> {
    const ctx = new RunContext(req.signal, req.timeoutMs)
    try {
      return await this.loop(req, ctx)
    } catch (error) {
      throw ctx.stopReason ?? classifyAnthropicError(error)
    } finally {
      ctx.dispose()
    }
  }

  private async loop<T>(req: AgentRequest<T>, ctx: RunContext): Promise<AgentResult<T>> {
    const output = outputSchema(req.schema)
    const runner = makeToolRunner(req.workspaceDir, req.maxSteps)
    const traits = anthropicModelTraits(req.model)
    const quick = req.effort === 'low'
    const rejected = rejectedFeatures.get(req.model) ?? new Set<Feature>()
    rejectedFeatures.set(req.model, rejected)

    const submit = submitToolDef(output.json)
    const toolDefs = req.workspaceDir ? [...WORKSPACE_TOOLS, submit] : [submit]
    const buildTools = (): BetaToolUnion[] =>
      toolDefs.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters as { type: 'object'; [k: string]: unknown },
        ...(rejected.has('eager') ? {} : { eager_input_streaming: true }),
      }))

    const hasWorkspace = Boolean(req.workspaceDir)
    const system = `${systemFor(req.system, { workspaceTools: hasWorkspace })}\n${toolInstructions(hasWorkspace)}`
    const messages: BetaMessageParam[] = [{ role: 'user', content: req.prompt }]
    const usage = { inputTokens: 0, outputTokens: 0 }
    let steps = 0
    let repairUsed = false

    const buildParams = (): BetaMessageCreateParamsNonStreaming => {
      const params: BetaMessageCreateParamsNonStreaming = {
        model: req.model,
        max_tokens: traits.maxTokens,
        system,
        messages,
        tools: buildTools(),
      }
      if (!rejected.has('cache')) params.cache_control = { type: 'ephemeral' }
      // A quick call (`effort: 'low'`) leaves `thinking` out: models that can go without thinking
      // then do, and the ones where it is always on think as little as low effort allows.
      // (`thinking: disabled` is not sent: current models reject it.)
      if (traits.adaptiveThinking && !rejected.has('thinking') && !quick) params.thinking = { type: 'adaptive' }
      if (traits.effort && !rejected.has('effort')) params.output_config = { effort: quick ? 'low' : 'high' }
      if (!rejected.has('fallbacks')) {
        params.betas = [FALLBACK_BETA]
        params.fallbacks = 'default'
      }
      return params
    }

    const finish = (value: T): AgentResult<T> => ({ output: value, usage, steps, durationMs: ctx.elapsedMs })

    for (;;) {
      ctx.throwIfStopped()
      const allowedSteps = runner.limits.maxSteps + (repairUsed ? 1 : 0)
      if (steps >= allowedSteps) {
        throw new InferenceError('invalid_output', `no final answer after ${steps} model turns (maxSteps)`)
      }

      const message = await this.turn(buildParams, rejected, ctx)
      steps++
      usage.inputTokens +=
        (message.usage.input_tokens ?? 0) +
        (message.usage.cache_creation_input_tokens ?? 0) +
        (message.usage.cache_read_input_tokens ?? 0)
      usage.outputTokens += message.usage.output_tokens ?? 0

      if (message.stop_reason === 'refusal') {
        const category = message.stop_details?.category
        throw new InferenceError(
          'refused',
          `the model declined the request${category ? ` (category: ${category})` : ''}`,
        )
      }
      if (message.stop_reason === 'model_context_window_exceeded') {
        throw new InferenceError('bad_request', 'the conversation exceeded the model context window')
      }
      if (message.stop_reason === 'pause_turn') {
        messages.push({ role: 'assistant', content: message.content })
        continue
      }

      const toolUses = message.content.filter(
        (b): b is Extract<BetaContentBlock, { type: 'tool_use' }> => b.type === 'tool_use',
      )
      if (message.stop_reason === 'max_tokens' && toolUses.length > 0) {
        throw new InferenceError(
          'invalid_output',
          'the response was cut off at max_tokens in the middle of a tool call',
        )
      }

      if (toolUses.length === 0) {
        // The model answered in text instead of calling submit_result: accept valid JSON, else repair once.
        const text = message.content
          .filter((b) => b.type === 'text')
          .map((b) => (b as { text: string }).text)
          .join('\n')
        const candidate = extractJson(text)
        const checked = candidate === undefined ? null : validateOutput(req.schema, candidate, output.wrapped)
        if (checked?.ok) return finish(checked.value)
        if (repairUsed)
          throw new InferenceError('invalid_output', checked ? checked.error : 'the model did not submit an answer')
        repairUsed = true
        messages.push({ role: 'assistant', content: message.content })
        messages.push({
          role: 'user',
          content: checked
            ? repairInstruction(checked.error, `call ${SUBMIT_TOOL} with the corrected answer`)
            : `You did not call ${SUBMIT_TOOL}. Call it now with your complete answer.`,
        })
        continue
      }

      const results: BetaToolResultBlockParam[] = []
      const submitCall = toolUses.find((t) => t.name === SUBMIT_TOOL)
      if (submitCall) {
        const checked = validateOutput(req.schema, submitCall.input, output.wrapped)
        if (checked.ok) return finish(checked.value)
        if (repairUsed) throw new InferenceError('invalid_output', checked.error)
        repairUsed = true
        results.push({
          type: 'tool_result',
          tool_use_id: submitCall.id,
          is_error: true,
          content: repairInstruction(checked.error, `call ${SUBMIT_TOOL} again`),
        })
      }
      const others = toolUses.filter((t) => t !== submitCall)
      const executed = await Promise.all(others.map((t) => runner.run(t.name, t.input)))
      others.forEach((t, i) => {
        const r = executed[i] as { content: string; isError: boolean }
        results.push({
          type: 'tool_result',
          tool_use_id: t.id,
          content: r.content,
          ...(r.isError ? { is_error: true } : {}),
        })
      })

      const content: Array<BetaToolResultBlockParam | { type: 'text'; text: string }> = [...results]
      if (steps === runner.limits.maxSteps - 1 || (runner.exhausted && !submitCall)) {
        content.push({
          type: 'text',
          text: `You are out of tool budget. Your next response must call ${SUBMIT_TOOL} with your final answer.`,
        })
      }
      messages.push({ role: 'assistant', content: message.content })
      messages.push({ role: 'user', content })
    }
  }

  /** One streamed model turn. Drops features the model rejects; re-issues on unparseable tool JSON. */
  private async turn(
    buildParams: () => BetaMessageCreateParamsNonStreaming,
    rejected: Set<Feature>,
    ctx: RunContext,
  ): Promise<BetaMessage> {
    let jsonRetries = 0
    let featureRetries = 0
    for (;;) {
      ctx.throwIfStopped()
      try {
        const stream = this.client.beta.messages.stream(buildParams(), { signal: ctx.signal, timeout: ctx.remainingMs })
        return await stream.finalMessage()
      } catch (error) {
        ctx.throwIfStopped()
        if (error instanceof Anthropic.BadRequestError && featureRetries < 5) {
          const feature = featureFromError(apiErrorMessage(error))
          if (feature && !rejected.has(feature)) {
            rejected.add(feature)
            featureRetries++
            continue
          }
        }
        if (error instanceof Anthropic.APIError) throw error
        // Not an API error: with eager input streaming this is an unparseable tool input (or a
        // dropped stream). Re-issue the same turn a couple of times.
        if (jsonRetries++ >= 2)
          throw new InferenceError('unavailable', 'the response stream failed repeatedly', { cause: error })
      }
    }
  }
}

function apiErrorMessage(error: InstanceType<typeof Anthropic.APIError>): string {
  const body = error.error as { error?: { message?: unknown } } | undefined
  const inner = body?.error?.message
  return typeof inner === 'string' && inner ? inner : error.message
}

/** Map any SDK failure onto InferenceError. */
export function classifyAnthropicError(error: unknown): InferenceError {
  if (error instanceof InferenceError) return error
  if (error instanceof Anthropic.APIUserAbortError)
    return new InferenceError('aborted', 'request aborted', { cause: error })
  if (error instanceof Anthropic.APIConnectionTimeoutError) {
    return new InferenceError('timeout', 'the Anthropic API did not respond in time', { cause: error })
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new InferenceError('unavailable', 'could not connect to the Anthropic API', { cause: error })
  }
  if (error instanceof Anthropic.APIError) {
    const body = error.error as { error?: { type?: unknown } } | undefined
    const type = body?.error?.type
    const message = apiErrorMessage(error)
    if (type === 'overloaded_error')
      return new InferenceError('unavailable', message, { status: error.status, cause: error })
    if (type === 'not_found_error')
      return new InferenceError('model_not_found', message, { status: error.status, cause: error })
    if (type === 'permission_error' && !/model/i.test(message)) {
      return new InferenceError('auth', message, { status: error.status, cause: error })
    }
    return classifyHttpStatus(error.status, message, error.headers as Headers | undefined, error)
  }
  return new InferenceError('unavailable', error instanceof Error ? error.message : 'unknown error', { cause: error })
}
