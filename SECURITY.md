# Security policy

squash reads untrusted code, holds API keys and GitHub credentials, and posts on your pull requests. We take reports seriously.

## Reporting a vulnerability

Please **don't** open a public issue, pull request or discussion for a security problem.

Report it privately through GitHub: go to the repository's **Security** tab and choose **Report a vulnerability** ([direct link](https://github.com/logikaljay/squash/security/advisories/new)). That opens a private security advisory visible only to you and the maintainers.

Please include:

- what an attacker can do, and what they need first (a GitHub account, a PR on a watched repository, a squash login, a team role…),
- steps to reproduce, or a proof of concept,
- the version or commit, and the provider kind if it matters.

We'll acknowledge the report, keep you updated while we work on a fix, and credit you in the advisory unless you prefer otherwise. squash is maintained by volunteers, so please allow reasonable time before disclosing publicly; we'll agree a date with you.

## Supported versions

Security fixes go into the latest release. Please keep your instance up to date.

## Threat model, briefly

The full version is §12 of [`docs/architecture.md`](docs/architecture.md), with details in §8 and §9.

**Who we defend against:**

- anyone who can open a pull request on a watched repository (including, on public repositories, anyone on GitHub),
- anyone who can send HTTP requests to your squash instance,
- a signed-in user trying to see or change another team's data, or do more than their role allows.

**How:**

- **Webhooks** are authenticated by HMAC against the App's webhook secret, checked in constant time. Everything else needs a session cookie and the right team role. Server functions are also protected against cross-site requests.
- **Browser hardening.** squash sends its own security headers: a Content-Security-Policy with per-request nonces on pages, `X-Frame-Options: DENY`, `Referrer-Policy: same-origin`, and HSTS when `SQUASH_URL` is https. A reverse proxy should pass them through.
- **Tenancy.** Every query on team data is scoped by the team taken from the authenticated session. Users who aren't members of a team get "not found", so team names aren't revealed.
- **Secrets at rest** (provider credentials, the GitHub App's private key, users' GitHub tokens) are encrypted with AES-256-GCM using a key derived from `SQUASH_SECRET`. The UI can write them but never reads them back.
- **PR content is untrusted input to a model.** The reviewer can only read files inside its checkout (credential-looking files are refused), and can only produce review comments, so the impact of prompt injection is limited to a bad review. Content from the PR is fenced with unpredictable delimiters, and squash sanitises everything it posts.
- **The PR's code is never executed.** Git runs with hooks, filters, LFS, submodules and credential helpers disabled, and the installation token is passed only through the git process's environment.
- **Rules can't be hijacked.** For fork PRs, rule files are read from the base branch. Learned rules need an admin's approval. `@squash remember` can't bring back a rule an admin disabled or dismissed.
- **Strangers can't spend your budget.** PR commands are honoured only from repository owners, organisation members and collaborators, and on public repositories automatic reviews only run for PRs they opened.
- **Provider URLs** for OpenAI-compatible endpoints are checked against private, link-local and metadata addresses, unless you explicitly allow private networks.

**Known limits:**

- The **subscription providers** run the vendors' CLIs (`claude`, `codex`) on your server as the squash user. Their built-in shell and file tools are switched off, and they read the checkout only through squash's own read-only file tools (a small MCP server started for each run, with the same confinement as the API providers). But the CLIs are switched off through their own flags and settings, not held in an operating-system sandbox. A CLI bug that brought a built-in tool back could read whatever the squash process can read: the SQLite database (credentials in it are encrypted) and, on Linux, `SQUASH_SECRET` through the process environment if passed as an environment variable. squash checks each run's report and discards the result if any other tool was offered or used, but that cannot undo a read. Run squash as a dedicated user or container, and prefer API-key providers for repositories that accept PRs from strangers.
- The provider URL check can be raced by DNS rebinding between the check and the connection.
- The subscription CLIs talk to their vendors over the network; their web tools are disabled.
- A model can still be talked into missing a bug. squash is a reviewer, not a security gate, and its check never blocks a merge.

**Operator responsibilities:**

- Use a strong, unique `SQUASH_SECRET` (at least 32 characters) and keep it out of version control. Losing it makes stored credentials unreadable; leaking it exposes them.
- Serve squash over HTTPS so session cookies are `Secure`.
- Keep the data volume private: it holds the database and cached clones of your repositories.
- Use API keys, not subscriptions, if you run squash for people outside your own team, and read your vendor's terms.
- Keep the server log private until setup is done. With the default `SQUASH_SIGNUPS=invite`, the setup link and the first account both need a one-time token that squash prints there: the browser that finishes the setup wizard may create the first account, and if squash restarts before anyone has signed in, it prints a first sign-in link instead. After that, everyone needs an invite. With `SQUASH_SIGNUPS=open`, anyone with a GitHub account who can reach your instance can sign in.

## Out of scope

- Findings that require an attacker who already has the server's `SQUASH_SECRET`, shell access to the host, or an owner role in the team concerned.
- Bad or missed review findings, on their own. Report those as normal issues, unless the model can be made to do something beyond posting a review.
- Vulnerabilities in GitHub, the model providers or their CLIs. Report those to the vendor; tell us if squash should defend against them.
