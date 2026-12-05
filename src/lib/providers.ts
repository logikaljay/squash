// Client-safe inference provider metadata (architecture §8).

export type ProviderKind =
  | 'anthropic' // Anthropic API key
  | 'openai' // OpenAI API key
  | 'openrouter' // OpenRouter API key
  | 'openai_compatible' // any OpenAI-compatible base URL (+ optional key)
  | 'claude_code' // Claude subscription via the `claude` CLI + `claude setup-token` (reads the checkout via squash's MCP tools)
  | 'codex' // ChatGPT subscription via the `codex` CLI + auth.json (reads the checkout via squash's MCP tools)
  | 'mock' // deterministic fake, dev/test only

export const PROVIDER_KINDS: readonly ProviderKind[] = [
  'anthropic',
  'openai',
  'openrouter',
  'openai_compatible',
  'claude_code',
  'codex',
  'mock',
]

export interface CredentialField {
  /** Key inside the (encrypted) credentials object. */
  key: string
  label: string
  type: 'secret' | 'text' | 'textarea'
  required: boolean
  placeholder?: string
  help?: string
}

export interface ProviderKindInfo {
  kind: ProviderKind
  label: string
  description: string
  /** How the provider is billed/authenticated, for grouping in the UI. */
  auth: 'api_key' | 'subscription' | 'none'
  credentialFields: CredentialField[]
  /** `providers.baseUrl`: whether the form shows it, and whether it is required. */
  baseUrl: 'hidden' | 'optional' | 'required'
  defaultBaseUrl?: string
  baseUrlPlaceholder?: string
  /** Shown under the base URL field. */
  baseUrlHelp?: string
  /**
   * Model ids to offer when the provider cannot list models live (API providers list them live,
   * so these stay empty rather than going stale). The UI always allows a free-text model id too.
   */
  suggestedModels: string[]
  /** A caveat worth showing next to the form (e.g. what the provider cannot do). */
  note?: string
  /** Only offered when the instance runs in development. */
  devOnly?: boolean
}

export const PROVIDERS: Record<ProviderKind, ProviderKindInfo> = {
  anthropic: {
    kind: 'anthropic',
    label: 'Anthropic',
    description: 'Claude models through the Anthropic API with your API key, billed per token.',
    auth: 'api_key',
    credentialFields: [
      {
        key: 'apiKey',
        label: 'API key',
        type: 'secret',
        required: true,
        placeholder: 'sk-ant-…',
        help: 'Create one in the Claude Console: platform.claude.com → Settings → API keys.',
      },
    ],
    baseUrl: 'hidden',
    suggestedModels: [],
  },
  openai: {
    kind: 'openai',
    label: 'OpenAI',
    description: 'GPT models through the OpenAI API with your API key, billed per token.',
    auth: 'api_key',
    credentialFields: [
      {
        key: 'apiKey',
        label: 'API key',
        type: 'secret',
        required: true,
        placeholder: 'sk-…',
        help: 'Create one at platform.openai.com/api-keys.',
      },
    ],
    baseUrl: 'hidden',
    suggestedModels: [],
  },
  openrouter: {
    kind: 'openrouter',
    label: 'OpenRouter',
    description: 'Hundreds of models from many vendors through one OpenRouter key. Cost is reported per review.',
    auth: 'api_key',
    credentialFields: [
      {
        key: 'apiKey',
        label: 'API key',
        type: 'secret',
        required: true,
        placeholder: 'sk-or-…',
        help: 'Create one at openrouter.ai/keys. Pick a model that supports tool calling for the best reviews.',
      },
    ],
    baseUrl: 'hidden',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    suggestedModels: [],
  },
  openai_compatible: {
    kind: 'openai_compatible',
    label: 'OpenAI-compatible',
    description:
      'Any endpoint that speaks the OpenAI Chat Completions API: Ollama, vLLM, LM Studio, LiteLLM, gateways.',
    auth: 'api_key',
    credentialFields: [
      {
        key: 'apiKey',
        label: 'API key',
        type: 'secret',
        required: false,
        help: 'Leave empty if the endpoint needs none.',
      },
    ],
    baseUrl: 'required',
    baseUrlPlaceholder: 'http://localhost:11434/v1',
    baseUrlHelp:
      'The URL that ends in /v1 (Ollama: http://<host>:11434/v1, vLLM: http://<host>:8000/v1). Addresses on a ' +
      'private network or localhost need SQUASH_ALLOW_PRIVATE_PROVIDER_URLS=1 on the squash server.',
    suggestedModels: [],
    note: 'Models without tool calling still work, but then review only the diff and cannot browse the repository.',
  },
  claude_code: {
    kind: 'claude_code',
    label: 'Claude subscription',
    description: 'Use your Claude Pro/Max/Team/Enterprise subscription through the official `claude` CLI.',
    auth: 'subscription',
    credentialFields: [
      {
        key: 'oauthToken',
        label: 'OAuth token',
        type: 'secret',
        required: true,
        placeholder: 'sk-ant-oat01-…',
        help: 'On any machine with Claude Code, run `claude setup-token`, approve in the browser, and paste the token it prints (valid for one year).',
      },
    ],
    baseUrl: 'hidden',
    suggestedModels: ['opus', 'sonnet', 'haiku', 'fable'],
    note:
      'Needs the `claude` CLI installed on the squash server. Claude reads the repository through squash’s own ' +
      'read-only file tools, with its built-in file and shell tools switched off. Meant for running squash for ' +
      'yourself; check Anthropic’s terms before serving others.',
  },
  codex: {
    kind: 'codex',
    label: 'ChatGPT subscription',
    description: 'Use your ChatGPT Plus/Pro/Business subscription through the official `codex` CLI.',
    auth: 'subscription',
    credentialFields: [
      {
        key: 'authJson',
        label: 'auth.json',
        type: 'textarea',
        required: true,
        placeholder: '{ "tokens": { … } }',
        help: 'Run `codex login` and choose “Sign in with ChatGPT”, then paste the whole contents of ~/.codex/auth.json. squash keeps the refreshed login, so don’t reuse this file elsewhere.',
      },
    ],
    baseUrl: 'hidden',
    suggestedModels: ['gpt-5.5'],
    note:
      'Needs the `codex` CLI installed on the squash server. Codex browses the repository through squash’s own ' +
      'read-only file tools, with its shell and built-in file tools switched off. Meant for running squash for ' +
      'yourself; check OpenAI’s terms before serving others.',
  },
  mock: {
    kind: 'mock',
    label: 'Mock',
    description: 'Deterministic fake reviewer for development and tests. Costs nothing, finds nothing real.',
    auth: 'none',
    credentialFields: [],
    baseUrl: 'hidden',
    suggestedModels: ['mock-1'],
    devOnly: true,
  },
}

export function providerLabel(kind: ProviderKind): string {
  return PROVIDERS[kind]?.label ?? kind
}
