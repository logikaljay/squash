import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { InferenceError, truncate } from '../errors'
import type { AgentRequest, AgentResult, AgentUsage, InferenceEngine, ModelInfo, TestResult } from '../index'
import { extractJson, type JsonSchema, outputSchema, validateOutput } from '../output'
import { RunContext } from '../run-context'
import { runLimits, systemFor } from '../tools'
import {
  baseChildEnv,
  type CliRunInfo,
  classifyCliText,
  makeTempHome,
  notInstalled,
  redact,
  stopOr,
  timeoutWithProgress,
} from './common'
import {
  buildClaudeMcpConfig,
  buildMcpLaunch,
  CLAUDE_MCP_TOOL_NAMES,
  cliToolInstructions,
  MCP_SERVER_KEY,
  type ResolvedMcpRuntime,
  resolveMcpRuntime,
} from './mcp'
import { findExecutable, type ProcessResult, runProcess } from './process'

// `claude_code`: a Claude subscription through the official `claude` CLI in headless mode
// (architecture §8). Flags verified against code.claude.com/docs (headless, cli-reference, mcp,
// permissions, env-vars, authentication) and `claude --help` for v2.1.330:
//
//   claude -p                                     non-interactive; prompt on stdin
//     --output-format stream-json --verbose       JSONL: system/init (tools, mcp_servers status),
//                                                 assistant messages (tool_use), final `result`
//                                                 (usage, is_error, api_error_status, structured_output,
//                                                 permission_denials)
//     --json-schema <schema>                      validated structured output → `structured_output`
//     --model <id|alias>
//     --system-prompt-file <file>                 our system prompt replaces Claude Code's
//     --max-turns <n>                             same step cap as the API engines
//     --effort low                                only for a call wanted in seconds (`effort: 'low'`):
//                                                 the CLI sends `output_config.effort: low`; otherwise
//                                                 the model's default effort applies
//     --restricted                                no Bash/code tools, no WebFetch; ignores user/project/
//                                                 local settings (so repo hooks, `env` blocks and
//                                                 apiKeyHelper in .claude/settings*.json never load)
//     --tools ""                                  NO built-in tools at all (doesn't affect MCP tools)
//     --strict-mcp-config                         ignore .mcp.json / ~/.claude.json / plugin MCP servers
//     --mcp-config <json>                         only squash's workspace server (cli/mcp.ts), when there
//                                                 is a checkout; its tools are mcp__squash__{read_file,…}
//     --allowedTools mcp__squash__read_file,…     pre-approve exactly those three (dontAsk denies the rest)
//     --disable-slash-commands                    no skills or custom commands (repo .claude/skills)
//     --no-session-persistence                    nothing written for --resume
//     --permission-mode dontAsk                   anything not pre-approved is denied
//     --permission-prompts none
//     --settings <json>                           disableAllHooks + deny every built-in tool by name
//
// The checkout is read ONLY through squash's own MCP server (workspace.ts confinement), never
// through Claude Code's file tools. Auth: CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`).
// Not `--bare`: bare mode never reads OAuth credentials.

/** Built-in tools denied by name (defence in depth: `--tools ""` already removes them). */
export const CLAUDE_DENIED_BUILTINS = [
  'Bash',
  'PowerShell',
  'Read',
  'Grep',
  'Glob',
  'Edit',
  'Write',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
  'Agent',
  'ToolSearch',
  'Skill',
] as const

export const CLAUDE_SETTINGS = {
  disableAllHooks: true,
  permissions: {
    blockReadsOutsideWorkingDirectories: true,
    deny: [...CLAUDE_DENIED_BUILTINS] as string[],
  },
}

export interface ClaudeArgsInput {
  model: string
  systemPromptFile: string
  jsonSchema: JsonSchema
  /** `--mcp-config` JSON for squash's workspace server; null when there is no checkout. */
  mcpConfig: string | null
  maxTurns: number
  /** `AgentRequest.effort`: 'low' asks for the model's lightest reasoning. */
  effort?: 'low'
}

