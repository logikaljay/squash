// A scripted OpenAI-compatible model for `bun run e2e`, used through squash's real
// `openai_compatible` engine (Chat Completions + function tools). It behaves like a small, honest
// reviewer of the scenario's repository: it first reads the changed file with squash's `read_file`
// tool (so the tool loop really runs), then submits findings for the planted defects it can see in
// the numbered diff, and reports earlier findings fixed when their line is gone. For rule learning
// it proposes one rule citing the first piece of evidence.

export interface ModelCall {
  kind: 'review' | 'first_look' | 'combine' | 'learn' | 'other'
  messages: Array<{ role: string; content?: string | null; tool_calls?: unknown[]; tool_call_id?: string }>
  tools: string[]
}

/** The defects planted in the scenario, and how the fake model recognises them in a diff line. */
export const PLANTED = [
  {
    key: 'assign',
    marker: 'assigns instead of comparing',
    pattern: /if \(user\.role = 'admin'\)/,
    severity: 'high',
    category: 'logic-error',
    title: "`user.role = 'admin'` assigns instead of comparing, so every user is treated as an admin",
    body: "The condition assigns `'admin'` to `user.role` and is always truthy: every caller of `canDelete` is allowed to delete, and the user object is mutated. Use `===`.",
  },
  {
    key: 'eval',
    marker: 'runs the discount expression',
    pattern: /eval\(/,
    severity: 'critical',
    category: 'security',
    title: '`eval` runs the discount expression from the request',
    body: '`expr` comes straight from the request body, so `eval(expr)` executes attacker-controlled JavaScript on the server. Parse the number instead.',
  },
] as const

interface DiffLine {
  path: string
  side: 'LEFT' | 'RIGHT'
  line: number
  text: string
}

function parseDiff(prompt: string): DiffLine[] {
  const out: DiffLine[] = []
  let file = ''
  for (const raw of prompt.split('\n')) {
    const h = /^### (\S+) \[/.exec(raw)
    if (h) {
      file = h[1] as string
      continue
    }
    const m = /^([RL])\s*(\d+) ([+\- ]) (.*)$/.exec(raw)
    if (m && file && m[3] !== ' ') {
      out.push({ path: file, side: m[1] === 'R' ? 'RIGHT' : 'LEFT', line: Number(m[2]), text: m[4] as string })
    }
  }
  return out
}

function openFindings(prompt: string): Array<{ id: string; title: string }> {
  const out: Array<{ id: string; title: string }> = []
  const lines = prompt.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const m = /^- id: (\S+) · /.exec(lines[i] as string)
    if (m) out.push({ id: m[1] as string, title: (lines[i + 1] ?? '').trim() })
  }
  return out
}

function review(prompt: string) {
  const diff = parseDiff(prompt)
  const findings = []
  for (const d of diff) {
    if (d.side !== 'RIGHT') continue
    const bug = PLANTED.find((b) => b.pattern.test(d.text))
    if (!bug) continue
    findings.push({
      path: d.path,
      line: d.line,
      side: 'RIGHT',
      severity: bug.severity,
      category: bug.category,
      title: bug.title,
      body: bug.body,
      confidence: 0.92,
    })
  }
  const resolved = []
  for (const f of openFindings(prompt)) {
    const bug = PLANTED.find((b) => f.title.includes(b.marker))
    if (bug && diff.some((d) => d.side === 'LEFT' && bug.pattern.test(d.text))) {
      resolved.push({ findingId: f.id, reason: 'The faulty line was replaced in this push.' })
    }
  }
  return {
    summary: 'Adds an admin-only delete check and a request-driven discount calculation to the shop service.',
    risk: { score: findings.length ? 7 : 3, rationale: 'Touches authorisation and evaluates request input.' },
    findings,
    resolved,
  }
}

function learn(prompt: string) {
  const first = /^### (s\d+) \(/m.exec(prompt)?.[1]
  if (!first) return { rules: [] }
  return {
    rules: [
      {
        name: 'Compare roles with ===',
        content: 'Role and permission checks must compare with `===`; never assign inside a condition.',
        pathGlobs: ['src/**'],
        rationale: 'A fixed squash finding showed an assignment used as a role check.',
        signalIds: [first],
      },
    ],
  }
}

export class FakeModel {
  readonly calls: ModelCall[] = []
  private server: ReturnType<typeof Bun.serve> | null = null
  private gate: Promise<void> | null = null

