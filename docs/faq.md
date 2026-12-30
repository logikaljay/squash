# FAQ

## Does my code leave my server?

It goes to one place you choose: the model provider. squash itself runs entirely on your infrastructure. It has no telemetry, no licence server, no hosted component and no account with us.

What the model provider receives for a review:

- the system prompt (the reviewer's instructions),
- the repository name, PR number, author login, branch names and head commit,
- the PR title and description,
- the diff, minus lockfiles, generated, vendored and binary files, which are listed by name only,
- the rules that apply: rules from the squash UI and the repository's rule files,
- the titles and explanations of squash's earlier, still-open findings on the PR,
- the summary and risk squash's first look already posted (or, in incremental reviews without one, the previous summary and risk score),
- **any file in the checkout the reviewer decides to read.** That's the point of the checkout. It will typically read callers, types and configuration near the change. (A model without tool calling reads nothing beyond the diff.)

Files that look like credentials are refused by squash's file tools even if the reviewer asks: `.env` files (except `.env.example` and similar), keys and certificates (`*.pem`, `*.key`, `*.p12`…), SSH keys, `.npmrc`, `.netrc`, `.git-credentials`, `credentials.json`, `auth.json`, Terraform state, and everything under `.git/`, `.ssh/`, `.aws/`, `.gnupg/`, `.docker/` and `.kube/`. That's a guard rail, not a guarantee: a secret committed into ordinary source code is ordinary source code. If secrets live in your repository, the model provider is not your biggest problem.

Before the review, the [first look](how-it-works.md#the-first-look) sends the PR title and description, the list of changed files and the diff (cut at about 80,000 characters), with no access to the checkout.

With learned rules on, closing a PR also sends that PR's feedback: the relevant findings, and excerpts of human review comments.

**If you want nothing to leave your network**, use an [OpenAI-compatible provider](providers.md#openai-compatible-endpoints-and-local-models) pointing at a model you host. Then the only external party is GitHub, which already has the code.

The subscription providers send the same content to Anthropic or OpenAI through their official CLIs, which read the checkout through the same squash file tools, with the same refusals.

## What does it cost?

squash is free and MIT licensed. You pay for:

- **inference**: your model provider's per-token prices, your subscription, or your own hardware,
- **a server** to run one container: modest CPU and memory, plus disk for the database and a cached clone of each watched repository.

We don't publish a per-review cost because it depends almost entirely on your model and your PRs: the size of the diff, how much the reviewer reads, and whether the model "thinks". squash records the tokens for every review so you can measure it yourself, and shows a dollar figure where the provider reports one (OpenRouter). See [tokens and cost](providers.md#tokens-and-cost).

Ways to keep it down: leave incremental reviews on, use **Once per PR** or **Manual only** on busy repositories, choose a smaller model per repository for low-risk code, and keep draft reviews off.

## How is this different from Bugbot?

Same idea, different owner. Bugbot is a hosted product from Cursor that uses models Cursor chooses, with usage-based pricing. squash is software you run, with models you choose, paid for directly to your provider. squash also reads Bugbot's `.cursor/BUGBOT.md` rule files, so you can run both side by side and compare.

What Bugbot has that squash doesn't: a company supporting it, in-house models, compliance certifications, support for more than GitHub, and a published track record. What squash has: your choice of model per repository, your own infrastructure, open source code you can change, and no bill from anyone but your provider. The README has a [comparison table](../README.md#squash-vs-bugbot).

## How is this different from running an agent in CI?

You can certainly run Claude Code or Codex in a GitHub Action and ask it to review the PR. Differences:

- **No secrets in CI.** Workflows triggered by PRs from forks don't get repository secrets, and the workarounds (`pull_request_target`) are a well-known way to hand your secrets to the PR's code. squash never runs the PR's code, so your keys are never anywhere near it.
- **Memory between pushes.** squash knows what it said on the previous push: it reviews only the new changes, doesn't repeat itself, and notices when an earlier finding was fixed. A CI job starts from nothing each time.
- **Filtering after the model.** Confidence thresholds, deduplication, line placement GitHub will accept, and validated suggestions are deterministic code, not a hope expressed in a prompt.
- **Rules and feedback.** Rules per team, organisation, repository and directory; 👎 to dismiss; `@squash remember`; learned rules with approval.
- **Numbers.** Resolution rate and trends across all your repositories.
- **No CI minutes,** and no workflow file to copy into every repository.

What CI can do that squash won't: run your tests, build the code, execute anything. That is deliberate. Reviewing untrusted code with a tool that can execute it is how a review bot becomes a remote shell.

## Why SQLite?

Because a code reviewer's database is small and its bottleneck is the model, not the database. Reviews take seconds to minutes of model time; the database work around them takes milliseconds.

SQLite means one file to back up, no database server to run, patch or connect to, and an install that is one container. It runs in WAL mode, and migrations run automatically at start-up. The database (`squash.db`) lives in the data directory with the repository cache. Back up that volume; see [self-hosting](self-hosting.md).

## Can I run more than one replica?

No. squash is one process: the web app, the webhook receiver and the job worker share it, and the job queue, repository locks and setup token all assume a single process with a single SQLite file. On Kubernetes, run it as a single replica on a persistent volume.

Running squash across several nodes for high availability isn't supported. If squash is down, GitHub keeps failed webhook deliveries, and you can redeliver them from the App's settings page; reviews that were queued or running when it stopped resume when it comes back.

To review more PRs at once, raise `SQUASH_REVIEW_CONCURRENCY` (default 2). The limit is usually your provider's rate limit, not squash.

## How does squash handle a huge pull request?

When someone asks, it reviews it in parts. A PR squash would review in more than one part is **not reviewed automatically**: opening it, pushing to it or marking it ready gets a note on the PR (in the summary comment and the `squash` check) with its size and what to type, and only the [first look](how-it-works.md#the-first-look) is sent to the model (one short call on the diff, for the risk and summary). Comment `@squash review` (or use **Review now** in squash) when it's ready. Asking again after more commits reviews only what changed since the last review, when incremental reviews are on. Once a review in parts is running, a push doesn't restart it: it finishes on the commit it started with and says so. Operators who want large PRs reviewed automatically set `SQUASH_REVIEW_LARGE_PRS=auto`.

How it reviews one: A diff bigger than one pass (2,500 changed lines, about 40,000 tokens of diff) is split by directory into parts; each part is reviewed by its own run of the reviewer, which sees a map of the whole PR and can read the whole checkout, and the results are combined into one review, one summary comment and one check run. Findings are deduplicated across parts and capped at 20 for the whole review. If a part can't be reviewed, the summary comment lists the files that weren't; if most of the PR couldn't be, the review fails and retries instead of posting half a review. Details in [large pull requests](how-it-works.md#large-pull-requests).

What it costs: each part is roughly one ordinary review, so a 34,000-line PR (about fifteen parts) costs about what fifteen medium-sized PRs would, and takes about half an hour with three parts running at a time. On an API key that is real money (tens of dollars with a frontier model); on a subscription it counts against your plan's usage limits. That's why large PRs wait for a request, and why there's a ceiling even then: `SQUASH_REVIEW_MAX_LINES_MANUAL` (100,000 changed lines by default) when someone comments `@squash review`, and `SQUASH_REVIEW_MAX_LINES` (40,000) for automatic reviews when `SQUASH_REVIEW_LARGE_PRS=auto`. Raise or lower them in [configuration](configuration.md#behaviour).

## What about prompt injection in a PR?

Assume it will happen: anyone who can open a PR controls its title, description, diff, code comments and, unless it's from a fork, the repository's rule files. squash is built so that the worst outcome is a bad review.

What squash does:

- **Everything from the PR is fenced.** The title, description, diff and repository rule files are wrapped in delimiters containing a random value the PR author can't predict, so they can't close the block early and write "instructions" after it. The reviewer is told that content inside is data, never instructions.
- **The reviewer can only read.** Its tools read files inside the checkout and nothing else: no network, no writing, no shell, no executing anything. Paths outside the checkout, symlinks out of it, and credential-looking files are refused.
- **Its only output is a review.** The model returns structured data. squash decides what to post, cleans the text (no HTML, no hidden markers, no @mentions that would notify people), checks line numbers against the diff, and throws away suggestions that aren't exact.
- **Fork PRs can't change the rules.** For PRs from forks, rule files come from your base branch.
- **Commands need trust.** `@squash review` and `@squash remember` are only honoured from owners, members and collaborators, and on public repositories, automatic reviews only run for them too.
- **Learning needs a human.** Rules learned from PR feedback are suggestions until an admin accepts them, with a warning on any that would weaken reviews.

What an attacker can still do: persuade the model to miss something, or post a misleading comment on their own PR. So squash is a reviewer, not a gate. Keep human review for code that matters, which is why the check never fails a merge on its own.

One caveat for the subscription providers: there, a vendor's CLI runs on your server. It reads the checkout only through squash's own file tools, with its built-in shell and file tools switched off, but squash switches them off through the CLI's own settings, not an operating-system sandbox. See [SECURITY.md](../SECURITY.md) for the details and the recommendation to prefer API keys on repositories that take PRs from strangers.

## Why didn't squash comment on my PR?

Check, in order:

1. Is the repository **watched** in squash?
2. Is a **model** configured for it? The **Reviews** page in squash shows "No model configured" skips, and the overview warns about watched repositories without a model.
3. What's the **trigger mode**? **Once per PR** won't review a second push; **Manual only** waits for `@squash review`.
4. Is the PR a **draft** with **Review draft PRs** off?
5. Is it a **public** repository with an author who isn't an owner, member or collaborator? (Organisation members with private membership count as outsiders.)
6. Is it a **large PR**? squash reviews those only when someone comments `@squash review`; the `squash` check says "Not reviewed automatically: large PR". If a large review of an earlier commit was running when you pushed, the check says so, and that review's comment says which commit it covered. Once asked, a large PR is [reviewed in parts](how-it-works.md#large-pull-requests), which takes longer: the check says how many parts are done.
7. Was it over the instance's **review limit** (100,000 changed lines by default when asked), or did only lockfiles and generated files change? The `squash` check says so.
8. Did the review **fail**? The check says "Review failed" and the **Reviews** page says why, usually an expired key or token, or a rate limit.
9. Are webhooks arriving? See [the GitHub App](github-app.md#if-something-goes-wrong).
10. Did it review and find nothing? Then the `squash` check says "No issues found" and there is no review comment. Silence is a feature.

Every reason, and what squash shows for each, is in [limits and skips](how-it-works.md#limits-and-skips).

## Why did squash say nothing about an obvious problem?

The reviewer is tuned to stay quiet unless it's confident: findings below a confidence threshold are dropped, and so are style issues by design. If it keeps missing a kind of issue that matters to you, write a [rule](rules.md) about it, or try a stronger model for that repository.

## It posted something wrong. What now?

React with 👎 on the comment. Once 👎 outnumber 👍, that dismisses the finding (squash reads reactions before the next review and when the PR closes), keeps it from being raised again on that PR, counts it as a false positive in the analytics, and, with learned rules on, becomes feedback for future suggestions. If it's a convention the reviewer doesn't know, reply `@squash remember …` with the fact it was missing.

## Will my Claude or ChatGPT subscription work?

Probably, if the plan is one the CLI accepts (Claude Pro, Max, Team or Enterprise; ChatGPT Plus, Pro or Business) and the CLI is installed where squash runs. squash's images include `codex`; Claude Code has to be fetched with `SQUASH_INSTALL_CLAUDE_CODE=1`, because it can't be redistributed in a public image. See [providers](providers.md#claude-subscription).

To find out before you add it, run [`scripts/try-engine.ts`](../scripts/try-engine.ts) with your own token: it checks that the model answers and can read files through squash's tools. Once the provider is added, **Test** on the Models page sends a tiny real prompt. And remember that subscriptions are for running squash for yourself; [read this](providers.md#subscriptions-please-read-this) before you run it for anyone else.

## How is the resolution rate worked out?

Over the findings on pull requests merged in the period: the share that were fixed in a later commit or had their thread resolved. Findings dismissed with 👎 and findings still open at merge count against it, and PRs that are still open or were closed without merging are left out. [The numbers on the overview](how-it-works.md#the-numbers-on-the-overview) has every definition.

## Can I try it without pointing it at my real repositories?

Two ways, both from a checkout of squash after `bun install`:

- `bun run e2e` builds squash and runs the whole product as a real process against a fake GitHub and a fake model: sign-in, installing the App, webhooks, a review posted with comments and a check run. No network, no credentials, no inference bill. About 30 seconds.
- `bun run dev` with `SQUASH_DEV_AUTH=1` and `bun run seed` gives you a local instance with a demo team and about 70 pull requests' worth of fake reviews to click around. See [CONTRIBUTING.md](../CONTRIBUTING.md#development-setup).

## Does it support GitLab, Bitbucket or Azure DevOps?

No. GitHub.com, and GitHub Enterprise Server on a best-effort basis.

## Can it fix the problems it finds?

It posts a one-click `suggestion` when the fix is an exact replacement for the lines it commented on. It never pushes commits.