/** argv for one headless run (prompt goes on stdin). Pure. */
export function buildClaudeArgs(input: ClaudeArgsInput): string[] {
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--json-schema',
    JSON.stringify(input.jsonSchema),
    '--model',
    input.model,
    '--system-prompt-file',
    input.systemPromptFile,
    '--max-turns',
    String(input.maxTurns),
    ...(input.effort === 'low' ? ['--effort', 'low'] : []),
    '--restricted',
    '--tools',
    '',
    '--strict-mcp-config',
    ...(input.mcpConfig ? ['--mcp-config', input.mcpConfig, '--allowedTools', CLAUDE_MCP_TOOL_NAMES.join(',')] : []),
    '--disable-slash-commands',
    '--no-session-persistence',
    '--permission-mode',
    'dontAsk',
    '--permission-prompts',
    'none',
    '--settings',
    JSON.stringify(CLAUDE_SETTINGS),
  ]
}

/** The child's whole environment. Pure. */
export function buildClaudeEnv(input: {
  home: string
  oauthToken: string
  parentEnv: Record<string, string | undefined>
}): Record<string, string> {
  return {
    ...baseChildEnv(input.home, input.parentEnv),
    CLAUDE_CODE_OAUTH_TOKEN: input.oauthToken,
    CLAUDE_CONFIG_DIR: path.join(input.home, '.claude'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    // The checkout is attacker-controlled: don't promote its CLAUDE.md to "memory".
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1',
    // MCP: our three tools load upfront (no tool-search step) and the first turn waits for the
    // server. Stdio servers get only a baseline env and credentials are scrubbed (the launcher
    // also wraps the server in `env -i`).
    ENABLE_TOOL_SEARCH: 'false',
    MCP_CONNECTION_NONBLOCKING: '0',
    MCP_TIMEOUT: '30000',
    MCP_TOOL_TIMEOUT: '60000',
    CLAUDE_CODE_MCP_ALLOWLIST_ENV: '1',
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
  }
}

export type ClaudeParsed =
  | { ok: true; structured: unknown; text: string; usage: AgentUsage; turns: number; info: CliRunInfo }
  | { ok: false; error: InferenceError; info: CliRunInfo }

interface ClaudeResultMessage {
  type?: string
  subtype?: string
  is_error?: boolean
  result?: unknown
  errors?: unknown
  structured_output?: unknown
  stop_reason?: unknown
  terminal_reason?: unknown
  api_error_status?: unknown
  api_error_type?: unknown
  num_turns?: unknown
  permission_denials?: unknown
  usage?: {
    input_tokens?: number
    output_tokens?: number
    cache_creation_input_tokens?: number
    cache_read_input_tokens?: number
  }
}

interface ClaudeStream {
  result: ClaudeResultMessage | null
  info: CliRunInfo
}

/**
 * Read `--output-format stream-json` JSONL (or a single `--output-format json` object / array):
 * the final `result` message, plus what the init message and assistant turns say about tools.
 */
function readStream(stdout: string): ClaudeStream {
  const info: CliRunInfo = { toolCalls: [], mcpServerStatus: null, availableTools: null, permissionDenials: [] }
  const trimmed = stdout.trim()
  if (!trimmed) return { result: null, info }
  let messages: unknown[]
  try {
    const parsed = JSON.parse(trimmed) as unknown
    messages = Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    messages = []
    for (const line of trimmed.split('\n')) {
      const l = line.trim()
      if (!l.startsWith('{')) continue
      try {
        messages.push(JSON.parse(l))
      } catch {
        // not JSON
      }
    }
  }
  let result: ClaudeResultMessage | null = null
  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue
    const m = raw as Record<string, unknown>
    if (m.type === 'result') {
      result = m as ClaudeResultMessage
    } else if (m.type === 'system' && m.subtype === 'init') {
      if (Array.isArray(m.tools)) info.availableTools = m.tools.filter((t): t is string => typeof t === 'string')
      if (Array.isArray(m.mcp_servers)) {
        const ours = (m.mcp_servers as Array<{ name?: unknown; status?: unknown }>).find(
          (s) => s?.name === MCP_SERVER_KEY,
        )
        info.mcpServerStatus = ours ? String(ours.status ?? 'unknown') : 'absent'
      }
    } else if (m.type === 'assistant' && m.parent_tool_use_id == null) {
      const content = (m.message as { content?: unknown } | undefined)?.content
      if (!Array.isArray(content)) continue
      for (const block of content as Array<Record<string, unknown>>) {
        if (block?.type === 'tool_use' && typeof block.name === 'string') {
          info.toolCalls.push({ name: block.name, input: block.input })
        }
      }
    }
  }
  if (result && Array.isArray(result.permission_denials)) {
    info.permissionDenials = (result.permission_denials as Array<{ tool_name?: unknown }>)
      .map((d) => (typeof d?.tool_name === 'string' ? d.tool_name : 'unknown'))
      .filter(Boolean)
  }
  return { result, info }
}

