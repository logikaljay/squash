import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { codexAuthFile } from '../credentials'
import { InferenceError, truncate } from '../errors'
import type { AgentRequest, AgentResult, AgentUsage, InferenceEngine, ModelInfo, TestResult } from '../index'
import { extractJson, outputSchema, strictJsonSchema, validateOutput } from '../output'
import { RunContext } from '../run-context'
import { runLimits, systemFor } from '../tools'
import {
  baseChildEnv,
  type CliRunInfo,
  type CliToolCall,
  classifyCliText,
  makeTempHome,
  notInstalled,
  redact,
  stopOr,
  timeoutWithProgress,
} from './common'
import {
  buildCodexMcpConfig,
  buildMcpLaunch,
  cliToolInstructions,
  MCP_SERVER_KEY,
  type ResolvedMcpRuntime,
  resolveMcpRuntime,
} from './mcp'
import { findExecutable, KeyedLock, runProcess } from './process'

// `codex`: a ChatGPT subscription through the official Codex CLI (architecture §8). Flags verified
// against the Codex docs (learn.chatgpt.com non-interactive mode + config reference), the
// exec_events.rs JSONL schema in openai/codex, and `codex exec --help` for codex-cli 0.171.0:
//
//   codex exec --json                         JSONL events on stdout (thread.*, turn.*, item.*, error)
//     --ephemeral                             no session rollout files
//     --skip-git-repo-check                   the worktree checkout may not look like a repo to codex
//     --ignore-user-config --ignore-rules     no config.toml / execpolicy rules from CODEX_HOME
//     --sandbox read-only                     (exec's default too) no writes, no network for commands
//     -C <workspace>                          working root
//     -m <model>
//     --output-schema <file>                  final message must match this (strict) JSON Schema
//     -o <file>                               last agent message written here
//     -c approval_policy="never"              never wait for a human
//     -c web_search="disabled"                removes the web search tool
//     -c cli_auth_credentials_store="file"    tokens live in $CODEX_HOME/auth.json (never the OS keyring),
//                                             so the refreshed file can be captured after the run
//     -c history.persistence="none"  -c check_for_update_on_startup=false  -c analytics.enabled=false
//     -c project_doc_max_bytes=0              ignore the checkout's AGENTS.md (attacker-controlled)
//     -c model_reasoning_effort="low"         only for a call wanted in seconds (`effort: 'low'`);
//                                             otherwise the model's own default applies. Every model
//                                             in the CLI's catalogue (`codex debug models`) has `low`
//     -c shell_environment_policy.inherit="none"
//     --disable shell_tool …                  no command execution at all (see below), no apps,
//                                             plugins, multi-agent, memories, browser/computer use,
//                                             image generation, hooks
//     -c mcp_servers.squash.*                 squash's own workspace MCP server (cli/mcp.ts), when
//                                             there is a checkout: command/args/cwd, env={},
//                                             required=true, enabled_tools, and every tool
//                                             pre-approved (approval_mode="approve"; under
//                                             approval_policy=never an unapproved MCP call is refused)
//     -                                       prompt on stdin
//
// Why no shell: Codex's built-in way to read files is its shell tool, and its read-only sandbox
// still lets commands READ the whole filesystem (squash's database, /proc/<pid>/environ on Linux).
// A prompt-injected agent could then put those bytes into a public review comment. So the shell
// stays off and Codex reads the checkout ONLY through squash's MCP server, which applies the same
// workspace.ts confinement as the API engines. Untrusted projects never load project-scoped
// `.codex/` config, hooks or rules, and we never pass --trust.

export const CODEX_DISABLED_FEATURES = [
  'shell_tool',
  'apps',
  'plugins',
  'remote_plugin',
  'multi_agent',
  'memories',
  'image_generation',
  'computer_use',
  'browser_use',
  'in_app_browser',
  'hooks',
  'view_image',
  'goals',
  'skill_search',
  'tool_suggest',
] as const

export interface CodexArgsInput {
  model: string
  cwd: string
  schemaFile: string
  lastMessageFile: string
  /** `-c` overrides registering squash's workspace MCP server; empty when there is no checkout. */
  mcpConfig?: string[]
  /** `AgentRequest.effort`: 'low' asks for the model's lightest reasoning. */
  effort?: 'low'
}

