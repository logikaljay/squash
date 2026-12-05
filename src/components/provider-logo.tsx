import { useState } from 'react'
import { cn } from '@/lib/utils'

// Brand marks for model companies and inference providers. The SVGs are vendored under
// public/provider-logos (from @lobehub/icons-static-svg, MIT — see THIRD_PARTY_NOTICES.md) so a
// self-hosted squash never asks a CDN for them. A `-color` icon is the brand-coloured variant; a
// plain one is a monochrome mark. Companies without a mapped icon get a monogram.

interface CompanyMeta {
  label: string
  icon?: string
}

// Keyed by the company slug before "/" in a model id. Aggregators disagree on slugs (OpenRouter says
// `x-ai`, `meta-llama`, `mistralai`; others `xai`, `meta`, `mistral`), so both spellings are listed.
const COMPANY_META: Record<string, CompanyMeta> = {
  anthropic: { label: 'Anthropic', icon: 'anthropic' },
  claude: { label: 'Claude', icon: 'claude-color' },
  openai: { label: 'OpenAI', icon: 'openai' },
  codex: { label: 'Codex', icon: 'codex' },
  openrouter: { label: 'OpenRouter', icon: 'openrouter' },
  vercel: { label: 'Vercel', icon: 'vercel' },
  google: { label: 'Google', icon: 'gemini-color' },
  meta: { label: 'Meta', icon: 'meta-color' },
  'meta-llama': { label: 'Meta', icon: 'meta-color' },
  mistral: { label: 'Mistral', icon: 'mistral-color' },
  mistralai: { label: 'Mistral', icon: 'mistral-color' },
  xai: { label: 'xAI', icon: 'xai' },
  'x-ai': { label: 'xAI', icon: 'xai' },
  deepseek: { label: 'DeepSeek', icon: 'deepseek-color' },
  qwen: { label: 'Qwen', icon: 'qwen-color' },
  alibaba: { label: 'Alibaba', icon: 'qwen-color' },
  zai: { label: 'Z.AI', icon: 'zai' },
  'z-ai': { label: 'Z.AI', icon: 'zai' },
  minimax: { label: 'MiniMax', icon: 'minimax-color' },
  moonshotai: { label: 'Moonshot AI', icon: 'moonshot' },
  nvidia: { label: 'NVIDIA', icon: 'nvidia-color' },
  amazon: { label: 'Amazon', icon: 'bedrock-color' },
  microsoft: { label: 'Microsoft', icon: 'microsoft-color' },
  cohere: { label: 'Cohere', icon: 'cohere-color' },
  perplexity: { label: 'Perplexity', icon: 'perplexity-color' },
  nousresearch: { label: 'Nous Research', icon: 'nousresearch' },
  kwaipilot: { label: 'KwaiPilot', icon: 'kwaipilot-color' },
  'arcee-ai': { label: 'Arcee AI', icon: 'arcee-color' },
  bytedance: { label: 'ByteDance', icon: 'bytedance-color' },
  stepfun: { label: 'StepFun', icon: 'stepfun-color' },
  'stepfun-ai': { label: 'StepFun', icon: 'stepfun-color' },
  morph: { label: 'Morph', icon: 'morph-color' },
  inception: { label: 'Inception', icon: 'inception' },
  ollama: { label: 'Ollama', icon: 'ollama' },
  groq: { label: 'Groq', icon: 'groq' },
  fireworks: { label: 'Fireworks', icon: 'fireworks-color' },
}

function titleCase(slug: string): string {
  return slug
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

/** Human-readable name for a company slug ("meta-llama" → "Meta"); "Other" for none. */
export function companyLabel(slug: string): string {
  return COMPANY_META[slug]?.label ?? (slug ? titleCase(slug) : 'Other')
}

export function ProviderLogo({
  provider,
  label: labelOverride,
  className,
}: {
  /** Company slug, or a logo slug from `KIND_LOGO`. Unknown or empty → monogram. */
  provider: string
  /** Names the monogram when no icon resolves (e.g. the user's label for a custom endpoint). */
  label?: string
  className?: string
}) {
  const label = labelOverride ?? companyLabel(provider)
  const icon = COMPANY_META[provider]?.icon
  const src = icon ? `/provider-logos/${icon}.svg` : null
  // Track the failed src, not a boolean: changing provider (and so src) retries without an effect.
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const showImage = src !== null && failedSrc !== src

  return (
    <span
      aria-hidden
      className={cn(
        // A fixed white chip in both themes: these are other companies' marks, several of them
        // black-on-transparent, and they have to stay legible on a dark surface. The one place a
        // raw colour is right.
        'flex size-6 shrink-0 items-center justify-center overflow-hidden rounded bg-white ring-1 ring-border/60',
        className,
      )}
    >
      {showImage ? (
        <img src={src} alt="" className="size-2/3" loading="lazy" onError={() => setFailedSrc(src)} />
      ) : (
        <span className="text-[0.625rem] font-semibold text-neutral-700">{label.charAt(0).toUpperCase()}</span>
      )}
    </span>
  )
}
