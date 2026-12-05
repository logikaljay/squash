# Contributing to squash

Thanks for wanting to make squash less worse. Bug reports, fixes, docs and well-argued complaints about the reviewer's taste are all welcome.

## Before you start

- **Read [`docs/architecture.md`](docs/architecture.md).** It is the contract for how the pieces fit together. If your change alters a contract described there, update the document in the same pull request.
- **Read [`AGENTS.md`](AGENTS.md).** It holds the conventions, commands and hard-won gotchas. It's written for coding agents, and it's just as useful for humans.
- **For anything bigger than a bug fix, open an issue first.** Describe the problem before the solution. Some things are deliberately out of scope for now: GitLab and Bitbucket, autofix or pushing commits, billing, and running more than one replica.

## Development setup

You need [Bun](https://bun.sh) 1.4 or later and `git`. Everything runs on Bun (squash uses `bun:sqlite`), including the dev server.

```sh
bun install
export PORT=3000 SQUASH_DATA_DIR=./data SQUASH_DEV_AUTH=1
bun run seed        # optional: a demo team "acme" with PRs, reviews and findings
bun run dev
```

Then sign in without GitHub through the development login:

```
http://localhost:3000/api/auth/dev-login?login=demo
```

`demo` owns the seeded `acme` team; `alice-chen` is an admin and `marcus-o` a member. Any other login creates a fresh user with no teams. The dev login only exists when `SQUASH_DEV_AUTH=1` and never in a production build.

In development you don't need `SQUASH_SECRET` or `SQUASH_URL`: a secret is generated into `$SQUASH_DATA_DIR/.dev-secret`, and the URL defaults to `http://localhost:$PORT`. The seeded data uses the `mock` provider, which returns deterministic fake reviews and costs nothing.

To exercise webhooks without GitHub, see "GitHub integration" in `AGENTS.md` (`scripts/send-webhook.ts`).

Check a production build with:

```sh
bun run build
SQUASH_SECRET=$(openssl rand -hex 32) PORT=3001 SQUASH_DATA_DIR=/tmp/squash-prod bun run start
```

## Checks to run

Before you open a pull request:

```sh
bun run typecheck && bun run lint && bun test
```

Also run `bun run build` if you touched routes, the server entry, the Vite config or anything imported by client code, and `bun run e2e` if you touched the path from webhook to review to published comment, GitHub calls, settings, rules or analytics.

- `bun run e2e` builds squash and runs it as a real production process against a fake GitHub (with a real git remote) and a fake OpenAI-compatible model, then drives it from the outside with sign-in, server function calls and signed webhooks. It needs `git` and nothing else: no network, no credentials, about 30 seconds. `--no-build` reuses `dist/`, `--keep` keeps the temporary directory for a look around.
- Changed the subscription engines or upgraded a CLI? `SQUASH_CLI_E2E=1 bun test src/server/inference/cli/cli-e2e.test.ts` runs the real `claude` and `codex` binaries against a fake model API, with no inference and no credentials. To try an engine with your own credentials (it costs a little), use `bun scripts/try-engine.ts <kind> --model <id>`; the script's header lists the variable each kind needs.
- `bun run format` fixes formatting and import order (Biome). Markdown is excluded on purpose, so hand-written tables in docs stay as written.
- Tests never call real models or GitHub. Use the fakes in `src/server/inference/testing.ts`, `src/server/github/testing.ts` and `src/server/review/testing/`.
- Schema change? Edit `src/server/db/schema.ts`, then `bun run db:generate` to create the migration. Don't hand-edit files in `drizzle/`.

## Conventions that reviews will hold you to

The short version (the long version is in `AGENTS.md`):

- `src/lib/` is client-safe and never imports from `src/server/`.
- Every server function and API route authenticates and authorises with the guards in `src/server/auth/guards.ts`, validates its input with zod, and scopes every query by the team it got from the guard. Non-members get `NOT_FOUND`, never `FORBIDDEN`.
- `src/server/fns/*` files contain only `createServerFn` exports; the logic lives in the feature directory.
- Expected failures are `AppError`s. Error messages never contain secrets, tokens or credentials.
- Provider credentials are write-only: never return them, log them or render them.
- The PR's code is untrusted. Never execute it, and run git only through `src/server/review/git.ts`. The subscription CLIs read the checkout only through `src/server/inference/cli/workspace-mcp.ts`, which must never import the database, the environment or anything secret.
- Everything squash posts on GitHub goes through `src/server/github/publish.ts`, with copy in `src/server/review/render.ts` and model text passed through `sanitizeMarkdown()`.
- UI copy is sentence case and British English, and `squash` is always lowercase.

squash reviews its own pull requests with these rules: see [`.squash/rules.md`](.squash/rules.md).

## Proposing a change

1. Fork the repository and create a branch.
2. Make the change, with tests. A bug fix should come with a test that fails without it.
3. Run the checks above.
4. Open a pull request that says what changed and why, and how you tested it. Screenshots help for UI changes. If you changed the reviewer's prompt, show a before and after on a real diff.
5. Keep pull requests focused. Two unrelated fixes are two pull requests.

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).

## Reporting bugs

Open an issue with what you did, what you expected, what happened, your squash version, how you deploy it, and which provider kind you use. Server logs help; remove anything secret first.

Security problems are different: please don't open a public issue. See [SECURITY.md](SECURITY.md).
