import { Fragment } from 'react'

/**
 * Plain text where `backtick spans` render as inline code ("Comment `@squash review`…"). Copy in
 * `lib/` uses backticks for commands and ids. Nothing else is interpreted; an unpaired backtick
 * stays as text.
 */
export function InlineCode({ text }: { text: string }) {
  const parts = text.split(/(`[^`\n]+`)/g)
  return (
    <>
      {parts.map((part, i) =>
        part.length > 2 && part.startsWith('`') && part.endsWith('`') ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: static split of one string
          <code key={i} className="rounded bg-muted px-1 py-px font-mono text-[0.85em] text-foreground">
            {part.slice(1, -1)}
          </code>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: static split of one string
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  )
}
