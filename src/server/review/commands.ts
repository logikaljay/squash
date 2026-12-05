// PR comment commands (architecture §1/§5): `@squash review`, `@squash remember <fact>`.
// Pure parsing + authorization so both are exhaustively testable.

export type Command = { kind: 'review' } | { kind: 'remember'; text: string }

/** Associations whose commands are honoured (and whose PRs auto-review on public repos). */
export const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])

export function isTrustedAssociation(association: string | null | undefined): boolean {
  return !!association && TRUSTED_ASSOCIATIONS.has(association.toUpperCase())
}

/** Bots never issue commands — including squash itself (its own comments contain the phrases). */
export function isBotUser(user: { type?: string | null; login?: string | null } | null | undefined): boolean {
  if (!user) return true
  return user.type === 'Bot' || /\[bot\]$/i.test(user.login ?? '')
}

/** Hard ceiling on what a command carries (GitHub caps comments at 65,536 characters). */
export const MAX_COMMAND_TEXT_LENGTH = 65_536

/**
 * Remove everything that is not the author's own words: fenced code blocks (``` and ~~~), indented
 * code, inline code spans, blockquotes (quoted replies), and HTML comments.
 */
export function stripNonCommandText(body: string): string[] {
  const lines = body
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?(-->|$)/g, '')
    .split('\n')
  const out: string[] = []
  let fence: string | null = null
  for (const line of lines) {
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/)
    if (fence) {
      if (fenceMatch && fenceMatch[1]?.[0] === fence[0] && (fenceMatch[1]?.length ?? 0) >= fence.length) fence = null
      continue
    }
    if (fenceMatch) {
      fence = fenceMatch[1] as string
      continue
    }
    if (/^ {0,3}>/.test(line)) continue // blockquote / quoted reply
    if (/^( {4}|\t)/.test(line)) continue // indented code block
    out.push(line.replace(/`+[^`]*`+/g, ' '))
  }
  return out
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Parse a comment body. A command must start a line. With the `@` it may be on any line; without
 * it ("squash review"), only as the first line of the comment — "squash" is also a git verb, and
 * "Squash review fixes before merging" in the middle of a comment is not a command.
 * `names` are the accepted handles (always "squash", plus the GitHub App's slug).
 */
export function parseCommand(body: string, names: string[] = ['squash']): Command | null {
  const handles = [...new Set(['squash', ...names].filter(Boolean).map((n) => n.toLowerCase()))]
  const handleRe = handles.map((h) => `${escapeRe(h)}(?:\\[bot\\])?`).join('|')
  const re = new RegExp(`^\\s*(@?)(?:${handleRe})(?![\\w-])[,:]?\\s+(review|remember)\\b[ \\t:,-]*(.*)$`, 'i')
  const lines = stripNonCommandText(body)
  const firstContent = lines.findIndex((l) => l.trim() !== '')
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i] as string)
    if (!m) continue
    const at = m[1] === '@'
    if (!at && i !== firstContent) continue
    const verb = (m[2] as string).toLowerCase()
    const rest = (m[3] ?? '').trim()
    if (verb === 'review') {
      // "@squash review" or "@squash review please"/"@squash review this" — but not a sentence like
      // "squash review comments into one commit" without the @.
      if (!at && rest && !/^(please|again|this( pr)?|now)?[.!]*$/i.test(rest)) continue
      return { kind: 'review' }
    }
    // remember: the fact is the rest of this line plus any following lines of the same paragraph.
    const more: string[] = []
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j] as string
      if (l.trim() === '') break
      more.push(l.trim())
    }
    const text = [rest, ...more].filter(Boolean).join(' ').trim()
    if (!text) continue
    // Not truncated here: rememberRule refuses over-long text with a message that is posted back
    // on the PR, which is better than silently remembering the first part of a sentence.
    return { kind: 'remember', text: text.slice(0, MAX_COMMAND_TEXT_LENGTH) }
  }
  return null
}