/** argv for one `codex exec` run (prompt goes on stdin). Pure. */
export function buildCodexArgs(input: CodexArgsInput): string[] {
  const config = [
    'approval_policy="never"',
    'web_search="disabled"',
    'cli_auth_credentials_store="file"',
    'history.persistence="none"',
    'check_for_update_on_startup=false',
    'analytics.enabled=false',
    'project_doc_max_bytes=0',
    'shell_environment_policy.inherit="none"',
    'tool_output_token_limit=25000',
    ...(input.effort === 'low' ? ['model_reasoning_effort="low"'] : []),
  ]
  return [
    'exec',
    '--json',
    '--ephemeral',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--ignore-rules',
    '--sandbox',
    'read-only',
    '-C',
    input.cwd,
    '-m',
    input.model,
    '--output-schema',
    input.schemaFile,
    '-o',
    input.lastMessageFile,
    ...[...config, ...(input.mcpConfig ?? [])].flatMap((c) => ['-c', c]),
    ...CODEX_DISABLED_FEATURES.flatMap((f) => ['--disable', f]),
    '-',
  ]
}

/** The child's whole environment. Pure. */
export function buildCodexEnv(input: {
  home: string
  parentEnv: Record<string, string | undefined>
}): Record<string, string> {
  return { ...baseChildEnv(input.home, input.parentEnv), CODEX_HOME: path.join(input.home, '.codex') }
}

export interface CodexParsed {
  completed: boolean
  lastAgentMessage: string | null
  usage: AgentUsage
  turns: number
  /** Fatal error text when the turn did not complete. */
  error: string | null
  commandsAttempted: number
  /** `file_change` items (apply_patch). The read-only sandbox refuses them; we fail closed too. */
  fileChanges: number
  toolCalls: CliToolCall[]
}

/** Parse `codex exec --json` stdout (JSONL ThreadEvents). Pure. */
export function parseCodexEvents(stdout: string): CodexParsed {
  const out: CodexParsed = {
    completed: false,
    lastAgentMessage: null,
    usage: { inputTokens: 0, outputTokens: 0 },
    turns: 0,
    error: null,
    commandsAttempted: 0,
    fileChanges: 0,
    toolCalls: [],
  }
  let lastError: string | null = null
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let event: Record<string, unknown>
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      continue
    }
    switch (event.type) {
      case 'turn.completed': {
        const usage = (event.usage ?? {}) as Record<string, unknown>
        out.completed = true
        out.turns++
        out.usage.inputTokens += num(usage.input_tokens)
        out.usage.outputTokens += num(usage.output_tokens)
        break
      }
      case 'turn.failed': {
        const error = (event.error ?? {}) as { message?: unknown }
        out.error = typeof error.message === 'string' ? error.message : 'turn failed'
        break
      }
      case 'error':
        // Transient "Reconnecting... n/5" errors are reported too; only the last one matters.
        if (typeof event.message === 'string') lastError = event.message
        break
      case 'item.completed': {
        const item = (event.item ?? {}) as Record<string, unknown>
        if (item.type === 'agent_message' && typeof item.text === 'string') out.lastAgentMessage = item.text
        if (item.type === 'command_execution') out.commandsAttempted++
        if (item.type === 'file_change') out.fileChanges++
        if (item.type === 'mcp_tool_call') {
          const error = (item.error ?? null) as { message?: unknown } | null
          out.toolCalls.push({
            name: `${String(item.server ?? '?')}.${String(item.tool ?? '?')}`,
            input: item.arguments,
            status: typeof item.status === 'string' ? item.status : undefined,
            error: typeof error?.message === 'string' ? error.message : undefined,
          })
        }
        if (item.type === 'error' && typeof item.message === 'string') lastError = item.message
        break
      }
    }
  }
  if (!out.completed && !out.error) out.error = lastError ?? 'codex exited without completing a turn'
  return out
}

/**
 * How far a run had got, from the events printed so far: for the message of a timeout. Event types
 * and the CLI's own error text only (never agent messages or tool results). Once the turn has
 * started, only what the CLI said during it counts: what it prints while starting up (a feature
 * it could not load, say) has nothing to do with a model that does not answer. Pure.
 */
