import { CheckIcon, CopyIcon, FileCodeIcon } from 'lucide-react'
import { Fragment, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { useCopy } from '@/hooks/use-copy'
import { cn } from '@/lib/utils'

// Code and diff snippets. No syntax highlighting on purpose: in a review, the diff colours and
// the finding are the signal; rainbow tokens compete with them.

/** Icon button that copies `value`. */
export function CopyButton({
  value,
  label = 'Copy',
  className,
}: {
  value: string
  label?: string
  className?: string
}) {
  const { copied, copy } = useCopy()
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      className={cn('text-muted-foreground', className)}
      onClick={() => copy(value)}
      aria-label={copied ? 'Copied' : label}
      title={copied ? 'Copied' : label}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </Button>
  )
}

/** A single line of copyable mono text: tokens, URLs, commands. */
export function CopyField({ value, className }: { value: string; className?: string }) {
  return (
    <div className={cn('flex min-w-0 items-center gap-1 rounded-md border bg-muted/50 py-1 pr-1 pl-2.5', className)}>
      <code className="min-w-0 flex-1 truncate bg-transparent! p-0! text-xs">{value}</code>
      <CopyButton value={value} />
    </div>
  )
}

function FileHeader({ path, meta, copyValue }: { path?: string; meta?: ReactNode; copyValue?: string }) {
  if (!path && !meta && !copyValue) return null
  return (
    <div className="flex min-h-9 items-center gap-2 border-b bg-muted/40 py-1 pr-1.5 pl-3">
      {path ? (
        <>
          <FileCodeIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate font-mono text-xs" title={path}>
            {path}
          </span>
        </>
      ) : (
        <span className="flex-1" />
      )}
      {meta ? <span className="shrink-0 font-mono text-xs text-muted-foreground">{meta}</span> : null}
      {copyValue ? <CopyButton value={copyValue} label="Copy code" /> : null}
    </div>
  )
}

/**
 * A block of code with line numbers. `highlight` marks lines (e.g. the lines a finding points at).
 * Long lines wrap so phones never scroll sideways.
 */
export function CodeBlock({
  code,
  path,
  startLine = 1,
  highlight,
  lineNumbers = true,
  copy = true,
  className,
}: {
  code: string
  path?: string
  startLine?: number
  highlight?: number[] | { from: number; to: number }
  lineNumbers?: boolean
  copy?: boolean
  className?: string
}) {
  const lines = code.replace(/\n$/, '').split('\n')
  const isHighlighted = (n: number) =>
    Array.isArray(highlight) ? highlight.includes(n) : highlight ? n >= highlight.from && n <= highlight.to : false
  return (
    <figure className={cn('overflow-hidden rounded-lg border bg-card', className)}>
      <FileHeader path={path} copyValue={copy ? code : undefined} />
      <pre className="overflow-x-auto py-2 text-[0.8125rem] leading-5">
        {/* One grid row per line: [number | code] or just [code]. A hidden cell would not take a
            grid slot, so the number column is dropped from the template, not hidden. */}
        <code className={cn('grid', lineNumbers ? 'grid-cols-[auto_minmax(0,1fr)]' : 'grid-cols-[minmax(0,1fr)]')}>
          {lines.map((line, i) => {
            const n = startLine + i
            const hl = isHighlighted(n)
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
              <Fragment key={i}>
                {lineNumbers ? (
                  <span
                    aria-hidden
                    data-slot="line-number"
                    className={cn(
                      'pr-3 pl-3 text-right text-muted-foreground/70 select-none',
                      hl && 'bg-ball/15 text-foreground',
                    )}
                  >
                    {n}
                  </span>
                ) : null}
                <span
                  data-slot="line"
                  className={cn(
                    'pr-4 whitespace-pre-wrap [overflow-wrap:anywhere]',
                    !lineNumbers && 'pl-4',
                    hl && 'bg-ball/15',
                  )}
                >
                  {line || ' '}
                </span>
              </Fragment>
            )
          })}
        </code>
      </pre>
    </figure>
  )
}

