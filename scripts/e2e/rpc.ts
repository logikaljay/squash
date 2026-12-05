// Calling squash's server functions over HTTP the way the browser does: the function ids are read
// from the production server bundle (as the browser gets them from the client bundle), payloads are
// serialised with seroval like TanStack Start's client fetcher, and the session cookie and
// `Sec-Fetch-Site: same-origin` go along (the CSRF middleware refuses anything else).

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { createPlugin, fromCrossJSON, type SerovalNode, toJSONAsync } from 'seroval'

/** `name` → id, from `createServerRpc({ id, name, filename })` calls in dist/server. */
export function serverFnIds(distServer: string): Map<string, string> {
  const ids = new Map<string, string>()
  const dir = path.join(distServer, 'assets')
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.js')) continue
    const src = readFileSync(path.join(dir, f), 'utf8')
    for (const m of src.matchAll(
      /createServerRpc\(\{\s*id:\s*"([0-9a-f]+)",\s*name:\s*"(\w+)",\s*filename:\s*"([^"]+)"/g,
    )) {
      ids.set(`${m[3]}#${m[2]}`, m[1] as string)
      ids.set(m[2] as string, m[1] as string)
    }
  }
  return ids
}

// Deserialise-only mirrors of the two error encodings a server function can answer with: squash's
// AppError adapter (src/start.ts, key `squash-app-error`) and TanStack's ShallowErrorPlugin.
const never = (_: unknown): _ is never => false
const unsupported = () => {
  throw new Error('serialise-only plugin')
}
const appErrorPlugin = createPlugin<Error, { v: SerovalNode }>({
  tag: '$TSR/t/squash-app-error',
  test: never,
  parse: { sync: unsupported, async: unsupported, stream: unsupported },
  serialize: unsupported,
  deserialize(node, ctx) {
    const v = ctx.deserialize(node.v) as { code: string; message: string }
    return Object.assign(new Error(v.message), { code: v.code })
  },
})
const shallowErrorPlugin = createPlugin<Error, { message: SerovalNode }>({
  tag: '$TSR/Error',
  test: never,
  parse: { sync: unsupported, async: unsupported, stream: unsupported },
  serialize: unsupported,
  deserialize(node, ctx) {
    return new Error(String(ctx.deserialize(node.message)))
  },
})

export class ServerFnError extends Error {
  constructor(
    readonly fn: string,
    message: string,
    readonly code?: string,
  ) {
    super(`${fn}: ${code ? `${code} ` : ''}${message}`)
  }
}

export class ServerFns {
  private readonly plugins = [appErrorPlugin, shallowErrorPlugin]

  constructor(
    private readonly baseUrl: string,
    private readonly ids: Map<string, string>,
    private readonly cookie: () => string,
  ) {}

  async call<T = unknown>(name: string, method: 'GET' | 'POST', data: unknown): Promise<T> {
    const id = this.ids.get(name)
    if (!id) throw new Error(`server function ${name} not found in the build`)
    const payload = JSON.stringify(await toJSONAsync({ data }, { plugins: this.plugins }))
    let url = `${this.baseUrl}/_serverFn/${id}`
    const headers: Record<string, string> = {
      'x-tsr-serverFn': 'true',
      accept: 'application/json',
      'sec-fetch-site': 'same-origin',
      cookie: this.cookie(),
    }
    const init: RequestInit = { method, headers }
    if (method === 'GET') url += `?${new URLSearchParams({ payload })}`
    else {
      headers['content-type'] = 'application/json'
      init.body = payload
    }
    const res = await fetch(url, init)
    const type = res.headers.get('content-type') ?? ''
    if (!type.includes('application/json')) throw new ServerFnError(name, `HTTP ${res.status}: ${await res.text()}`)
    const body = await res.json()
    const value = res.headers.get('x-tss-serialized')
      ? (fromCrossJSON(body, { refs: new Map(), plugins: this.plugins }) as unknown)
      : body
    const v = value as { result?: unknown; error?: unknown } | Error
    const error = v instanceof Error ? v : (v as { error?: unknown })?.error
    if (error) {
      const e = error as { message?: string; code?: string }
      throw new ServerFnError(name, e.message ?? String(error), e.code)
    }
    return (v as { result: T }).result
  }
}
