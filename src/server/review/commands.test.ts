import { describe, expect, test } from 'bun:test'
import { isBotUser, isTrustedAssociation, MAX_COMMAND_TEXT_LENGTH, parseCommand } from './commands'

describe('parseCommand', () => {
  test('@squash review, with and without the @, any case', () => {
    for (const body of [
      '@squash review',
      '@Squash Review',
      'squash review',
      '  @squash review  ',
      '@squash review please',
      '@squash: review',
      '@squash, review!',
    ])
      expect(parseCommand(body)).toEqual({ kind: 'review' })
  })

  test('the app slug works as a handle, with or without [bot]', () => {
    expect(parseCommand('@acme-squash review', ['acme-squash'])).toEqual({ kind: 'review' })
    expect(parseCommand('@acme-squash[bot] review', ['acme-squash'])).toEqual({ kind: 'review' })
    expect(parseCommand('@acme-squash review')).toBeNull()
    expect(parseCommand('@squash-bot review')).toBeNull()
  })

  test('@squash remember <fact>, including following lines of the same paragraph', () => {
    expect(parseCommand('@squash remember we use UTC everywhere')).toEqual({
      kind: 'remember',
      text: 'we use UTC everywhere',
    })
    expect(parseCommand('squash remember: money is integer cents')).toEqual({
      kind: 'remember',
      text: 'money is integer cents',
    })
    expect(parseCommand('@squash remember money is integer cents\nnever floats\n\nThanks!')).toEqual({
      kind: 'remember',
      text: 'money is integer cents never floats',
    })
    expect(parseCommand('@squash remember')).toBeNull()
    expect(parseCommand('@squash remember   ')).toBeNull()
  })

  test('with the @ the command may start any line; without it only the first line', () => {
    expect(parseCommand('Thanks for the fixes.\n@squash review')).toEqual({ kind: 'review' })
    expect(parseCommand('Thanks for the fixes.\nsquash review')).toBeNull()
    expect(parseCommand('\n\nsquash review')).toEqual({ kind: 'review' })
  })

  test('ordinary sentences mentioning squash are not commands', () => {
    for (const body of [
      'Squash review comments into one commit before merging',
      'please squash review fixes',
      'I asked @squash review earlier', // not at line start
      'squash reviewer is great',
      'squash and merge',
      '@squash reviewing now?',
      'we should squash remembering this',
    ])
      expect(parseCommand(body)).toBeNull()
  })

  test('quoted, fenced, indented and inline code never trigger', () => {
    expect(parseCommand('> @squash review\n\nI agree with the above')).toBeNull()
    expect(parseCommand('```\n@squash review\n```')).toBeNull()
    expect(parseCommand('~~~md\n@squash remember x\n~~~')).toBeNull()
    expect(parseCommand('````\n```\n@squash review\n```\n````')).toBeNull()
    expect(parseCommand('    @squash review')).toBeNull()
    expect(parseCommand('Use `@squash review` to trigger it')).toBeNull()
    expect(parseCommand('<!-- @squash review -->')).toBeNull()
    // …but a real command after the quote still counts
    expect(parseCommand('> @squash review\n\n@squash review')).toEqual({ kind: 'review' })
  })

  test("squash's own comment copy does not parse as a command", () => {
    expect(
      parseCommand(
        '**squash** found 2 issues in this PR. Details inline.\n\n<sub>Reviewed `abc1234` · 👎 on a comment tells squash it was wrong</sub>',
      ),
    ).toBeNull()
  })

  test('CRLF bodies', () => {
    expect(parseCommand('@squash remember use tabs\r\nfor go files\r\n')).toEqual({
      kind: 'remember',
      text: 'use tabs for go files',
    })
  })

  test('remember text is not silently truncated to the rule limit', () => {
    // rememberRule refuses over-long text with a message that is posted back on the PR; cutting it
    // here would store the first part of a sentence as if it were the whole rule.
    const cmd = parseCommand(`@squash remember ${'x'.repeat(5000)}`)
    expect(cmd?.kind === 'remember' && cmd.text.length).toBe(5000)
  })

  test('remember text has a hard ceiling', () => {
    const cmd = parseCommand(`@squash remember ${'x'.repeat(MAX_COMMAND_TEXT_LENGTH + 500)}`)
    expect(cmd?.kind === 'remember' && cmd.text.length).toBe(MAX_COMMAND_TEXT_LENGTH)
  })
})

describe('authorization helpers', () => {
  test('only OWNER / MEMBER / COLLABORATOR are trusted', () => {
    expect(isTrustedAssociation('OWNER')).toBe(true)
    expect(isTrustedAssociation('MEMBER')).toBe(true)
    expect(isTrustedAssociation('COLLABORATOR')).toBe(true)
    expect(isTrustedAssociation('CONTRIBUTOR')).toBe(false)
    expect(isTrustedAssociation('NONE')).toBe(false)
    expect(isTrustedAssociation(undefined)).toBe(false)
  })

  test('bots are recognised by type or [bot] suffix', () => {
    expect(isBotUser({ type: 'Bot', login: 'squash[bot]' })).toBe(true)
    expect(isBotUser({ type: 'User', login: 'dependabot[bot]' })).toBe(true)
    expect(isBotUser({ type: 'User', login: 'alice' })).toBe(false)
    expect(isBotUser(null)).toBe(true)
  })
})
