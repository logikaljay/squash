import { describe, expect, test } from 'bun:test'
import { checkGlobs, describeGlob, globProblem, MAX_GLOBS_PER_RULE, normalizeGlob, validateGlobs } from './globs'

describe('globProblem', () => {
  test('valid globs', () => {
    for (const g of ['src/**/*.ts', '*.sql', 'migrations/', '{api,web}/**', 'src/[ab].ts', 'Dockerfile']) {
      expect(globProblem(g)).toBeNull()
    }
  })

  test('each kind of invalid glob, with a sentence that says what to do', () => {
    expect(globProblem('')).toBe('Globs cannot be empty.')
    expect(globProblem('x'.repeat(201))).toBe('Keep globs under 200 characters.')
    expect(globProblem('a\u0000b')).toBe('Remove the control characters.')
    expect(globProblem('a\\b')).toBe('Use forward slashes.')
    expect(globProblem('/abs')).toBe('Globs are relative to the repository root: drop the leading “/”.')
    expect(globProblem('!neg')).toBe('Negated globs are not supported.')
    expect(globProblem('a/../b')).toBe('Globs cannot contain “..”.')
    expect(globProblem('..')).toBe('Globs cannot contain “..”.')
    expect(globProblem('[ab')).toBe('Close every bracket.')
    expect(globProblem('{a,b')).toBe('Close every bracket.')
    expect(globProblem('a]b[')).toBe('Close every bracket.')
  })

  test('".." only as a whole segment', () => {
    expect(globProblem('a..b/**')).toBeNull()
  })
})

describe('normalizeGlob / validateGlobs', () => {
  test('trims, drops leading ./, dedupes', () => {
    expect(normalizeGlob(' ././src/** ')).toBe('src/**')
    expect(validateGlobs([' ./src/** ', 'src/**', '*.sql'])).toEqual({ ok: true, globs: ['src/**', '*.sql'] })
  })

  test('names the glob in the error; caps the count', () => {
    expect(validateGlobs(['ok/**', '../x'])).toEqual({ ok: false, error: '../x: Globs cannot contain “..”.' })
    const many = Array.from({ length: MAX_GLOBS_PER_RULE + 1 }, (_, i) => `d${i}/**`)
    expect(validateGlobs(many)).toEqual({ ok: false, error: 'Use at most 20 globs.' })
  })
})

describe('checkGlobs (rule editor)', () => {
  test('splits lines and commas, normalises and dedupes', () => {
    const r = checkGlobs('./src/**\nsrc/**, *.sql\n\n')
    expect(r.globs).toEqual(['src/**', '*.sql'])
    expect(r.error).toBeNull()
    expect(r.checks.map((c) => c.hint)).toEqual(['everything under src/', 'any .sql file, in any folder'])
  })

  test('reports the same first error as the server validation', () => {
    const text = 'ok/**\n../x\n/abs'
    const r = checkGlobs(text)
    expect(r.error).toBe('../x: Globs cannot contain “..”.')
    const server = validateGlobs(text.split('\n'))
    expect(server.ok ? null : server.error).toBe(r.error)
  })
})

test('describeGlob', () => {
  expect(describeGlob('*.sql')).toBe('any .sql file, in any folder')
  expect(describeGlob('migrations/')).toBe('everything under migrations/')
  expect(describeGlob('src/**')).toBe('everything under src/')
  expect(describeGlob('src/**/*.ts')).toBe('.ts files under src/')
  expect(describeGlob('Dockerfile')).toBe('any file named Dockerfile, in any folder')
  expect(describeGlob('src/integrations/stripe.ts')).toBe('exactly this file')
  expect(describeGlob('*.{ts,tsx}')).toBe('file names matching *.{ts,tsx}, in any folder')
  expect(describeGlob('**/*.go')).toBe('any .go file, in any folder')
})