export interface DiffLine {
  kind: 'add' | 'del' | 'ctx' | 'hunk'
  oldLine?: number
  newLine?: number
  text: string
}

/** Parse a unified diff (one file's hunks, `@@ -a,b +c,d @@` headers) into lines. */
export function parseUnifiedDiff(diff: string): DiffLine[] {
  const out: DiffLine[] = []
  let oldNo = 0
  let newNo = 0
  for (const raw of diff.replace(/\n$/, '').split('\n')) {
    if (raw.startsWith('diff ') || raw.startsWith('index ') || raw.startsWith('--- ') || raw.startsWith('+++ '))
      continue
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(raw)
    if (hunk) {
      oldNo = Number(hunk[1])
      newNo = Number(hunk[2])
      out.push({ kind: 'hunk', text: raw })
    } else if (raw.startsWith('+')) out.push({ kind: 'add', newLine: newNo++, text: raw.slice(1) })
    else if (raw.startsWith('-')) out.push({ kind: 'del', oldLine: oldNo++, text: raw.slice(1) })
    else if (raw.startsWith('\\')) continue
    else out.push({ kind: 'ctx', oldLine: oldNo++, newLine: newNo++, text: raw.slice(1) })
  }
  return out
}

const SIGN = { add: '+', del: '-', ctx: ' ', hunk: '' } as const

/**
 * A diff with old/new line numbers. `annotations` renders content (e.g. a finding) under a line:
 * keys are `R<newLine>` for the right side or `L<oldLine>` for the left (GitHub's `side`).
 */
export function DiffBlock({
  diff,
  path,
  meta,
  annotations,
  className,
}: {
  diff: string | DiffLine[]
  path?: string
  meta?: ReactNode
  annotations?: Record<string, ReactNode>
  className?: string
}) {
  const lines = typeof diff === 'string' ? parseUnifiedDiff(diff) : diff
  return (
    <figure className={cn('overflow-hidden rounded-lg border bg-card', className)}>
      <FileHeader path={path} meta={meta} />
      <div className="text-[0.8125rem] leading-5">
        <div className="grid grid-cols-[auto_auto_auto_minmax(0,1fr)] font-mono">
          {lines.map((l, i) => {
            const key = l.kind === 'del' ? `L${l.oldLine}` : `R${l.newLine}`
            const note = l.kind !== 'hunk' ? annotations?.[key] : undefined
            if (l.kind === 'hunk') {
              return (
                <div
                  // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
                  key={i}
                  className="col-span-4 bg-muted/60 px-3 py-1 text-xs text-muted-foreground"
                >
                  {l.text}
                </div>
              )
            }
            const tone = l.kind === 'add' ? 'bg-diff-add' : l.kind === 'del' ? 'bg-diff-del' : ''
            const signTone =
              l.kind === 'add' ? 'text-diff-add-foreground' : l.kind === 'del' ? 'text-diff-del-foreground' : ''
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
              <Fragment key={i}>
                <div className="contents">
                  <span aria-hidden className={cn('pl-3 pr-2 text-right text-muted-foreground/70 select-none', tone)}>
                    {l.oldLine ?? ''}
                  </span>
                  <span aria-hidden className={cn('pr-2 text-right text-muted-foreground/70 select-none', tone)}>
                    {l.newLine ?? ''}
                  </span>
                  <span aria-hidden className={cn('w-4 text-center select-none', tone, signTone)}>
                    {SIGN[l.kind]}
                  </span>
                  <span className={cn('pr-4 whitespace-pre-wrap [overflow-wrap:anywhere]', tone)}>
                    <span className="sr-only">
                      {l.kind === 'add' ? 'added: ' : l.kind === 'del' ? 'removed: ' : ''}
                    </span>
                    {l.text || ' '}
                  </span>
                </div>
                {note ? (
                  <div className="col-span-4 border-y bg-background px-3 py-3 font-sans text-sm">{note}</div>
                ) : null}
              </Fragment>
            )
          })}
        </div>
      </div>
    </figure>
  )
}