/**
 * How far a run had got, from the stream so far: for the message of a timeout. Message types and
 * counts only (never message content, which carries repository contents). Pure.
 */
export function describeClaudeProgress(stdout: string): string {
  let started = false
  let assistant = 0
  let retries = 0
  for (const line of stdout.split('\n')) {
    const l = line.trim()
    if (!l.startsWith('{')) continue
    let m: Record<string, unknown>
    try {
      m = JSON.parse(l) as Record<string, unknown>
    } catch {
      continue
    }
    if (m.type === 'system' && m.subtype === 'init') started = true
    if (m.type === 'system' && m.subtype === 'api_retry') retries++
    if (m.type === 'assistant') assistant++
  }
  const state = !started
    ? 'claude had not started'
    : assistant
      ? `claude was still working: ${assistant} model ${assistant === 1 ? 'message' : 'messages'}, no result yet`
      : 'claude was waiting for the model: nothing had come back'
  return retries ? `${state}; ${retries} API ${retries === 1 ? 'retry' : 'retries'}` : state
}

/** Parse `claude -p --output-format stream-json --verbose` (or `json`) stdout. Pure. */
export function parseClaudeOutput(stdout: string, stderr = ''): ClaudeParsed {
  const { result, info } = readStream(stdout)
  const parsed = parseResult(result, stdout, stderr)
  return { ...parsed, info } as ClaudeParsed
}

type ResultOnly =
  | { ok: true; structured: unknown; text: string; usage: AgentUsage; turns: number }
  | { ok: false; error: InferenceError }

function parseResult(result: ClaudeResultMessage | null, stdout: string, stderr: string): ResultOnly {
  if (!result) {
    // Never echo JSON stream lines: they carry repository contents (tool results).
    const plain = stdout
      .split('\n')
      .filter((l) => l.trim() && !l.trim().startsWith('{'))
      .join('\n')
      .slice(-2000)
    return { ok: false, error: classifyCliText(stderr || plain || 'claude produced no result') }
  }
  const text = typeof result.result === 'string' ? result.result : ''
  const usage: AgentUsage = {
    inputTokens:
      (result.usage?.input_tokens ?? 0) +
      (result.usage?.cache_creation_input_tokens ?? 0) +
      (result.usage?.cache_read_input_tokens ?? 0),
    outputTokens: result.usage?.output_tokens ?? 0,
  }
  const turns = typeof result.num_turns === 'number' ? result.num_turns : 1
  const subtype = typeof result.subtype === 'string' ? result.subtype : ''
  if (result.stop_reason === 'refusal' || result.terminal_reason === 'refusal') {
    return { ok: false, error: new InferenceError('refused', truncate(text || 'the model declined the request', 500)) }
  }
  if (result.is_error || subtype.startsWith('error')) {
    const status = typeof result.api_error_status === 'number' ? result.api_error_status : null
    const type = typeof result.api_error_type === 'string' ? result.api_error_type : ''
    const detail =
      [text, Array.isArray(result.errors) ? result.errors.join('; ') : ''].filter(Boolean).join(' ') || subtype
    if (subtype === 'error_max_structured_output_retries') {
      return {
        ok: false,
        error: new InferenceError('invalid_output', 'Claude Code could not produce output matching the schema'),
      }
    }
    if (subtype === 'error_max_turns' || subtype === 'error_max_budget_usd') {
      return { ok: false, error: new InferenceError('invalid_output', `Claude Code stopped early (${subtype})`) }
    }
    if (type === 'overloaded_error' || (status !== null && status >= 500)) {
      return {
        ok: false,
        error: new InferenceError('unavailable', truncate(detail, 500), { status: status ?? undefined }),
      }
    }
    if (type === 'not_found_error')
      return { ok: false, error: new InferenceError('model_not_found', truncate(detail, 500)) }
    if (type === 'authentication_error') return { ok: false, error: new InferenceError('auth', truncate(detail, 500)) }
    if (type === 'rate_limit_error')
      return { ok: false, error: new InferenceError('rate_limited', truncate(detail, 500)) }
    return { ok: false, error: classifyCliText(detail, status) }
  }
  if (result.structured_output === undefined) {
    const fallback = extractJson(text)
    if (fallback === undefined) {
      return {
        ok: false,
        error: new InferenceError('invalid_output', `no structured output (${truncate(text || 'empty result', 200)})`),
      }
    }
    return { ok: true, structured: fallback, text, usage, turns }
  }
  return { ok: true, structured: result.structured_output, text, usage, turns }
}

