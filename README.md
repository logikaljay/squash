<div align="center">
  <img src="public/icon-tile.svg" width="72" height="72" alt="The squash logo: a squash ball with two yellow dots">
  <h1>squash</h1>
  <p><strong>A worse bugbot.</strong><br>Self-hosted AI code review for GitHub pull requests. Your models, your server, your bill.</p>
</div>

squash reads your pull requests and comments only where it thinks something is actually broken. It is an open-source, self-hosted stand-in for Cursor's Bugbot, built on one opinion: the expensive part of AI code review is the model, and you already pay for one.

Plug in an Anthropic or OpenAI key, OpenRouter, the Ollama box under your desk, or the Claude or ChatGPT subscription you already have. squash brings the rest: the GitHub App, a read-only checkout for the reviewer to dig through, a prompt that would rather say nothing than say something wrong, and a dashboard that keeps score of how many of its comments were worth reading.

Is it worse than Bugbot? Almost certainly. Bugbot has a company behind it, in-house models, compliance badges and quotes from Sentry and Discord. squash has a SQLite file and your API key. But the SQLite file is on your server, the key is yours, and the only invoice comes from your model provider. There are no seats.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/overview-dark.png">
  <img src="docs/screenshots/overview.png" alt="The squash overview: pull requests reviewed, findings by severity, resolution rate and trends for a team">
</picture>

## Why you might want it

- **Bring your own inference.** Anthropic, OpenAI, OpenRouter, anything that speaks the OpenAI API (Ollama, vLLM, LM Studio, LiteLLM), or a Claude or ChatGPT subscription through the vendors' own CLIs. Pick a default model for the team and override it per organisation or per repository, so the payments service gets the big model and the docs site gets the cheap one.
- **Your code goes where you send it.** squash runs on your machine, with no telemetry and no account with us. PR content goes to the model provider you chose and nowhere else. If that's a local model, it doesn't leave the building.
- **It never runs your code.** The reviewer gets a read-only checkout and three tools: read a file, list a directory, grep. No builds, no installs, no `postinstall` surprises.
- **Your Bugbot rules keep working.** squash reads your existing `.cursor/BUGBOT.md` files, nested ones included, so you can run both side by side and compare notes.
- **It's open source.** MIT. If a comment annoys you, the prompt is in [`src/server/review/prompt.ts`](src/server/review/prompt.ts) and you're allowed to have opinions about it.

## What it does

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/review-dark.png">
  <img src="docs/screenshots/review.png" alt="A review in squash: the summary and risk score for a pull request, and each finding with its severity, explanation, suggested change and whether it was resolved">
</picture>

