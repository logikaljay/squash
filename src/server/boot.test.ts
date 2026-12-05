import { expect, spyOn, test } from 'bun:test'
import { clearSetupToken, issueSetupToken, verifySetupToken } from './boot'

test('setup token: only the issued token verifies, and only until cleared', () => {
  const log = spyOn(console, 'log').mockImplementation(() => {})
  try {
    const token = issueSetupToken()
    expect(log.mock.calls.flat().join(' ')).toContain(`/setup?token=${token}`)
    expect(verifySetupToken(token)).toBe(true)
    expect(verifySetupToken(`${token}x`)).toBe(false)
    expect(verifySetupToken('')).toBe(false)
    expect(verifySetupToken(null)).toBe(false)

    const second = issueSetupToken() // a restart prints a new one; the old one stops working
    expect(verifySetupToken(token)).toBe(false)
    expect(verifySetupToken(second)).toBe(true)

    clearSetupToken()
    expect(verifySetupToken(second)).toBe(false)
  } finally {
    log.mockRestore()
  }
})

test('first-user token: logged as a sign-in link, verifies until cleared', async () => {
  const { clearFirstUserToken, issueFirstUserToken, verifyFirstUserToken } = await import('./auth/first-user')
  const log = spyOn(console, 'log').mockImplementation(() => {})
  try {
    const token = issueFirstUserToken()
    expect(log.mock.calls.flat().join(' ')).toContain(`http://localhost:3000/api/auth/github?claim=${token}`)
    expect(verifyFirstUserToken(token)).toBe(true)
    expect(verifyFirstUserToken(`${token}x`)).toBe(false)
    clearFirstUserToken()
    expect(verifyFirstUserToken(token)).toBe(false)
  } finally {
    log.mockRestore()
  }
})
