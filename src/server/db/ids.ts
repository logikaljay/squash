import { customAlphabet } from 'nanoid'

const alphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
const nano = customAlphabet(alphabet, 16)

/** Conventional prefixes. Use these so ids are recognisable in logs and URLs. */
export type IdPrefix =
  | 'usr' // users
  | 'team'
  | 'inv' // team_invites
  | 'org'
  | 'repo'
  | 'prov' // providers
  | 'set' // settings
  | 'rule'
  | 'pr' // pull_requests
  | 'rev' // reviews
  | 'fnd' // findings
  | 'job'

/** `newId('rev')` → `rev_4fK9x2LmQ8rT1vBz` (16 alphanumeric chars, ~95 bits). */
export function newId(prefix: IdPrefix): string {
  return `${prefix}_${nano()}`
}
