#!/usr/bin/env bun
/**
 * Smoke-test one inference engine end to end, with your own credentials, against a local directory.
 * It asks a small structured question that can only be answered by reading a file through the
 * engine's workspace tools (the file's contents are NOT in the prompt), then prints the validated
 * output, whether it matches the file, the tools the model called and the token usage.
 *
 *   bun scripts/try-engine.ts <kind> --model <id> [--dir .] [--file README.md]
 *                             [--bin /path/to/claude|codex] [--base-url http://host:11434/v1]
 *                             [--allow-private] [--max-steps 10] [--timeout 300]
 *
 * Credentials come ONLY from these environment variables (nothing is read from squash's database):
 *
 *   anthropic          SQUASH_TRY_ANTHROPIC_KEY=sk-ant-…
 *   openai             SQUASH_TRY_OPENAI_KEY=sk-…
 *   openrouter         SQUASH_TRY_OPENROUTER_KEY=sk-or-…
 *   openai_compatible  SQUASH_TRY_COMPATIBLE_URL=http://… (or --base-url), SQUASH_TRY_COMPATIBLE_KEY optional;
 *                      add --allow-private for localhost / private-network servers
 *   claude_code        SQUASH_TRY_CLAUDE_TOKEN=sk-ant-oat01-…   (from `claude setup-token`)
 *   codex              SQUASH_TRY_CODEX_AUTH_FILE=/path/to/auth.json (from `codex login`; a refreshed
 *                      login is written back to that file, so your Codex login keeps working), or
 *                      SQUASH_TRY_CODEX_AUTH='<auth.json contents>' (refreshes are then discarded)
 *   mock               none (checks the plumbing only; no model, no tools)
 *
 * Examples:
 *   SQUASH_TRY_CLAUDE_TOKEN=… bun scripts/try-engine.ts claude_code --model sonnet --dir .
 *   SQUASH_TRY_CODEX_AUTH_FILE=~/.codex/auth.json bun scripts/try-engine.ts codex --model gpt-5.5 --dir .
 *
 * One run uses a little real quota/credit. Exit status: 0 when the answer matches the file, 1 when it
 * does not, 2 on usage or engine errors.
 */
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { PROVIDER_KINDS, type ProviderKind } from '@/lib/providers'
import type { AgentResult, InferenceEngine } from '@/server/inference'
import type { CliRunInfo } from '@/server/inference/cli/common'
import { parseCredentials } from '@/server/inference/credentials'
import { humanMessage, isInferenceError } from '@/server/inference/errors'
import { isCredentialPath } from '@/server/inference/workspace'

const USAGE =
  'usage: bun scripts/try-engine.ts <kind> --model <id> [--dir .] [--file <path>] [--bin <cli>] [--base-url <url>] [--allow-private] [--max-steps N] [--timeout S]'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    model: { type: 'string' },
    dir: { type: 'string', default: '.' },
    file: { type: 'string' },
    bin: { type: 'string' },
    'base-url': { type: 'string' },
    'allow-private': { type: 'boolean', default: false },
    'max-steps': { type: 'string', default: '10' },
    timeout: { type: 'string', default: '300' },
    help: { type: 'boolean', short: 'h', default: false },
  },
})

function fail(message: string, code = 2): never {
  console.error(message)
  process.exit(code)
}

if (values.help) {
  console.log(USAGE)
  process.exit(0)
}
const kind = positionals[0] as ProviderKind | undefined
if (!kind || !(PROVIDER_KINDS as readonly string[]).includes(kind)) {
  fail(`${USAGE}\nkinds: ${PROVIDER_KINDS.join(', ')}`)
}
const model = values.model ?? (kind === 'mock' ? 'mock-1' : undefined)
if (!model) fail(`--model is required (e.g. sonnet, gpt-5.5, claude-sonnet-5-5).\n${USAGE}`)

const dir = path.resolve(values.dir ?? '.')
try {
  if (!statSync(dir).isDirectory()) fail(`${dir} is not a directory`)
} catch {
  fail(`${dir} does not exist`)
}
const file = values.file ?? ['README.md', 'package.json', 'go.mod', 'Cargo.toml', 'pyproject.toml'].find(exists)
if (!file) fail('Pick a text file in --dir with --file <relative path>.')
if (path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) fail('--file must be relative to --dir')
if (isCredentialPath(file))
  fail(`${file} looks like a credentials file; the tools will refuse it. Pick another --file.`)
const expected = describeFile(path.join(dir, file))

function exists(rel: string): boolean {
  try {
    return statSync(path.join(dir, rel)).isFile()
  } catch {
    return false
  }
}