export function describeCodexProgress(stdout: string): string {
  let turnStarted = false
  let answered = false
  let lastError: string | null = null
  let errors = 0
  const items = new Map<string, number>()
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let event: Record<string, unknown>
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      continue
    }
    if (event.type === 'turn.started') {
      turnStarted = true
      errors = 0
      lastError = null
    }
    if (event.type === 'error' && typeof event.message === 'string') {
      errors++
      lastError = event.message
    }
    if (event.type === 'item.completed' || event.type === 'item.started') {
      const item = (event.item ?? {}) as Record<string, unknown>
      const type = typeof item.type === 'string' ? item.type : 'item'
      if (type === 'error') {
        if (event.type === 'item.completed' && typeof item.message === 'string') {
          errors++
          lastError = item.message
        }
        continue
      }
      if (type === 'agent_message') answered = true
      if (event.type === 'item.completed') items.set(type, (items.get(type) ?? 0) + 1)
    }
  }
  const did = [...items].map(([type, n]) => `${n} ${type}`).join(', ')
  const state = !turnStarted
    ? 'codex had not started the turn'
    : answered
      ? `codex had an answer but had not finished (${did})`
      : did
        ? `codex was still working: ${did}, no answer yet`
        : 'codex was waiting for the model: nothing had come back'
  return lastError
    ? `${state}; ${errors} CLI ${errors === 1 ? 'notice' : 'notices'}, last: ${truncate(lastError, 120)}`
    : state
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/** Fallback when `codex debug models` is unavailable. */
export const CODEX_FALLBACK_MODELS: ModelInfo[] = [{ id: 'gpt-5.5', name: 'GPT-5.5' }]

export interface CodexEngineOptions {
  /** Current auth.json text. Called at the start of every run (it may have been refreshed since). */
  loadAuthJson: () => string | Promise<string>
  /** Persist a refreshed auth.json (re-encrypted by the caller). Absent for unsaved test credentials. */
  saveAuthJson?: (authJson: string) => void | Promise<void>
  /** Serialisation key (the provider id). */
  lockKey: string
  binary?: string
  parentEnv?: Record<string, string | undefined>
  /** Tests/scripts: override how squash's workspace MCP server is launched. */
  mcpRuntime?: Partial<ResolvedMcpRuntime>
  /** Observe each run's tool calls (scripts/try-engine.ts). */
  onRunInfo?: (info: CliRunInfo) => void
}

const runLock = new KeyedLock()

export class CodexEngine implements InferenceEngine {
  readonly kind = 'codex' as const
  private readonly binary: string
  private readonly parentEnv: Record<string, string | undefined>

  constructor(private readonly options: CodexEngineOptions) {
    this.binary = options.binary || 'codex'
    this.parentEnv = options.parentEnv ?? process.env
  }

  private resolveBinary(): string {
    const found = findExecutable(this.binary, this.parentEnv.PATH ?? '')
    if (!found) throw notInstalled(this.binary, 'codex')
    return found
  }

  /** The model catalog bundled with the installed CLI (`codex debug models`; no network, no auth). */
  async listModels(): Promise<ModelInfo[]> {
    const binary = this.resolveBinary()
    const home = await makeTempHome('codex')
    try {
      await mkdir(path.join(home.dir, '.codex'), { recursive: true, mode: 0o700 })
      const proc = await runProcess({
        command: binary,
        args: ['debug', 'models'],
        env: buildCodexEnv({ home: home.dir, parentEnv: this.parentEnv }),
        cwd: path.join(home.dir, 'tmp'),
        signal: AbortSignal.timeout(20_000),
      })
      return parseCodexModels(proc.stdout) ?? CODEX_FALLBACK_MODELS
    } catch (error) {
      if (error instanceof InferenceError && error.kind === 'not_configured') throw error
      return CODEX_FALLBACK_MODELS
    } finally {
      await home.cleanup()
    }
  }

  async test(model?: string): Promise<TestResult> {
    try {
      const auth = await this.options.loadAuthJson()
      try {
        codexAuthFile.parse(JSON.parse(auth))
      } catch {
        return {
          ok: false,
          error: 'The stored auth.json is not valid. Run `codex login` and paste ~/.codex/auth.json again.',
        }
      }
      // A tiny real turn is the only way to prove the ChatGPT login still works (it may also
      // refresh the tokens, which are written back like after any run).
      const models = model ? null : await this.listModels().catch(() => CODEX_FALLBACK_MODELS)
      const ctx = new RunContext(undefined, 120_000, { start: false })
      try {
        const result = await this.execute({
          model: model || models?.[0]?.id || 'gpt-5.5',
          prompt: 'Reply with {"reply":"OK"}.',
          schema: {
            type: 'object',
            properties: { reply: { type: 'string' } },
            required: ['reply'],
            additionalProperties: false,
          },
          workspaceDir: undefined,
          maxSteps: 2,
          ctx,
        })
        if (!result.completed) return { ok: false, error: describe(classifyCliText(result.error ?? '')) }
        return { ok: true }
      } finally {
        ctx.dispose()
      }
    } catch (error) {
      return { ok: false, error: describe(error) }
    }
  }

