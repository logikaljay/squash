import { describe, expect, test } from 'bun:test'
import { InferenceError, type InferenceErrorKind } from '../inference/errors'
import { classifyFailure } from './errors'
import { GitError } from './git'

const err = (message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), extra)

describe('classifyFailure', () => {
  test('real InferenceError kinds', () => {
    const cases: Array<[InferenceErrorKind, string, boolean]> = [
      ['auth', 'auth', false],
      ['rate_limited', 'rate_limit', true],
      ['model_not_found', 'config', false],
      ['refused', 'refusal', false],
      ['timeout', 'timeout', true],
      ['invalid_output', 'invalid_output', true],
      ['unavailable', 'unavailable', true],
      ['bad_request', 'config', false],
      ['not_configured', 'config', false],
    ]
    for (const [kind, code, retry] of cases)
      expect(classifyFailure(new InferenceError(kind, 'm'), 'inference')).toMatchObject({ code, retry })
  })

  test('typed inference errors (kind/code) win', () => {
    expect(classifyFailure(err('x', { kind: 'auth' }), 'inference')).toMatchObject({ code: 'auth', retry: false })
    expect(classifyFailure(err('x', { kind: 'rate_limit' }), 'inference')).toMatchObject({
      code: 'rate_limit',
      retry: true,
    })
    expect(classifyFailure(err('x', { code: 'timeout' }), 'inference')).toMatchObject({ code: 'timeout', retry: true })
    expect(classifyFailure(err('x', { kind: 'refusal' }), 'inference')).toMatchObject({ code: 'refusal', retry: false })
    expect(classifyFailure(err('x', { kind: 'auth', retryable: true }), 'inference').retry).toBe(true)
  })

  test('HTTP statuses', () => {
    expect(classifyFailure(err('nope', { status: 401 }), 'inference')).toMatchObject({ code: 'auth', retry: false })
    expect(classifyFailure(err('slow down', { status: 429 }), 'inference')).toMatchObject({
      code: 'rate_limit',
      retry: true,
    })
    expect(classifyFailure(err('boom', { status: 529 }), 'inference')).toMatchObject({
      code: 'unavailable',
      retry: true,
    })
    expect(classifyFailure(err('no such model', { status: 404 }), 'inference')).toMatchObject({
      code: 'config',
      retry: false,
    })
    // GitHub auth trouble is not a model credential problem and is worth retrying
    expect(classifyFailure(err('Bad credentials', { status: 401 }), 'github')).toMatchObject({
      code: 'github',
      retry: true,
    })
  })

  test('messages and names, defensively', () => {
    expect(classifyFailure(new Error('not implemented: getEngine(prov_1)'), 'inference')).toMatchObject({
      code: 'config',
      retry: false,
    })
    expect(classifyFailure(new Error('fetch failed: ECONNRESET'), 'inference').code).toBe('unavailable')
    expect(classifyFailure(err('x', { name: 'TimeoutError' }), 'inference').code).toBe('timeout')
    expect(classifyFailure(err('x', { name: 'ZodError' }), 'inference').code).toBe('invalid_output')
    expect(classifyFailure(new GitError('git fetch failed', [], 128, ''), 'git')).toMatchObject({
      code: 'git',
      retry: true,
    })
    expect(classifyFailure('weird', 'other')).toMatchObject({ code: 'unknown', retry: true })
  })

  test('while talking to GitHub: GitHub is only blamed for what GitHub did', () => {
    // squash's own failure (this one is the Vite dev server's) is not "GitHub returned an error"
    const own = classifyFailure(new Error('Vite module runner has been closed.'), 'github')
    expect(own).toMatchObject({ code: 'unknown', retry: true })
    expect(own.message).toBe('Something went wrong: Vite module runner has been closed.')
    // ...and never the model provider's, whatever the words in it
    expect(classifyFailure(err('slow down', { status: 429 }), 'github').message).toStartWith('GitHub returned an error')
    expect(classifyFailure(new Error('fetch failed: ECONNRESET'), 'github').code).toBe('github')
    expect(classifyFailure(err('x', { name: 'TimeoutError' }), 'github').code).toBe('github')
    // GitHub's own errors without an HTTP status
    expect(classifyFailure(err('odd', { name: 'HttpError' }), 'github').code).toBe('github')
    expect(classifyFailure(err('gone', { code: 'GITHUB_INSTALLATION_GONE' }), 'github').code).toBe('github')
    expect(classifyFailure(err('conflict', { status: 409 }), 'github').code).toBe('github')
  })

  test('messages never carry secrets', () => {
    const m = classifyFailure(
      err('invalid api key sk-ant-api03-abcdefghijklmnop and Bearer abc.def'),
      'inference',
    ).message
    expect(m).not.toContain('abcdefghijklmnop')
    expect(m).not.toContain('abc.def')
  })
})
