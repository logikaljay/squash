<div align="center">
  <img src="public/icon-tile.svg" width="72" height="72" alt="The squash logo: a squash ball with two yellow dots">
  <h1>squash</h1>
  <p><strong>A worse bugbot.</strong><br>Self-hosted AI code review for GitHub pull requests. Your models, your server, your bill.</p>
</div>

squash reads your pull requests and comments only where it thinks something is actually broken. It is an open-source stand-in for Cursor's Bugbot, built on one opinion: the expensive part of AI code review is the model, and you already pay for one.

Is it worse than Bugbot? Almost certainly. Bugbot has a company, in-house models and compliance badges. squash has a SQLite file and your API key. But the file is on your server, the key is yours, and there are no seats.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/overview-dark.png">
  <img src="docs/screenshots/overview.png" alt="The squash overview: pull requests reviewed, findings by severity, resolution rate and trends for a team">
</picture>

## What you get

- **Your own model.** Anthropic, OpenAI, OpenRouter, anything OpenAI-compatible (Ollama, vLLM), or your Claude or ChatGPT subscription ([fine print](docs/providers.md)). Set a default, then override it per organisation or repository.
- **Quiet reviews.** Real defects only, each with a severity and, where it fits, a one-click suggestion. No nits, no praise. Nothing found, nothing posted.
- **Your code stays put.** It goes to the provider you chose and nowhere else. squash never runs it: the reviewer gets a read-only checkout and three tools.
- **A scoreboard.** squash tracks how many of its findings were fixed before merge, so you find out whether your model is any good.
- **Rules.** Write them in the UI, commit `.squash/rules.md`, or comment `@squash remember …` on a pull request. Your `.cursor/BUGBOT.md` files work as they are.
- **Settings in layers.** Team defaults, overridden per organisation, overridden per repository: review every push, once per pull request, or only on `@squash review`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/review-dark.png">
  <img src="docs/screenshots/review.png" alt="A review in squash: the summary and risk score for a pull request, and each finding with its severity, explanation, suggested change and whether it was resolved">
</picture>

## Quick start

You need Docker, a domain pointing at your server, and a GitHub account that can create Apps.

```sh
git clone https://github.com/logikaljay/squash && cd squash

cat > .env <<EOF
SQUASH_URL=https://squash.example.com
SQUASH_SECRET=$(openssl rand -hex 32)
EOF

docker compose --profile caddy up -d --build
docker compose logs squash | grep '/setup?token='
```

Open the link it prints, let squash create its GitHub App, add a model and watch a repository. Keep a copy of `SQUASH_SECRET`: it encrypts every key squash stores, and without it they become modern art.

Laptops, Kubernetes, your own reverse proxy and backups are in [self-hosting](docs/self-hosting.md).

## squash vs. Bugbot

| | Cursor Bugbot | squash |
| --- | --- | --- |
| Who runs it | Cursor | You, in one container |
| Models | Chosen by Cursor | Whichever you connect |
| Price | Usage-based, roughly $1.00–$1.50 per review | Free (MIT). You pay your model provider |
| Code hosts | GitHub and others | GitHub only |
| Compliance | SOC 2 and ISO badges | A SQLite file you can `chmod` |
| Support | A company | GitHub issues and goodwill |

If you want a vendor to own the problem, Bugbot is a good product and you should use it. If you want to own the problem, you're in the right place.

## What it won't do

- **Block your merge.** The check never fails. squash is a strongly worded suggestion, not a gate.
- **Fix things for you.** It offers the suggestion; clicking it is your job.
- **Review a huge pull request on every push.** Large ones wait until someone comments `@squash review`.
- **Scale out.** One container, one SQLite file. It is not highly available, and it will not pretend to be.

## Docs

[How it works](docs/how-it-works.md) · [Providers](docs/providers.md) · [Rules](docs/rules.md) · [The GitHub App](docs/github-app.md) · [Self-hosting](docs/self-hosting.md) · [Configuration](docs/configuration.md) · [FAQ](docs/faq.md) · [Architecture](docs/architecture.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## License

[MIT](LICENSE). If you make it better than Bugbot, we'll need a new tagline.