/** What read_file reports for this file: its line count and first line. */
function describeFile(full: string): { lineCount: number; firstLine: string } {
  let text: string
  try {
    text = readFileSync(full, 'utf8')
  } catch {
    fail(`cannot read ${full}`)
  }
  if (text.includes('\0')) fail(`${file} looks binary; pick a text file with --file`)
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  if (lines.length === 0) fail(`${file} is empty; pick another --file`)
  return { lineCount: lines.length, firstLine: (lines[0] as string).replace(/\r$/, '') }
}

function env(name: string): string | undefined {
  const v = process.env[name]?.trim()
  return v ? v : undefined
}

function need(name: string): string {
  const v = env(name)
  if (!v) fail(`Set ${name} for kind "${kind}" (see the header of scripts/try-engine.ts).`)
  return v
}

function credentials(): unknown {
  switch (kind) {
    case 'anthropic':
      return { apiKey: need('SQUASH_TRY_ANTHROPIC_KEY') }
    case 'openai':
      return { apiKey: need('SQUASH_TRY_OPENAI_KEY') }
    case 'openrouter':
      return { apiKey: need('SQUASH_TRY_OPENROUTER_KEY') }
    case 'openai_compatible':
      return { apiKey: env('SQUASH_TRY_COMPATIBLE_KEY') }
    case 'claude_code':
      return { oauthToken: need('SQUASH_TRY_CLAUDE_TOKEN') }
    case 'codex': {
      const authFile = env('SQUASH_TRY_CODEX_AUTH_FILE')
      if (authFile) return { authJson: readFileSync(authFile.replace(/^~(?=\/)/, process.env.HOME ?? '~'), 'utf8') }
      return { authJson: need('SQUASH_TRY_CODEX_AUTH') }
    }
    default:
      return {}
  }
}

// --- Observing tool calls -------------------------------------------------------------------
// CLI engines report them via onRunInfo. For the API engines we watch the requests they send
// (the last request carries the whole conversation, including every tool call the model made).
const toolCalls: Array<{ name: string; input: unknown; note?: string }> = []
let cliInfo: CliRunInfo | null = null
let lastApiBody: Record<string, unknown> | null = null

if (['anthropic', 'openai', 'openrouter', 'openai_compatible'].includes(kind)) {
  const realFetch = globalThis.fetch
  globalThis.fetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (typeof init?.body === 'string') {
        try {
          const body = JSON.parse(init.body) as Record<string, unknown>
          if (Array.isArray(body.messages)) lastApiBody = body
        } catch {
          // not JSON
        }
      }
      return realFetch(input, init)
    },
    { preconnect: realFetch.preconnect },
  ) as typeof fetch
}

function apiToolCalls(body: Record<string, unknown> | null): Array<{ name: string; input: unknown }> {
  if (!body) return []
  const out: Array<{ name: string; input: unknown }> = []
  for (const m of body.messages as Array<Record<string, unknown>>) {
    if (Array.isArray(m.content)) {
      for (const b of m.content as Array<Record<string, unknown>>) {
        if (b.type === 'tool_use') out.push({ name: String(b.name), input: b.input })
      }
    }
    if (Array.isArray(m.tool_calls)) {
      for (const c of m.tool_calls as Array<{ function?: { name?: string; arguments?: string } }>) {
        let input: unknown = c.function?.arguments
        try {
          input = JSON.parse(String(input))
        } catch {
          // keep raw
        }
        out.push({ name: String(c.function?.name), input })
      }
    }
  }
  return out
}

// --- Engine ---------------------------------------------------------------------------------

async function buildEngine(): Promise<InferenceEngine> {
  const parsed = parseCredentials(kind as ProviderKind, credentials())
  if (!parsed.ok) fail(`Invalid credentials: ${parsed.error}`)
  const c = parsed.value as Record<string, string | undefined>
  // CLI children get only PATH and locale from here (the engines build their env from scratch).
  const parentEnv = { PATH: process.env.PATH, LANG: process.env.LANG, LC_ALL: process.env.LC_ALL }
  const onRunInfo = (info: CliRunInfo) => {
    cliInfo = info
  }
  switch (kind) {
    case 'anthropic': {
      const { AnthropicEngine } = await import('@/server/inference/anthropic')
      return new AnthropicEngine({ apiKey: c.apiKey as string })
    }
    case 'openai':
    case 'openrouter':
    case 'openai_compatible': {
      const { OpenAiEngine } = await import('@/server/inference/openai')
      const baseURL =
        kind === 'openai_compatible' ? (values['base-url'] ?? env('SQUASH_TRY_COMPATIBLE_URL')) : undefined
      if (kind === 'openai_compatible' && !baseURL) fail('Set SQUASH_TRY_COMPATIBLE_URL or pass --base-url.')
      return new OpenAiEngine({ kind, apiKey: c.apiKey, baseURL, allowPrivateUrls: values['allow-private'] })
    }
    case 'claude_code': {
      const { ClaudeCodeEngine } = await import('@/server/inference/cli/claude-code')
      return new ClaudeCodeEngine({ oauthToken: c.oauthToken as string, binary: values.bin, parentEnv, onRunInfo })
    }
    case 'codex': {
      const { CodexEngine } = await import('@/server/inference/cli/codex')
      const authFile = env('SQUASH_TRY_CODEX_AUTH_FILE')?.replace(/^~(?=\/)/, process.env.HOME ?? '~')
      let current = c.authJson as string
      return new CodexEngine({
        binary: values.bin,
        lockKey: 'try-engine',
        parentEnv,
        onRunInfo,
        loadAuthJson: () => current,
        // Codex rotates refresh tokens: keep the file in step so the user's own login keeps working.
        saveAuthJson: authFile
          ? (json) => {
              current = json
              writeFileSync(authFile, json, { mode: 0o600 })
              console.error(`(Codex refreshed the login; updated ${authFile})`)
            }
          : (json) => {
              current = json
            },
      })
    }
    case 'mock': {
      // The mock engine only exists in test/dev processes; give it a throwaway, test-only config.
      process.env.NODE_ENV = 'test'
      process.env.SQUASH_SECRET = crypto.randomUUID().repeat(2)
      process.env.SQUASH_DATA_DIR = path.join(require('node:os').tmpdir(), `squash-try-${process.pid}`)
      const { MockEngine } = await import('@/server/inference/mock')
      return new MockEngine()
    }
  }
  fail(`unsupported kind ${kind}`)
}

