#!/usr/bin/env bun
/**
 * Send a signed fake GitHub webhook to a running squash instance (end-to-end testing without GitHub).
 *
 *   bun scripts/send-webhook.ts <sample> [--url http://localhost:3112] [--secret s] [--installation 101]
 *                               [--login acme] [--repo api] [--repo-id 2001] [--delivery <guid>]
 *   bun scripts/send-webhook.ts <event> <payload.json>     # your own payload
 *
 * Samples: ping, installation.created, installation.deleted, installation.suspend,
 *   installation.unsuspend, installation_repositories.added, installation_repositories.removed,
 *   repository.renamed, repository.archived, repository.deleted, pull_request.opened
 *
 * The secret defaults to $GITHUB_APP_WEBHOOK_SECRET. The instance must have a GitHub App configured
 * (env GITHUB_APP_* or /setup) with that webhook secret; otherwise it answers 503. Re-sending with the
 * same --delivery exercises dedupe.
 */
import { createHmac, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    url: { type: 'string', default: `http://localhost:${process.env.PORT ?? 3000}` },
    secret: { type: 'string', default: process.env.GITHUB_APP_WEBHOOK_SECRET },
    installation: { type: 'string', default: '101' },
    login: { type: 'string', default: 'acme-dev' },
    'account-id': { type: 'string', default: '9001' },
    repo: { type: 'string', default: 'api' },
    'repo-id': { type: 'string', default: '2001' },
    delivery: { type: 'string' },
  },
})

const [name, file] = positionals
if (!name) {
  console.error('usage: bun scripts/send-webhook.ts <sample|event> [payload.json] [--url …] [--secret …]')
  process.exit(2)
}
if (!values.secret) {
  console.error('No secret: pass --secret or set GITHUB_APP_WEBHOOK_SECRET.')
  process.exit(2)
}

const installationId = Number(values.installation)
const account = {
  login: values.login,
  id: Number(values['account-id']),
  type: 'Organization',
  avatar_url: `https://avatars.githubusercontent.com/u/${values['account-id']}`,
}
const installation = {
  id: installationId,
  account,
  repository_selection: 'selected',
  suspended_at: null as string | null,
  app_id: 1,
  target_type: 'Organization',
}
const repo = {
  id: Number(values['repo-id']),
  name: values.repo,
  full_name: `${values.login}/${values.repo}`,
  private: false,
  default_branch: 'main',
  archived: false,
  owner: { login: values.login, id: account.id, type: 'Organization' },
}
const sender = { login: 'octocat', id: 1, type: 'User' }

function sample(key: string): [string, unknown] {
  const [event, action] = key.split('.') as [string, string | undefined]
  const base = { action, installation, sender }
  switch (key) {
    case 'ping':
      return ['ping', { zen: 'Design for failure.', hook_id: 1, hook: { type: 'App' } }]
    case 'installation.created':
      return [
        event,
        { ...base, repositories: [{ id: repo.id, name: repo.name, full_name: repo.full_name, private: false }] },
      ]
    case 'installation.deleted':
    case 'installation.unsuspend':
      return [event, base]
    case 'installation.suspend':
      return [event, { ...base, installation: { ...installation, suspended_at: new Date().toISOString() } }]
    case 'installation_repositories.added':
      return [
        event,
        { ...base, repository_selection: 'selected', repositories_added: [repo], repositories_removed: [] },
      ]
    case 'installation_repositories.removed':
      return [
        event,
        { ...base, repository_selection: 'selected', repositories_added: [], repositories_removed: [repo] },
      ]
    case 'repository.renamed':
      return [
        event,
        {
          ...base,
          repository: { ...repo, name: `${repo.name}-renamed`, full_name: `${repo.full_name}-renamed` },
          changes: { repository: { name: { from: repo.name } } },
        },
      ]
    case 'repository.archived':
      return [event, { ...base, repository: { ...repo, archived: true } }]
    case 'repository.deleted':
      return [event, { ...base, repository: repo }]
    case 'pull_request.opened':
      return [
        event,
        {
          ...base,
          number: 1,
          repository: repo,
          pull_request: {
            id: 1,
            number: 1,
            title: 'Fake PR',
            state: 'open',
            draft: false,
            user: sender,
            author_association: 'MEMBER',
            head: { sha: 'a'.repeat(40), ref: 'feature', repo },
            base: { sha: 'b'.repeat(40), ref: 'main', repo },
          },
        },
      ]
    default:
      console.error(`Unknown sample "${key}".`)
      process.exit(2)
  }
}

const [event, payload] = file ? [name, JSON.parse(readFileSync(file, 'utf8'))] : sample(name)
const body = JSON.stringify(payload)
const delivery = values.delivery ?? randomUUID()
const signature = `sha256=${createHmac('sha256', values.secret).update(body).digest('hex')}`

const res = await fetch(`${values.url.replace(/\/+$/, '')}/api/webhooks/github`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'user-agent': 'GitHub-Hookshot/squash-dev',
    'x-github-event': event,
    'x-github-delivery': delivery,
    'x-hub-signature-256': signature,
  },
  body,
})
console.log(
  `${event}${payload?.action ? `.${payload.action}` : ''} delivery=${delivery} → ${res.status} ${await res.text()}`,
)
process.exit(res.ok ? 0 : 1)
