import { describe, expect, test } from 'bun:test'
import { validateGlobs } from '@/lib/globs'
import { globMatcher, globsMatchAny } from './globs'
import { clip, deriveName, firstHeading, isDuplicateText, stripFrontmatter } from './text'

describe('globs', () => {
  test('match semantics', () => {
    const m = globMatcher(['src/**/*.ts', '*.sql', 'migrations/', './docs/*.md'])
    expect(m('src/a.ts')).toBe(true)
    expect(m('src/x/y/a.ts')).toBe(true)
    expect(m('lib/a.ts')).toBe(false)
    expect(m('db/schema/001.sql')).toBe(true) // no slash → basename anywhere
    expect(m('migrations/2024/01.js')).toBe(true) // trailing slash → everything below
    expect(m('docs/readme.md')).toBe(true) // leading ./ dropped
    expect(m('docs/a/readme.md')).toBe(false)
  })

  test('no globs applies always; otherwise any path × any glob', () => {
    expect(globsMatchAny([], [])).toBe(true)
    expect(globsMatchAny(['api/**'], ['web/x.ts', 'api/y.ts'])).toBe(true)
    expect(globsMatchAny(['api/**'], ['web/x.ts'])).toBe(false)
    expect(globsMatchAny(['api/**'], [])).toBe(false)
  })

  test('validation', () => {
    expect(validateGlobs([' ./src/** ', 'src/**'])).toEqual({ ok: true, globs: ['src/**'] })
    for (const bad of [
      '',
      '/etc/passwd',
      '../x',
      'a/../b',
      'a\\b',
      '!src/**',
      'src/[ab',
      'src/{a,b',
      'a\u0000b',
      'x'.repeat(201),
    ]) {
      expect(validateGlobs([bad]).ok).toBe(false)
    }
    expect(validateGlobs(Array.from({ length: 21 }, (_, i) => `d${i}/**`)).ok).toBe(false)
  })

  test('an invalid stored glob never matches (rather than matching everything)', () => {
    expect(globsMatchAny(['/abs/**'], ['abs/x'])).toBe(false)
  })
})

describe('text', () => {
  test('stripFrontmatter', () => {
    expect(stripFrontmatter('---\ndescription: x\nglobs: "*.ts"\n---\n# Rules\nbody\n')).toBe('# Rules\nbody')
    expect(stripFrontmatter('﻿---\r\na: 1\r\n---\r\nbody')).toBe('body')
    expect(stripFrontmatter('---\n---\nbody')).toBe('body')
    expect(stripFrontmatter('+++\na = 1\n+++\nbody')).toBe('body')
    expect(stripFrontmatter('no frontmatter\n---\nstill body')).toBe('no frontmatter\n---\nstill body')
    // unterminated frontmatter is left alone (better to show it than to drop the whole file)
    expect(stripFrontmatter('---\nnever closed')).toBe('---\nnever closed')
  })

  test('deriveName', () => {
    expect(deriveName('we use UTC everywhere. Never local time.')).toBe('We use UTC everywhere')
    expect(deriveName('  \n- **Always** check `null` returns from [db](x) helpers\nmore')).toBe(
      'Always check null returns from db helpers',
    )
    const long = deriveName('word '.repeat(50))
    expect(long.length).toBeLessThanOrEqual(60)
    expect(long.endsWith('…')).toBe(true)
    expect(deriveName('   ')).toBe('Untitled rule')
  })

  test('isDuplicateText catches identical and paraphrased text', () => {
    expect(isDuplicateText('Use UTC everywhere.', 'use   utc EVERYWHERE')).toBe(true)
    expect(
      isDuplicateText(
        'Always validate request bodies with zod in API handlers',
        'API handlers must always validate request bodies with zod',
      ),
    ).toBe(true)
    expect(isDuplicateText('Use UTC everywhere', 'Prefer composition over inheritance')).toBe(false)
  })

  test('clip and firstHeading', () => {
    expect(clip('a b c', 10)).toBe('a b c')
    expect(clip('alpha beta gamma delta', 12)).toBe('alpha beta…')
    expect(firstHeading('intro\n## API rules ##\nx')).toBe('API rules')
    expect(firstHeading('no heading')).toBeNull()
  })
})
