import { z } from 'zod'

// Turning the caller's zod schema into something each vendor accepts, and turning whatever the
// model sent back into a validated value. Shared by every engine.

export type JsonSchema = Record<string, unknown>

export interface OutputSchema {
  /** JSON Schema of the final answer; always an object at the root (tool inputs must be). */
  json: JsonSchema
  /** True when the caller's schema is not an object and we wrapped it as `{ value: … }`. */
  wrapped: boolean
}

/** JSON Schema for the model to fill in. Non-object roots are wrapped in `{ value }`. */
export function outputSchema(schema: z.ZodType): OutputSchema {
  const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as JsonSchema
  delete json.$schema
  if (json.type === 'object') return { json, wrapped: false }
  const { $defs, ...inner } = json
  const wrapper: JsonSchema = {
    type: 'object',
    properties: { value: inner },
    required: ['value'],
    additionalProperties: false,
  }
  if ($defs) wrapper.$defs = $defs
  return { json: wrapper, wrapped: true }
}

/**
 * "Strict mode" variant (OpenAI structured outputs / `codex exec --output-schema`): every object
 * lists all its properties as required and forbids extras; properties that were optional become
 * nullable instead. `validateOutput` strips those nulls again before validating.
 */
export function strictJsonSchema(input: JsonSchema): JsonSchema {
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit)
    if (!node || typeof node !== 'object') return node
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'default' || key === '$schema') continue
      out[key] = visit(value)
    }
    if (out.type === 'object' && out.properties && typeof out.properties === 'object') {
      const props = out.properties as Record<string, unknown>
      const required = new Set(Array.isArray(out.required) ? (out.required as string[]) : [])
      for (const [name, prop] of Object.entries(props)) {
        if (!required.has(name)) props[name] = { anyOf: [prop, { type: 'null' }] }
      }
      out.required = Object.keys(props)
      out.additionalProperties = false
    }
    return out
  }
  return visit(input) as JsonSchema
}

export type Validated<T> = { ok: true; value: T } | { ok: false; error: string }

/** Validate a candidate answer. Accepts `{ value }`-wrapped input and strict-mode nulls. */
export function validateOutput<T>(schema: z.ZodType<T>, raw: unknown, wrapped: boolean): Validated<T> {
  let candidate = raw
  if (wrapped && candidate && typeof candidate === 'object' && !Array.isArray(candidate) && 'value' in candidate) {
    candidate = (candidate as { value: unknown }).value
  }
  const first = schema.safeParse(candidate)
  if (first.success) return { ok: true, value: first.data }
  const second = schema.safeParse(stripNulls(candidate))
  if (second.success) return { ok: true, value: second.data }
  return { ok: false, error: formatIssues(first.error) }
}

function stripNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNulls)
  if (!value || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== null) out[k] = stripNulls(v)
  }
  return out
}

export function formatIssues(error: z.ZodError): string {
  const lines = error.issues.slice(0, 12).map((i) => `- ${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`)
  if (error.issues.length > 12) lines.push(`- …and ${error.issues.length - 12} more`)
  return lines.join('\n')
}

/**
 * Pull a JSON value out of free text: bare JSON, a ```json fence, or the outermost {…} / […] span.
 * Returns undefined when nothing parses.
 */
export function extractJson(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const tryParse = (s: string): unknown => {
    try {
      return JSON.parse(s)
    } catch {
      return undefined
    }
  }
  const direct = tryParse(trimmed)
  if (direct !== undefined) return direct
  const fence = /```(?:json|JSON)?\s*\n([\s\S]*?)```/.exec(trimmed)
  if (fence?.[1]) {
    const fenced = tryParse(fence[1].trim())
    if (fenced !== undefined) return fenced
  }
  for (const [open, close] of [
    ['{', '}'],
    ['[', ']'],
  ] as const) {
    const start = trimmed.indexOf(open)
    const end = trimmed.lastIndexOf(close)
    if (start >= 0 && end > start) {
      const sliced = tryParse(trimmed.slice(start, end + 1))
      if (sliced !== undefined) return sliced
    }
  }
  return undefined
}

/** The instruction appended when the model's answer did not validate (one repair attempt). */
export function repairInstruction(error: string, how: string): string {
  return [
    'Your final answer did not match the required schema:',
    error,
    `Fix these problems and ${how}. Do not explain; just send the corrected answer.`,
  ].join('\n')
}
