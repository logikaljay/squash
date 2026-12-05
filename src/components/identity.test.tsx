import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { accountAvatarShape, OrgIdentity, RepoIdentity } from './identity'

// The avatar's shape is the only visual difference; GitHubAvatar marks a square with `rounded-md`.
const isSquare = (html: string) => /data-slot="avatar"[^>]*rounded-md/.test(html)

describe('avatar shape follows the GitHub account type', () => {
  test('accountAvatarShape', () => {
    expect(accountAvatarShape('Organization')).toBe('square')
    expect(accountAvatarShape('User')).toBe('circle')
  })

  test('RepoIdentity: organisation owners square, personal accounts round', () => {
    expect(isSquare(renderToStaticMarkup(<RepoIdentity owner="acme" name="api" avatarUrl={null} />))).toBe(true)
    expect(
      isSquare(renderToStaticMarkup(<RepoIdentity owner="jdoe" name="dots" avatarUrl={null} accountType="User" />)),
    ).toBe(false)
  })

  test('OrgIdentity matches', () => {
    expect(isSquare(renderToStaticMarkup(<OrgIdentity login="acme" />))).toBe(true)
    expect(isSquare(renderToStaticMarkup(<OrgIdentity login="jdoe" accountType="User" />))).toBe(false)
  })
})
