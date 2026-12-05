import { describe, expect, test } from 'bun:test'
import { DEFAULT_SETTINGS, flatten, resolveLayers, settingSourceText, settingSourceWhere } from './settings'

describe('resolveLayers', () => {
  test('no layers → defaults', () => {
    const r = resolveLayers([])
    expect(flatten(r)).toEqual(DEFAULT_SETTINGS)
    expect(r.triggerMode.source).toBe('default')
  })

  test('most specific layer wins per key; undefined/null inherit', () => {
    const r = resolveLayers([
      { source: 'team', overrides: { triggerMode: 'once_per_pr', prSummary: false } },
      { source: 'org', overrides: { triggerMode: 'manual', riskScore: undefined } },
      { source: 'repo', overrides: { prSummary: true } },
    ])
    expect(r.triggerMode).toEqual({ value: 'manual', source: 'org' })
    expect(r.prSummary).toEqual({ value: true, source: 'repo' })
    expect(r.riskScore).toEqual({ value: true, source: 'default' })
  })

  test('false is a real override, not "inherit"', () => {
    const r = resolveLayers([{ source: 'team', overrides: { incremental: false } }])
    expect(r.incremental).toEqual({ value: false, source: 'team' })
  })
})

describe('settingSourceText', () => {
  test('says where a value comes from only when that is somewhere else', () => {
    expect(settingSourceText('repo', 'default', null)).toBe('squash default')
    expect(settingSourceText('org', 'team', 'Acme')).toBe('Inherited from team')
    // Set at this scope: nothing to say (the row offers Reset instead).
    expect(settingSourceText('org', 'org', 'acme-labs')).toBeNull()
    expect(settingSourceText('repo', 'repo', 'web')).toBeNull()
  })

  test('team settings are the top of the chain: never labelled', () => {
    expect(settingSourceText('team', 'team', 'Acme')).toBeNull()
    expect(settingSourceText('team', 'default', null)).toBeNull()
  })

  test('names the organisation a repo inherits from, with a British fallback', () => {
    expect(settingSourceText('repo', 'org', 'acme-labs')).toBe('Inherited from acme-labs')
    expect(settingSourceText('repo', 'org', null)).toBe('Inherited from organisation')
    expect(settingSourceWhere('org')).toBe('organisation')
    expect(settingSourceWhere('default')).toBe('squash default')
  })
})