  async run<T>(req: AgentRequest<T>): Promise<AgentResult<T>> {
    // The clock starts when this run's turn comes (`execute`), not while it waits for another.
    const ctx = new RunContext(req.signal, req.timeoutMs, { start: false })
    try {
      const output = outputSchema(req.schema)
      const system = req.workspaceDir
        ? `${systemFor(req.system, { workspaceTools: true })}\n${cliToolInstructions()}`
        : systemFor(req.system, { workspaceTools: false })
      const prompt = `<instructions>\n${system}\n</instructions>\n\n${req.prompt}`
      const result = await this.execute({
        model: req.model,
        prompt,
        schema: strictJsonSchema(output.json),
        workspaceDir: req.workspaceDir,
        maxSteps: req.maxSteps,
        effort: req.effort,
        background: req.background,
        ctx,
      })
      if (!result.completed) throw classifyCliText(result.error ?? '')
      const problem = checkCodexTools(result)
      if (problem) throw problem
      const text = result.lastMessage ?? ''
      const candidate = extractJson(text)
      if (candidate === undefined) {
        throw new InferenceError('invalid_output', `codex returned no JSON (${truncate(text || 'empty message', 200)})`)
      }
      const checked = validateOutput(req.schema, candidate, output.wrapped)
      if (!checked.ok) throw new InferenceError('invalid_output', checked.error)
      return {
        output: checked.value,
        usage: result.usage,
        steps: Math.max(1, result.turns),
        durationMs: ctx.elapsedMs,
        queuedMs: result.queuedMs,
      }
    } catch (error) {
      throw stopOr(ctx.stopReason, error)
    } finally {
      ctx.dispose()
    }
  }

  /**
   * One serialised `codex exec` with auth.json staged in, and captured back out afterwards. Runs
   * for one provider queue for `runLock` (background runs last); `ctx`'s clock starts when this
   * run's turn comes, and its signal takes the run out of the queue.
   */
  private async execute(args: {
    model: string
    prompt: string
    schema: Record<string, unknown>
    workspaceDir: string | undefined
    maxSteps: number | undefined
    effort?: 'low'
    background?: boolean
    ctx: RunContext
  }): Promise<{
    completed: boolean
    error: string | null
    lastMessage: string | null
    usage: AgentUsage
    turns: number
    commandsAttempted: number
    fileChanges: number
    toolCalls: CliToolCall[]
    queuedMs: number
  }> {
    const binary = this.resolveBinary()
    const workspaceDir = args.workspaceDir ? path.resolve(args.workspaceDir) : undefined
    const runtime = workspaceDir ? resolveMcpRuntime(this.options.mcpRuntime) : null
    const queuedAt = Date.now()
    return runLock.run(
      this.options.lockKey,
      async () => {
        const queuedMs = Date.now() - queuedAt
        args.ctx.start()
        args.ctx.throwIfStopped()
        const authJson = await this.options.loadAuthJson()
        const home = await makeTempHome('codex')
        const codexHome = path.join(home.dir, '.codex')
        const authFile = path.join(codexHome, 'auth.json')
        try {
          await mkdir(codexHome, { recursive: true, mode: 0o700 })
          await writeFile(authFile, authJson, { mode: 0o600 })
          const schemaFile = path.join(home.dir, 'schema.json')
          const lastMessageFile = path.join(home.dir, 'last-message.txt')
          await writeFile(schemaFile, JSON.stringify(args.schema), { mode: 0o600 })
          const cwd = workspaceDir ?? path.join(home.dir, 'tmp')
          let mcpConfig: string[] = []
          if (runtime && workspaceDir) {
            const serverHome = path.join(home.dir, 'mcp')
            await mkdir(serverHome, { recursive: true, mode: 0o700 })
            const launch = buildMcpLaunch({
              ...runtime,
              workspaceDir,
              serverHome,
              maxToolCalls: runLimits(args.maxSteps).maxToolCalls,
              parentEnv: this.parentEnv,
            })
            mcpConfig = buildCodexMcpConfig(launch, path.dirname(runtime.script))
          }
          let proc: Awaited<ReturnType<typeof runProcess>>
          try {
            proc = await runProcess({
              command: binary,
              args: buildCodexArgs({
                model: args.model,
                cwd,
                schemaFile,
                lastMessageFile,
                mcpConfig,
                effort: args.effort,
              }),
              env: buildCodexEnv({ home: home.dir, parentEnv: this.parentEnv }),
              cwd,
              stdin: args.prompt,
              signal: args.ctx.signal,
            })
          } finally {
            // Whatever happened, keep the refreshed login (Codex rotates refresh tokens).
            await this.captureRefreshedAuth(authFile, authJson)
          }
          const stopped = args.ctx.stopReason
          if (stopped) {
            throw timeoutWithProgress(stopped, redact(describeCodexProgress(proc.stdout), secretsIn(authJson)))
          }
          const parsed = parseCodexEvents(proc.stdout)
          this.options.onRunInfo?.({
            toolCalls: parsed.toolCalls,
            mcpServerStatus: null,
            availableTools: null,
            permissionDenials: [],
          })
          const lastMessage = await readFile(lastMessageFile, 'utf8').catch(() => null)
          const secrets = secretsIn(authJson)
          return {
            completed: parsed.completed,
            error: parsed.error
              ? redact(parsed.error, secrets)
              : parsed.completed
                ? null
                : redact(proc.stderr.slice(-2000), secrets) || null,
            lastMessage: lastMessage?.trim() ? lastMessage : parsed.lastAgentMessage,
            usage: parsed.usage,
            turns: parsed.turns,
            commandsAttempted: parsed.commandsAttempted,
            fileChanges: parsed.fileChanges,
            toolCalls: parsed.toolCalls,
            queuedMs,
          }
        } finally {
          await home.cleanup()
        }
      },
      { background: args.background, signal: args.ctx.signal },
    )
  }