  /**
   * Hold every review call (recorded, then left waiting) until the returned function is called, so
   * the scenario can act while a review is in flight.
   */
  pauseReviews(): () => void {
    let release: () => void = () => undefined
    this.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    return () => {
      this.gate = null
      release()
    }
  }

  get url(): string {
    if (!this.server) throw new Error('fake model not started')
    return `http://127.0.0.1:${this.server.port}/v1`
  }

  start(): void {
    this.server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => this.handle(req) })
  }

  stop(): void {
    this.server?.stop(true)
    this.server = null
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url)
    if (req.method === 'GET' && url.pathname === '/v1/models')
      return Response.json({
        object: 'list',
        data: [{ id: 'fake-reviewer', object: 'model', created: 0, owned_by: 'e2e' }],
      })
    if (req.method !== 'POST' || url.pathname !== '/v1/chat/completions')
      return Response.json({ error: { message: 'not found' } }, { status: 404 })

    const body = (await req.json()) as {
      messages: ModelCall['messages']
      tools?: Array<{ function: { name: string } }>
    }
    const system = body.messages.find((m) => m.role === 'system')?.content ?? ''
    const user = body.messages.find((m) => m.role === 'user')?.content ?? ''
    const tools = (body.tools ?? []).map((t) => t.function.name)
    const kind: ModelCall['kind'] = /pull request just closed/i.test(system)
      ? 'learn'
      : /automated code reviewer/i.test(system)
        ? 'review'
        : /first look at a pull request/i.test(system)
          ? 'first_look'
          : /reviewed in parts/i.test(system)
            ? 'combine'
            : 'other'
    this.calls.push({ kind, messages: body.messages, tools })
    if (kind === 'review' && this.gate) await this.gate

    if (kind === 'review') {
      const usedTools = body.messages.some((m) => m.role === 'tool')
      const firstFile = /^### (\S+) \[/m.exec(user)?.[1]
      if (!usedTools && tools.includes('read_file') && firstFile)
        return completion({ toolCalls: [{ id: 'call_read', name: 'read_file', arguments: { path: firstFile } }] })
      return completion({ toolCalls: [{ id: 'call_submit', name: 'submit_result', arguments: review(user) }] })
    }
    if (kind === 'first_look') {
      // The summary and risk posted before the review: judged from the diff in the prompt alone.
      const risky = /eval\(|role = 'admin'/.test(user)
      const files = [...user.matchAll(/^- \S+ \[\w+\] \(\+\d+ −\d+\)$/gm)].length
      return completion({
        toolCalls: [
          {
            id: 'call_submit',
            name: 'submit_result',
            arguments: {
              summary: `A first look: this pull request changes ${files} ${files === 1 ? 'file' : 'files'} of the shop service.`,
              risk: risky
                ? { score: 8, rationale: 'The diff touches a role check or evaluates input.' }
                : { score: 2, rationale: 'Nothing sensitive in the diff.' },
            },
          },
        ],
      })
    }
    if (kind === 'combine') {
      // A large review's parts are combined: one summary and risk for the whole PR.
      const parts = [...user.matchAll(/^### Part \d+: /gm)].length
      return completion({
        toolCalls: [
          {
            id: 'call_submit',
            name: 'submit_result',
            arguments: {
              summary: `Adds a product catalogue and order handling across ${parts} areas; the order code evaluates request input.`,
              risk: { score: 8, rationale: 'Evaluates request input on the server.' },
            },
          },
        ],
      })
    }
    if (kind === 'learn')
      return completion({ toolCalls: [{ id: 'call_submit', name: 'submit_result', arguments: learn(user) }] })
    return completion({ content: 'OK' })
  }
}

function completion(message: {
  content?: string
  toolCalls?: Array<{ id: string; name: string; arguments: unknown }>
}) {
  const toolCalls = message.toolCalls?.map((c) => ({
    id: c.id,
    type: 'function',
    function: { name: c.name, arguments: JSON.stringify(c.arguments) },
  }))
  return Response.json({
    id: `chatcmpl-${Math.random().toString(36).slice(2)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: 'fake-reviewer',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: message.content ?? null,
          ...(toolCalls ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: toolCalls ? 'tool_calls' : 'stop',
      },
    ],
    usage: { prompt_tokens: 1200, completion_tokens: 150, total_tokens: 1350 },
  })
}