- **Reviews that try to stay quiet.** The reviewer is told to report real, verifiable defects the change introduces, to read the callers before it accuses anyone, and that zero findings is a perfectly good answer. Style nits, praise and "consider adding a test" are off the menu. Low-confidence findings are dropped before they reach GitHub, and a review posts at most eight. Find nothing, post nothing: the check just says "No issues found".
- **Comments you can act on.** Each finding has a severity (critical, high, medium, low), an explanation that names the input that breaks it and, when the fix is an exact replacement for the lines in question, a one-click `suggestion` block.
- **A summary, a risk score and a check.** One summary comment per PR with a 1–10 risk score, edited in place rather than reposted. A `squash` check run on every reviewed commit.
- **Incremental reviews.** On a new push squash reviews what changed since its last review, not the whole PR again, and it doesn't repeat itself.
- **Large PRs, when you ask.** A PR too big for one pass is reviewed in parts and combined into one review, but only when someone comments `@squash review`: pushing to a large work-in-progress branch doesn't re-review it every time. Once a large review is running, a push doesn't restart it.
- **It keeps score.** A finding counts as resolved when a later push fixes it (squash says so and resolves the thread) or when a person resolves the thread. A 👎 dismisses it. The resolution rate is worked out over merged PRs, with dismissed and ignored findings counted against squash: the honest way to find out whether your model is any good. [How it's counted](docs/how-it-works.md#the-numbers-on-the-overview).
- **Rules, three ways.** Write them in the UI for a team, organisation or repository, with optional path globs. Commit `.squash/rules.md` files (or keep your `.cursor/BUGBOT.md` ones). Or tell it from a PR: `@squash remember we store money as integer cents`.
- **Rules it learns, if you let it.** Turn on suggested rules and squash proposes new ones from PR feedback when a PR closes. They do nothing until an admin accepts them, because PR comments are written by the internet.
- **Settings in layers.** Team defaults, organisation overrides, repository overrides: review on every push, once per PR, or only when someone comments `@squash review`; review drafts or not; summary, risk score, incremental reviews, rule suggestions and the model.
- **Teams.** Sign in with GitHub, invite people by GitHub login, give them a role (owner, admin, member), and connect as many GitHub organisations to a team as you like.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/settings-dark.png">
  <img src="docs/screenshots/settings.png" alt="Layered settings: a repository inheriting its trigger mode from the team and overriding its model">
</picture>

## Quick start

You need Docker, a domain name pointing at your server with ports 80 and 443 open, and a GitHub account that can create Apps for your organisation.

```sh
git clone https://github.com/logikaljay/squash && cd squash

cat > .env <<EOF
SQUASH_URL=https://squash.example.com
SQUASH_SECRET=$(openssl rand -hex 32)
EOF

docker compose --profile caddy up -d --build
docker compose logs squash | grep '/setup?token='
```

The `caddy` profile puts Caddy in front of squash with automatic HTTPS for your `SQUASH_URL`. Without it, squash listens on `127.0.0.1:3000` only, which is right for your own reverse proxy and invisible to everyone else, GitHub included. Either way, GitHub has to be able to reach `SQUASH_URL`, or no webhook ever arrives. Once a release image is on `ghcr.io`, you can skip the clone: download [`docker-compose.yml`](docker-compose.yml) on its own and leave off `--build`.

Two settings matter:

- `SQUASH_URL` is the public address of your instance. GitHub sends webhooks to it and sends people back to it after sign-in.
- `SQUASH_SECRET` encrypts every API key and token squash stores. Keep a copy somewhere safe. Lose it, and your stored keys become modern art.

Then:

1. Open the `/setup?token=…` link from the log and choose **Create a new GitHub App** (squash sets one up for you in two clicks) or **Use an existing GitHub App** (paste the credentials of one you already have; squash checks them with GitHub). Each start prints a new token, and the link stops working once the App is configured.
2. Sign in with GitHub in the same browser. Only the person holding that one-time token can create the instance's first account, so a stranger who finds your server first can't claim it. (Restarted in between? The log prints a first sign-in link instead.) Everyone after you needs an invite.
3. Create a team and connect your organisation, which installs the App.
4. Add a provider under **Settings → Models** and choose the team's default model.
5. Watch a repository (nothing is watched until you say so). Open a pull request. Look for the `squash` check.

Trying it on a laptop? GitHub can't deliver webhooks to `localhost`. Use `SQUASH_URL=http://localhost:3000`, leave out the `caddy` profile, give the setup page a webhook proxy URL such as a [smee.io](https://smee.io) channel, and forward it with `npx smee-client --url https://smee.io/<channel> --target http://localhost:3000/api/webhooks/github`.

Kubernetes, reverse proxies, image tags, backups, upgrades and every environment variable: [self-hosting](docs/self-hosting.md) and [configuration](docs/configuration.md).

## squash vs. Bugbot

Here is the comparison, unflattering rows included.

| | Cursor Bugbot | squash |
| --- | --- | --- |
| Who runs it | Cursor, as a hosted service | You, in one container |
| Models | "A combination of frontier and in-house models", chosen by Cursor | Whichever you connect: Anthropic, OpenAI, OpenRouter, any OpenAI-compatible endpoint, or your Claude or ChatGPT subscription |
| Price | Usage-based; Cursor quotes an average of roughly $1.00–$1.50 per review | Free (MIT). You pay your model provider and your hosting |
| Where your PRs are processed | Cursor's service | Your server, plus the model provider you picked (or nobody, with a local model) |
| Code hosts | GitHub and other platforms | GitHub only |
| Published track record | "70%+ of flags get resolved before merge" | None yet. It measures its own resolution rate, so you'll find out together |
| Compliance | SOC 2 and ISO badges | A SQLite file you can `chmod` |
| Customer quotes | From Sentry, Rippling, Discord and others | This README, which is biased |
| Rules | Rules files and learned rules | Rules in the UI, `.squash/rules.md`, your existing `.cursor/BUGBOT.md`, and learned rules that wait for a human |
| Setup | Nothing to host | `docker compose up`, then the setup page makes the GitHub App (or connects yours) |
| Support | A company | GitHub issues and goodwill |

If you want a vendor to own the problem, Bugbot is a good product and you should use it. If you want to own the problem, read on.

## A word about subscriptions

The Claude and ChatGPT subscription providers run the vendors' official command-line tools (`claude` and `codex`) on your squash server, signed in with your own token. That is meant for running squash for yourself and your own team. If you run squash for other people, use API keys and read the vendor's terms first: a subscription is licensed to you, not to everyone whose pull requests you review.

squash runs both CLIs with their own shell, file and web tools switched off and a throwaway home directory. They read the checkout only through squash's own read-only file tools, the same ones the API providers get, and squash checks each run's report and throws the result away if anything else turned up.

squash's images include `codex` but not Claude Code: Claude Code is proprietary, and a public image can't redistribute it. Set `SQUASH_INSTALL_CLAUDE_CODE=1` and the container downloads the official CLI from Anthropic when it starts, or build your own image with `--build-arg INCLUDE_CLAUDE_CODE=true`. The `-slim` images have neither CLI, and API keys, OpenRouter and OpenAI-compatible endpoints don't need one. Wondering whether your subscription works before you wire it up? [`scripts/try-engine.ts`](scripts/try-engine.ts) asks it one small question with your own token. Details in [providers](docs/providers.md).

## What it won't do

Some of this is "not yet" and some of it is "not ever". Better you hear it here than from a pull request.

- **It won't block your merge.** The `squash` check never concludes as a failure, and a review that fails ends as neutral. squash is a strongly worded suggestion, not a gate.
- **It won't fix things for you.** No autofix, no commits pushed to your branch. It can hand you a `suggestion` block; clicking it is your job.
- **It only speaks GitHub.** GitHub.com, and GitHub Enterprise Server on a best-effort basis. No GitLab, no Bitbucket.
- **There's no hosted version.** You run it. That's the point, and also the cost.
- **It runs as one process.** One container, one SQLite file, one replica. It is not highly available, and it will not pretend to be.
- **It won't review a large PR on every push.** A PR too big for one pass (more than about 2,500 changed lines) is reviewed in parts (a 238-file, 34,000-line feature branch is about fifteen of them), and each part costs about one ordinary review. So squash reviews large PRs only when someone comments `@squash review`; opening one or pushing to it gets a note saying so, not a review. Asking again later reviews only what changed since. Operators who want the old behaviour set `SQUASH_REVIEW_LARGE_PRS=auto`. See [large pull requests](docs/how-it-works.md#large-pull-requests).
- **It won't restart a large review because you pushed.** A review in parts that is running finishes on the commit it started with and says plainly which commit that was; the newer commits wait for the next `@squash review`.
- **It won't review a PR of unlimited size.** Above a ceiling you set, 100,000 changed lines by default when someone asks, squash posts a note instead. Lockfiles, generated, vendored and deleted files don't count.
- **It won't spend your budget on strangers.** On a public repository, automatic reviews only run for PRs from owners, members and collaborators. Anyone else's PR waits for a maintainer to comment `@squash review`.
- **It can't always tell you what a review cost.** It records tokens for every review, but a dollar figure only when the provider reports one, which today means OpenRouter.

## Rules, briefly

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/rules-dark.png">
  <img src="docs/screenshots/rules.png" alt="Rule suggestions in squash: rules proposed from pull request feedback, each with the evidence behind it, waiting for an admin to accept, edit or dismiss">
</picture>

```markdown
<!-- .squash/rules.md, or services/api/.squash/rules.md for that directory only -->
# API conventions

- Every handler validates its input with the shared zod schema before touching the database.
- Money is stored as integer cents. Flag any float arithmetic on amounts.
```

A rule file applies to the directory it sits in and everything below it, so one in `services/api/` only speaks up when `services/api/` changes. More on writing rules that actually change what the reviewer says: [rules](docs/rules.md).

## PR commands

Comment on a pull request:

| Command | What happens |
| --- | --- |
| `@squash review` | Reviews the current head now, whatever the trigger mode, even on a draft or a PR from an outside contributor |
| `@squash remember <fact>` | Saves the fact as a rule for this repository and replies with what it stored |

Only repository owners, organisation members and collaborators can use them, so a drive-by commenter can't spend your inference budget or teach squash bad habits. And a PR comment can't overrule an admin: `@squash remember` refuses to bring back a rule an admin has switched off.

## Documentation

- [How it works](docs/how-it-works.md): what happens between a push and a comment, every setting, why a PR was skipped, and how the numbers are counted
- [Providers](docs/providers.md): connecting models, local models, subscriptions, costs
- [Rules](docs/rules.md): writing rules, rule files, migrating from Bugbot, learned rules
- [The GitHub App](docs/github-app.md): permissions, creating it by hand, GitHub Enterprise Server
- [Self-hosting](docs/self-hosting.md) and [configuration](docs/configuration.md): images, Compose, Kubernetes, backups, every environment variable
- [FAQ](docs/faq.md): the questions a sceptical engineer asks, answered
- [Architecture](docs/architecture.md): for contributors

## Built with

Bun, SQLite, TanStack Start, Tailwind and shadcn/ui. One process does everything: web app, webhook receiver and a job queue that lives in the same SQLite file. There's no Redis to babysit.

## Contributing

Bug reports, fixes and strong opinions about the prompt are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md); `bun run e2e` runs the whole product against a fake GitHub and a fake model, so you can break things without breaking anyone's pull requests. Found a security issue? Please report it privately: see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Do what you like with it. If you make it better than Bugbot, we'll need a new tagline.