const answer = z.object({
  path: z.string().describe('The file path you read, relative to the repository root.'),
  lineCount: z.number().int().describe('How many lines the file has, as reported by the read tool.'),
  firstLine: z.string().describe('The exact text of line 1 of the file, without the line number.'),
})

const system =
  'You are testing a tool integration. Answer only from what the tools return; never guess. ' +
  'If you cannot read the file, say so in firstLine and use lineCount 0.'
const prompt =
  `Read the file \`${file}\` in the repository with your read-only file tools (read_file, or list_dir/grep to find it). ` +
  'Report its path, how many lines it has, and the exact text of its first line.'

const engine = await buildEngine()
console.log(`engine   ${kind} · model ${model}`)
console.log(`dir      ${dir}`)
console.log(
  `question read ${file} (expected: ${expected.lineCount} lines, first line ${JSON.stringify(expected.firstLine)})`,
)
console.log('running…')

let result: AgentResult<z.infer<typeof answer>>
try {
  result = await engine.run({
    model,
    system,
    prompt,
    schema: answer,
    workspaceDir: dir,
    maxSteps: Number(values['max-steps']) || 10,
    timeoutMs: (Number(values.timeout) || 300) * 1000,
    mockOutput: () => ({ path: file, ...expected }),
  })
} catch (error) {
  printTools()
  if (isInferenceError(error)) fail(`\nFAILED (${error.kind}): ${humanMessage(error)}\n${error.message}`)
  throw error
}

function printTools(): void {
  const info = cliInfo as CliRunInfo | null
  toolCalls.push(...(info ? info.toolCalls : apiToolCalls(lastApiBody)))
  if (info?.mcpServerStatus) console.log(`\nsquash MCP server: ${info.mcpServerStatus}`)
  if (info?.availableTools) console.log(`tools offered: ${info.availableTools.join(', ')}`)
  if (info?.permissionDenials.length) console.log(`permission denials: ${info.permissionDenials.join(', ')}`)
  console.log(`\ntools called (${toolCalls.length}):`)
  for (const c of toolCalls) {
    const status = 'status' in c && c.status ? ` [${c.status}]` : ''
    console.log(`  ${c.name} ${JSON.stringify(c.input)}${status}`)
  }
  if (kind === 'mock') console.log('  (mock: no model and no tools; this checks the plumbing only)')
}

printTools()
console.log('\nvalidated output:')
console.log(JSON.stringify(result.output, null, 2))
console.log(
  `\nusage    input ${result.usage.inputTokens} tokens · output ${result.usage.outputTokens} tokens` +
    `${result.usage.costUsd !== undefined ? ` · $${result.usage.costUsd}` : ''} · ${result.steps} steps · ${(result.durationMs / 1000).toFixed(1)} s`,
)
const matches =
  result.output.lineCount === expected.lineCount && result.output.firstLine.trim() === expected.firstLine.trim()
const usedTools = kind === 'mock' || toolCalls.some((c) => /read_file|grep|list_dir/.test(c.name))
if (matches && usedTools) {
  console.log(
    kind === 'mock'
      ? '\nOK (plumbing only).'
      : '\nOK: the answer matches the file and came through the workspace tools.',
  )
  process.exit(0)
}
console.log(
  `\nMISMATCH: ${matches ? 'the answer matches, but no workspace tool call was seen' : 'the answer does not match the file'}.`,
)
process.exit(1)
