// Small pure text helpers shared by rule loading, `remember` and learning.

/** Remove a leading BOM and YAML/TOML-style frontmatter (`---` … `---` or `+++` … `+++`). */
export function stripFrontmatter(text: string): string {
  let s = text.replace(/^﻿/, '')
  const m = /^(---|\+\+\+)[ \t]*\r?\n/.exec(s)
  if (m) {
    const fence = m[1] === '---' ? '(?:---|\\.\\.\\.)' : '\\+\\+\\+'
    const end = new RegExp(`\\r?\\n${fence}[ \\t]*(?:\\r?\\n|$)`).exec(s.slice(m[0].length - 1))
    if (end) s = s.slice(m[0].length - 1 + end.index + end[0].length)
  }
  return s.trim()
}

/** Lowercase, strip markdown punctuation, collapse whitespace: the key used to detect duplicates. */
export function normalizeForDedupe(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_>#~"'“”‘’()[\]{}]/g, ' ')
    .replace(/[.,;:!?]+(\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const STOP = new Set(
  'a an the and or of to in on for with is are be been it its this that these those when if then than as at by from do does not no should must always never use using any all'.split(
    ' ',
  ),
)

function tokens(text: string): Set<string> {
  return new Set(
    normalizeForDedupe(text)
      .split(/[^a-z0-9_]+/)
      .filter((w) => w.length > 1 && !STOP.has(w)),
  )
}

/** Jaccard similarity of content words (0–1). Cheap paraphrase detection for dedupe. */
export function similarity(a: string, b: string): number {
  const ta = tokens(a)
  const tb = tokens(b)
  if (ta.size === 0 || tb.size === 0) return 0
  let inter = 0
  for (const w of ta) if (tb.has(w)) inter++
  return inter / (ta.size + tb.size - inter)
}

/** Threshold above which two rule texts count as the same rule. */
export const DUPLICATE_SIMILARITY = 0.6

export function isDuplicateText(a: string, b: string): boolean {
  const na = normalizeForDedupe(a)
  const nb = normalizeForDedupe(b)
  if (!na || !nb) return false
  return na === nb || similarity(na, nb) >= DUPLICATE_SIMILARITY
}

/** Cut `text` to at most `max` characters on a word boundary, adding `…` when cut. */
export function clip(text: string, max: number): string {
  const s = text.replace(/\s+/g, ' ').trim()
  if (s.length <= max) return s
  const cut = s.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, '')}…`
}

/** A short rule name derived from free text: first sentence/line, markdown stripped, ≤ `max` chars. */
export function deriveName(text: string, max = 60): string {
  const firstLine =
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? ''
  const plain = firstLine
    .replace(/^#+\s*/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/[`*_~]/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .trim()
  const sentence = /^(.+?[.!?])(\s|$)/.exec(plain)?.[1] ?? plain
  const name = clip(sentence.replace(/[.!?]+$/, ''), max)
  if (!name) return 'Untitled rule'
  return name.charAt(0).toUpperCase() + name.slice(1)
}

/** First markdown heading (`# …`) of a document, if any. */
export function firstHeading(markdown: string): string | null {
  const m = /^#{1,3}\s+(.+?)\s*#*\s*$/m.exec(markdown)
  return m ? clip(m[1].replace(/[`*_~]/g, ''), 80) : null
}