export const CLAUDE_CODE_MODELS: ModelInfo[] = [
  { id: 'opus', name: 'Opus (latest)' },
  { id: 'sonnet', name: 'Sonnet (latest)' },
  { id: 'haiku', name: 'Haiku (latest)' },
  { id: 'fable', name: 'Fable (latest)' },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
]

export interface ClaudeCodeEngineOptions {
  oauthToken: string
  /** Binary name or absolute path (SQUASH_CLAUDE_BIN). */
  binary?: string
  parentEnv?: Record<string, string | undefined>
  /** Tests/scripts: override how squash's workspace MCP server is launched. */
  mcpRuntime?: Partial<ResolvedMcpRuntime>
  /** Observe each run's tool calls and MCP status (scripts/try-engine.ts). */
  onRunInfo?: (info: CliRunInfo) => void
}

export class ClaudeCodeEngine implements InferenceEngine {
  readonly kind = 'claude_code' as const
  private readonly binary: string
  private readonly parentEnv: Record<string, string | undefined>

  constructor(private readonly options: ClaudeCodeEngineOptions) {
    this.binary = options.binary || 'claude'
    this.parentEnv = options.parentEnv ?? process.env
  }

  private resolveBinary(): string {
    const found = findExecutable(this.binary, this.parentEnv.PATH ?? '')
    if (!found) throw notInstalled(this.binary, 'claude_code')
    return found
  }

  async listModels(): Promise<ModelInfo[]> {
    return CLAUDE_CODE_MODELS
  }

  async test(model?: string): Promise<TestResult> {
    const ctx = new RunContext(undefined, 90_000)
    try {
      // Cheapest real check of the token: a one-word prompt with no tools. It uses a little of the
      // subscription's quota; there is no free endpoint that validates a setup-token.
      const result = await this.execute({
        model: model || 'haiku',
        system: 'Reply with the single word OK.',
        prompt: 'ping',
        jsonSchema: null,
        workspaceDir: undefined,
        maxSteps: 2,
        ctx,
      })
      if (!result.ok) return { ok: false, error: describe(result.error) }
      return { ok: true }
    } catch (error) {
      return { ok: false, error: describe(ctx.stopReason ?? error) }
    } finally {
      ctx.dispose()
    }
  }

  async run<T>(req: AgentRequest<T>): Promise<AgentResult<T>> {
    const ctx = new RunContext(req.signal, req.timeoutMs)
    try {
      const output = outputSchema(req.schema)
      const result = await this.execute({
        model: req.model,
        system: systemFor(req.system, { workspaceTools: Boolean(req.workspaceDir) }),
        prompt: req.prompt,
        jsonSchema: output.json,
        workspaceDir: req.workspaceDir,
        maxSteps: req.maxSteps,
        effort: req.effort,
        ctx,
      })
      if (!result.ok) throw result.error
      const checked = validateOutput(req.schema, result.structured, output.wrapped)
      if (!checked.ok) throw new InferenceError('invalid_output', checked.error)
      return { output: checked.value, usage: result.usage, steps: result.turns, durationMs: ctx.elapsedMs }
    } catch (error) {
      throw stopOr(ctx.stopReason, error)
    } finally {
      ctx.dispose()
    }
  }