  private async captureRefreshedAuth(authFile: string, original: string): Promise<void> {
    if (!this.options.saveAuthJson) return
    const current = await readFile(authFile, 'utf8').catch(() => null)
    if (!current || current === original) return
    try {
      codexAuthFile.parse(JSON.parse(current))
    } catch {
      return // never overwrite a good login with a half-written file
    }
    await this.options.saveAuthJson(current)
  }
}

/**
 * Fail closed when Codex used anything but squash's MCP tools: a shell command or another MCP
 * server means our confinement was bypassed, so the output is discarded. Pure.
 */
export function checkCodexTools(run: {
  commandsAttempted: number
  fileChanges: number
  toolCalls: CliToolCall[]
}): InferenceError | null {
  const foreign = run.toolCalls.filter((c) => !c.name.startsWith(`${MCP_SERVER_KEY}.`)).map((c) => c.name)
  if (run.commandsAttempted > 0 || run.fileChanges > 0 || foreign.length) {
    const what = [
      run.commandsAttempted ? `${run.commandsAttempted} shell command(s)` : '',
      run.fileChanges ? `${run.fileChanges} file change(s)` : '',
      ...foreign,
    ]
      .filter(Boolean)
      .join(', ')
    return new InferenceError(
      'not_configured',
      `Codex used tools squash did not allow (${what}); the result was discarded.`,
    )
  }
  return null
}

function secretsIn(authJson: string): string[] {
  try {
    const auth = JSON.parse(authJson) as { OPENAI_API_KEY?: unknown; tokens?: Record<string, unknown> }
    return [auth.OPENAI_API_KEY, ...Object.values(auth.tokens ?? {})].filter((v): v is string => typeof v === 'string')
  } catch {
    return []
  }
}

/** Parse `codex debug models` JSON into ModelInfo (visible models only). Pure; null if unparseable. */
export function parseCodexModels(stdout: string): ModelInfo[] | null {
  try {
    const parsed = JSON.parse(stdout) as { models?: unknown }
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.models) ? parsed.models : null
    if (!list) return null
    const models = (list as Array<Record<string, unknown>>)
      .filter((m) => typeof m.slug === 'string' && m.visibility !== 'hide')
      .map((m) => ({
        id: m.slug as string,
        name: typeof m.display_name === 'string' ? m.display_name : (m.slug as string),
        contextWindow: typeof m.context_window === 'number' ? m.context_window : undefined,
      }))
    return models.length ? models : null
  } catch {
    return null
  }
}

function describe(error: unknown): string {
  if (error instanceof InferenceError && error.kind === 'not_configured') return error.message
  if (error instanceof InferenceError && error.kind === 'auth') {
    return `The ChatGPT login was rejected (${truncate(error.message, 160)}). Run \`codex login\` again and paste the new ~/.codex/auth.json.`
  }
  if (error instanceof InferenceError) return `${error.kind.replace('_', ' ')}: ${truncate(error.message, 300)}`
  return error instanceof Error ? error.message : 'Unknown error.'
}
