import { getEnv } from '../env'
import { InferenceError } from './errors'
import type { AgentRequest, AgentResult, InferenceEngine, ModelInfo, TestResult } from './index'
import { validateOutput } from './output'
import { systemFor } from './tools'

// Deterministic fake engine for development, tests and demos (architecture §8). Never available in
// a production process or build.

/** Mock providers exist only under test, or in a non-production process with SQUASH_DEV_AUTH=1. */
export function mockAllowed(): boolean {
  const env = getEnv()
  if (env.isProduction) return false
  return env.NODE_ENV === 'test' || env.devAuthEnabled
}

/** Rough, deterministic token estimate (~4 chars per token). */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4))
}

export class MockEngine implements InferenceEngine {
  readonly kind = 'mock' as const

  constructor() {
    if (!mockAllowed()) {
      throw new InferenceError('not_configured', 'The mock provider is only available in development and tests.')
    }
  }

  async listModels(): Promise<ModelInfo[]> {
    return [{ id: 'mock-1', name: 'Mock 1', contextWindow: 200_000 }]
  }

  async test(): Promise<TestResult> {
    return { ok: true }
  }

  async run<T>(req: AgentRequest<T>): Promise<AgentResult<T>> {
    const started = Date.now()
    if (req.signal?.aborted) throw new InferenceError('aborted', 'aborted by caller')
    if (!req.mockOutput) {
      throw new InferenceError('not_configured', 'The mock provider needs the caller to supply mockOutput().')
    }
    const raw = await req.mockOutput()
    const checked = validateOutput(req.schema, raw, false)
    if (!checked.ok)
      throw new InferenceError('invalid_output', `mockOutput() does not match the schema:\n${checked.error}`)
    return {
      output: checked.value,
      usage: {
        inputTokens:
          estimateTokens(systemFor(req.system, { workspaceTools: Boolean(req.workspaceDir) })) +
          estimateTokens(req.prompt),
        outputTokens: estimateTokens(JSON.stringify(checked.value)),
        costUsd: 0,
      },
      steps: 1,
      durationMs: Date.now() - started,
    }
  }
}
