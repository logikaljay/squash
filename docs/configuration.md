# Configuration

squash is configured entirely through environment variables. This page lists every one of them. It is written from the code that reads them: `src/server/env.ts` (validated at start-up), plus `HOST` in `serve.ts`, `SQUASH_MIGRATIONS_DIR` in `src/server/db/migrate.ts`, and the two [container image](#container-image) variables read by the image's entrypoint (`deploy/docker/entrypoint.sh`).

How to set them:

- **Docker Compose**: put them in `.env` next to `docker-compose.yml`. Start from [`.env.example`](../.env.example).
- **docker run**: `-e NAME=value` or `--env-file .env`.
- **Kubernetes**: non-secret values in `deploy/k8s/configmap.yaml`, secrets in the `squash-secrets` Secret (`deploy/k8s/secret.yaml`).
- **From source**: Bun loads `.env` from the working directory automatically.

General rules:

- An empty value (`NAME=`) counts as unset, so the default applies.
- Flags (`SQUASH_DEV_AUTH`, `SQUASH_ALLOW_PRIVATE_PROVIDER_URLS`, `SQUASH_INSTALL_CLAUDE_CODE`) are on for `1` or `true`; anything else is off.
- Invalid values stop squash at start-up with a message naming each bad variable, for example `Invalid squash configuration: - SQUASH_SIGNUPS: Invalid option: expected one of "invite"|"open"`.
- Configuration is read once at start-up. Restart squash after changing it.

## Required

| Variable | Default | Meaning |
| --- | --- | --- |
| `SQUASH_URL` | `http://localhost:$PORT` | The public base URL of your instance: scheme and host (and port, if not the default), no path, no trailing slash (one is stripped). It must be exactly the address browsers and GitHub use. squash builds the GitHub App's callback, setup and webhook URLs from it, and marks the session cookie `Secure` when it starts with `https://`. squash must be served at the root of that host; a path prefix such as `https://example.com/squash` is not supported. |
| `SQUASH_SECRET` | none (required in production) | At least 32 characters. Encrypts everything squash stores that is secret (provider API keys and logins, the GitHub App's private key and secrets, users' GitHub tokens) with AES-256-GCM, and signs OAuth and install `state`. Generate one with `openssl rand -hex 32`. **Keep it, and back it up with the database.** If it changes, squash cannot decrypt what it stored: the setup page appears again and every provider has to be re-entered. squash refuses to start in production without it. In development, if unset, a secret is generated once and kept in `$SQUASH_DATA_DIR/.dev-secret`. |

## Behaviour

| Variable | Default | Meaning |
| --- | --- | --- |
| `SQUASH_SIGNUPS` | `invite` | Who may sign in. `invite`: the first user, users who already have an account, and GitHub logins with a pending team invite. The first user needs the one-time link from the server log: the browser that completed setup is already holding it; if the GitHub App comes from the environment, the log prints a first sign-in link (`…/api/auth/github?claim=…`) instead, renewed at every start until someone has signed in. `open`: anyone with a GitHub account can sign in and create teams. Note that `open` lets anyone who can reach your instance spend their own time on it, not your inference: providers belong to teams. |
| `SQUASH_ADMINS` | unset | GitHub logins, comma or space separated, who are always *instance admins*: they can open the **GitHub connection** page (`/instance/github`), which manages the App every team shares. The instance's first account is an instance admin without it; use this to add people, or to get back in when that account is gone. Case-insensitive; takes effect at restart. See [the GitHub App](github-app.md#managing-the-connection-after-setup). |
| `SQUASH_REVIEW_CONCURRENCY` | `2` | How many reviews run at the same time, 1 to 64. Reviews of [large PRs in parts](how-it-works.md#large-pull-requests) take at most all but one of these slots (one when this is 1 or 2), so ordinary reviews are never stuck behind them. Other background jobs (repository syncs, learning) have their own limit of 4 per kind. Each running review holds a checkout on disk and, with the subscription providers, a CLI process using a few hundred MB of memory. The usual limit is your provider's rate limit, not squash. |
| `SQUASH_REVIEW_LARGE_PRS` | `request` | When large PRs, ones squash would [review in parts](how-it-works.md#large-pull-requests), are reviewed. `request`: only when someone asks (`@squash review`, or **Review now** in squash); opening one, pushing to it or marking it ready posts a note on the PR instead, and nothing is sent to the model. `auto`: on automatic triggers too, like any other PR, up to `SQUASH_REVIEW_MAX_LINES`. Either way a push never restarts a review in parts that is already running. See [large PRs wait for a request](how-it-works.md#large-prs-wait-for-a-request). |
| `SQUASH_REVIEW_MAX_LINES_MANUAL` | `100000` | The review ceiling when someone asks explicitly (`@squash review`, or **Review now** in squash): the most changed lines, counted in files squash would review (lockfiles, generated, vendored and deleted files don't count), that one review takes on. Large PRs are reviewed in parts, each costing about one ordinary review, so this is a cap on inference cost, not on what squash can handle. Above it squash posts a note on the PR saying that a configured limit was hit and how big the PR is. Never lower than `SQUASH_REVIEW_MAX_LINES`, whatever you set. 100 to 10,000,000. |
| `SQUASH_REVIEW_MAX_LINES` | `40000` | The same ceiling for automatic reviews (PR opened, pushed, ready for review). It only matters with `SQUASH_REVIEW_LARGE_PRS=auto`: with the default, an automatic review is a single part (about 2,500 changed lines at most), far below it. 100 to 10,000,000. |
| `SQUASH_REVIEW_PART_CONCURRENCY` | `3` | How many parts of one large review run at the same time, 1 to 16. A rate limit drops a review to one part at a time on its own; the ChatGPT subscription always runs one at a time. With the subscription providers each running part is a CLI process, so the memory note under `SQUASH_REVIEW_CONCURRENCY` applies per part: up to `SQUASH_REVIEW_CONCURRENCY` × this many at once. |
| `SQUASH_LEARN_DELAY_SECONDS` | `60` | How long after a PR closes squash waits before learning rules from it (only when learned rules are on), so late reactions and resolved threads are counted. 0 to 86400. |
| `SQUASH_WORKER` | `on` | `on` runs the background job worker inside the server process. `off` disables it: webhooks are still received and jobs are queued, but nothing reviews them until a process with the worker on starts. squash has no separate worker process, so `off` is only useful for maintenance or debugging. |
| `SQUASH_ALLOW_PRIVATE_PROVIDER_URLS` | off | `1` lets OpenAI-compatible providers use loopback and private-network base URLs (127.0.0.1, 10.x, 192.168.x, 172.16-31.x, 100.64/10, IPv6 ULA), for a local Ollama or vLLM. Link-local and cloud metadata addresses (169.254.x, `fe80::`) are always refused. See [providers](providers.md#openai-compatible-endpoints-and-local-models). |
| `SQUASH_CLAUDE_BIN` | `claude` | The Claude Code CLI used by the Claude subscription provider: a name looked up on `PATH`, or an absolute path. The published images do not contain Claude Code; in a container, [`SQUASH_INSTALL_CLAUDE_CODE=1`](#container-image) installs it and sets this variable for you (a value you set yourself wins). |
| `SQUASH_CODEX_BIN` | `codex` | The Codex CLI used by the ChatGPT subscription provider: a name looked up on `PATH`, or an absolute path. The default container image includes it at `/usr/local/bin/codex`; the `-slim` image does not. |

## GitHub App

Leave these unset to set the App up on the setup page (create a new one, or enter an existing one's credentials); it stores the credentials encrypted in the database, and instance admins can update or remove them later on the GitHub connection page. If you set them, squash skips the setup page, they take precedence over a configuration saved there, and the credentials can only be changed here (the webhook address can still be fixed from the page). Starting with a different `GITHUB_APP_ID` than last time is treated as [switching Apps](github-app.md#updating-credentials-or-switching-to-a-different-app). They are used only when **all six** are set. [The GitHub App](github-app.md#creating-the-app-by-hand) explains where each value comes from.

| Variable | Default | Meaning |
| --- | --- | --- |
| `GITHUB_APP_ID` | unset | The App ID (a number) from the App's settings page. |
| `GITHUB_APP_SLUG` | unset | The App's slug: the last part of `https://github.com/apps/<slug>`. Also used as its display name. |
| `GITHUB_APP_CLIENT_ID` | unset | The App's OAuth client ID (`Iv23…`), used for "Sign in with GitHub". |
| `GITHUB_APP_CLIENT_SECRET` | unset | A client secret generated on the App's settings page. |
| `GITHUB_APP_PRIVATE_KEY` | unset | The App's private key, the contents of the downloaded `.pem` file. Real newlines and literal `\n` sequences both work, so it can sit on one line in `.env`: `GITHUB_APP_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\n…\n-----END RSA PRIVATE KEY-----\n"`. |
| `GITHUB_APP_WEBHOOK_SECRET` | unset | The webhook secret set on the App. Every delivery's signature is checked against it. |
| `GITHUB_URL` | `https://github.com` | Base URL of GitHub. Set it to your GitHub Enterprise Server address (for example `https://github.example.com`); the API is then `<GITHUB_URL>/api/v3`. Best effort; see [GitHub Enterprise Server](github-app.md#github-enterprise-server). |

## Process and paths

The container image sets these to fixed values (shown in the last column). Change them only when you run squash outside the image.

| Variable | Default | Meaning | In the image |
| --- | --- | --- | --- |
| `SQUASH_DATA_DIR` | `./data` (relative to the working directory) | Where squash keeps its state: `squash.db` (plus `squash.db-wal` and `squash.db-shm`), `repos/` (cached git clones), `work/` (temporary review checkouts) and `git-home/`. Must be on a local filesystem (not NFS or SMB), writable by squash, and used by one squash process only. | `/data` |
| `PORT` | `3000` | The HTTP port. Also part of the default `SQUASH_URL`. | `3000` |
| `HOST` | `0.0.0.0` | The address the production server binds to. Set `127.0.0.1` to accept only local connections (outside a container), or `::` for IPv6. | `0.0.0.0` |
| `SQUASH_MIGRATIONS_DIR` | `./drizzle` (relative to the working directory) | Where the SQL migrations live. They are applied automatically at start-up. | `/app/drizzle` |
| `NODE_ENV` | `development` | `production`, `development` or `test`. A built server (`bun run build`) always behaves as production, whatever this says: `SQUASH_SECRET` is required and dev login is disabled. | `production` |
| `TMPDIR` | system default (`/tmp`) | Temporary directories for each Claude Code or Codex run (a private HOME, deleted afterwards). | `/tmp` |

## Container image

Read by the image's entrypoint before squash starts, not by squash itself. They have no effect outside the container image.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SQUASH_INSTALL_CLAUDE_CODE` | off | `1` installs the Claude Code CLI, which the Claude subscription provider needs and which the published images don't contain (it is Anthropic's proprietary software). At start, before the server, the container downloads the official CLI from Anthropic (`downloads.claude.ai`), checks the release manifest's signature against Anthropic's release key and the binary's SHA-256 against that manifest, and installs it to `/data/claude-code/<version>/claude`, then points `SQUASH_CLAUDE_BIN` at it. It is downloaded once per version and reused after restarts (about 400 MB on the data volume). If anything fails, the log says what and squash starts anyway; only the Claude subscription provider is affected. Needs HTTPS access to `downloads.claude.ai`. See [using a Claude subscription](self-hosting.md#using-a-claude-subscription). |
| `SQUASH_CLAUDE_CODE_VERSION` | the version pinned in the image | Install this Claude Code version (for example `2.1.332`) instead. Must be 2.1.89 or later (earlier releases have no signed manifest). Only for when you need a newer CLI before a squash release pins one: squash is tested with the pinned version. Changing it downloads that version and removes the previous one. |

## Development only

| Variable | Default | Meaning |
| --- | --- | --- |
| `SQUASH_DEV_AUTH` | off | `1` enables `GET /api/auth/dev-login?login=<github login>`, which signs in as any user without GitHub. It also allows the `mock` provider. Ignored (with a warning in the log) in production and in any built server. |

## Docker Compose only

`docker-compose.yml` reads these from the same `.env` file. squash itself ignores them.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SQUASH_IMAGE` | `ghcr.io/logikaljay/squash:latest` | The image to run, and the name `docker compose up --build` gives a local build. Pin a release in production, for example `ghcr.io/logikaljay/squash:1.2.3`, or `…:1.2.3-slim` for the image without the Codex CLI. |
| `SQUASH_HOST_PORT` | `3000` | The host port squash is published on, for a reverse proxy on the same host. It is bound to `127.0.0.1` only. |
| `SQUASH_BUILD_INCLUDE_CODEX` | `true` | Local builds only: include the Codex CLI. |
| `SQUASH_BUILD_INCLUDE_CLAUDE_CODE` | `false` | Local builds only: bake Claude Code into the image you build. For your own use only; never push such an image to a registry anyone else can pull from. `SQUASH_INSTALL_CLAUDE_CODE=1` is usually simpler. |
