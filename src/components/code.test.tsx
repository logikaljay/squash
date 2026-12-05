import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { CodeBlock } from './code'

const code = 'const a = 1\nconst b = 2\nconst c = 3\n'

/** The direct children of the `<code>` grid, in order, as `[slot, text]`. */
function cells(html: string): Array<[string, string]> {
  const inner = html.match(/<code class="([^"]*)">([\s\S]*)<\/code>/)
  if (!inner) throw new Error('no <code> grid')
  return [...inner[2].matchAll(/<span[^>]*data-slot="([^"]+)"[^>]*>([^<]*)<\/span>/g)].map((m) => [m[1], m[2]])
}

function gridClass(html: string): string {
  return html.match(/<code class="([^"]*)">/)?.[1] ?? ''
}

describe('CodeBlock', () => {
  test('with line numbers: two columns, number then code on every row', () => {
    const html = renderToStaticMarkup(<CodeBlock code={code} copy={false} startLine={10} />)
    expect(gridClass(html)).toContain('grid-cols-[auto_minmax(0,1fr)]')
    expect(cells(html)).toEqual([
      ['line-number', '10'],
      ['line', 'const a = 1'],
      ['line-number', '11'],
      ['line', 'const b = 2'],
      ['line-number', '12'],
      ['line', 'const c = 3'],
    ])
  })

  test('lineNumbers={false}: one column with only the code lines (no hidden cells to shift the grid)', () => {
    const html = renderToStaticMarkup(<CodeBlock code={code} copy={false} lineNumbers={false} />)
    expect(gridClass(html)).toContain('grid-cols-[minmax(0,1fr)]')
    expect(gridClass(html)).not.toContain('auto_')
    expect(cells(html)).toEqual([
      ['line', 'const a = 1'],
      ['line', 'const b = 2'],
      ['line', 'const c = 3'],
    ])
  })
})