  private async execute(args: {
    model: string
    system: string
    prompt: string
    jsonSchema: JsonSchema | null
    workspaceDir: string | undefined
    maxSteps: number | undefined
    effort?: 'low'
    ctx: RunContext
  }): Promise<ClaudeParsed> {
    const binary = this.resolveBinary()
    const workspaceDir = args.workspaceDir ? path.resolve(args.workspaceDir) : undefined
    const runtime = workspaceDir ? resolveMcpRuntime(this.options.mcpRuntime) : null
    const limits = runLimits(args.maxSteps)
    const home = await makeTempHome('claude')
    try {
      const systemFile = path.join(home.dir, 'system-prompt.md')
      await writeFile(systemFile, workspaceDir ? `${args.system}\n${cliToolInstructions()}` : args.system, {
        mode: 0o600,
      })
      let mcpConfig: string | null = null
      if (runtime && workspaceDir) {
        const serverHome = path.join(home.dir, 'mcp')
        await mkdir(serverHome, { recursive: true, mode: 0o700 })
        mcpConfig = buildClaudeMcpConfig(
          buildMcpLaunch({
            ...runtime,
            workspaceDir,
            serverHome,
            maxToolCalls: limits.maxToolCalls,
            parentEnv: this.parentEnv,
          }),
        )
      }
      const argv = buildClaudeArgs({
        model: args.model,
        systemPromptFile: systemFile,
        jsonSchema: args.jsonSchema ?? {
          type: 'object',
          properties: { reply: { type: 'string' } },
          required: ['reply'],
        },
        mcpConfig,
        maxTurns: limits.maxSteps,
        effort: args.effort,
      })
      // Without a checkout the CLI still needs a cwd: an empty dir inside the temp home.
      const cwd = workspaceDir ?? path.join(home.dir, 'tmp')
      const proc: ProcessResult = await runProcess({
        command: binary,
        args: argv,
        env: buildClaudeEnv({ home: home.dir, oauthToken: this.options.oauthToken, parentEnv: this.parentEnv }),
        cwd,
        stdin: args.prompt,
        signal: args.ctx.signal,
      })
      const stopped = args.ctx.stopReason
      if (stopped) throw timeoutWithProgress(stopped, describeClaudeProgress(proc.stdout))
      const parsed = parseClaudeOutput(proc.stdout, redact(proc.stderr, [this.options.oauthToken]))
      this.options.onRunInfo?.(parsed.info)
      if (!parsed.ok) {
        const e = parsed.error
        return {
          ok: false,
          error: new InferenceError(e.kind, redact(e.message, [this.options.oauthToken]), { status: e.status }),
          info: parsed.info,
        }
      }
      const problem = checkClaudeTools(parsed.info, Boolean(workspaceDir))
      if (problem) return { ok: false, error: problem, info: parsed.info }
      return parsed
    } finally {
      await home.cleanup()
    }
  }
}

/**
 * Fail closed when the CLI did not give the model exactly squash's tools: a built-in file/shell
 * tool showing up means our confinement was bypassed; our server missing means the review was
 * blind. The output is discarded either way. Pure.
 */
export function checkClaudeTools(info: CliRunInfo, hasWorkspace: boolean): InferenceError | null {
  if (info.availableTools) {
    const builtins = info.availableTools.filter((t) => (CLAUDE_DENIED_BUILTINS as readonly string[]).includes(t))
    const foreignMcp = info.availableTools.filter((t) => t.startsWith('mcp__') && !CLAUDE_MCP_TOOL_NAMES.includes(t))
    if (builtins.length || foreignMcp.length) {
      return new InferenceError(
        'not_configured',
        `Claude Code exposed tools squash did not allow (${[...builtins, ...foreignMcp].join(', ')}); the result was discarded.`,
      )
    }
    if (hasWorkspace && !CLAUDE_MCP_TOOL_NAMES.every((t) => info.availableTools?.includes(t))) {
      return new InferenceError(
        'unavailable',
        `squash's workspace tools were not available to Claude Code (server status: ${info.mcpServerStatus ?? 'unknown'}).`,
      )
    }
  }
  if (hasWorkspace && info.mcpServerStatus && info.mcpServerStatus !== 'connected') {
    return new InferenceError(
      'unavailable',
      `squash's workspace tool server did not connect in Claude Code (status: ${info.mcpServerStatus}).`,
    )
  }
  return null
}

function describe(error: unknown): string {
  if (error instanceof InferenceError && error.kind === 'not_configured') return error.message
  if (error instanceof InferenceError && error.kind === 'auth') {
    return `The Claude token was rejected (${truncate(error.message, 160)}). Run \`claude setup-token\` again and paste the new token.`
  }
  if (error instanceof InferenceError) return `${error.kind.replace('_', ' ')}: ${truncate(error.message, 300)}`
  return error instanceof Error ? error.message : 'Unknown error.'
}
