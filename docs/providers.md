# Providers and models

squash doesn't come with a model. You connect one or more **providers** to a team (an API key, an endpoint or a subscription), then choose which provider and model reviews each repository.

## The kinds of provider

| Provider | You need | Billed as | Explores the repository |
| --- | --- | --- | --- |
| Anthropic | An Anthropic API key | Per token, by Anthropic | Yes |
| OpenAI | An OpenAI API key | Per token, by OpenAI | Yes |
| OpenRouter | An OpenRouter API key | Per token, by OpenRouter. squash shows the cost of each review | Yes, with a model that supports tool calling |
| OpenAI-compatible | The endpoint's base URL, and a key if it needs one | Whatever your endpoint charges, if anything | Yes, if the model supports tool calling |
| Claude subscription | A Claude Pro, Max, Team or Enterprise plan, and the `claude` CLI on the squash server (not in squash's images unless you ask for it; see [below](#claude-subscription)) | Your subscription's usage limits | Yes, through squash's own file tools |
| ChatGPT subscription | A ChatGPT Plus, Pro or Business plan, and the `codex` CLI on the squash server (in squash's default images) | Your subscription's usage limits | Yes, through squash's own file tools |

"Explores the repository" means the reviewer can open other files in the PR's checkout to check a suspicion: read the caller, find the type, look at the config. Every provider that explores does it through the same three read-only tools (read a file, list a directory, grep), confined to the checkout, with the same limits. Reviews are noticeably better when it can. Without that, the reviewer works from the diff alone and is told to be conservative (see [models without tool calling](#models-without-tool-calling)).

API keys, OpenRouter and OpenAI-compatible endpoints need nothing installed on the squash server. Only the two subscription providers need a CLI.

## Adding a provider

Providers belong to a team. Team admins add them under **Settings → Models**:

1. Choose the kind and give it a label (for example "Anthropic – prod key").
2. Paste the credentials. squash encrypts them with a key derived from `SQUASH_SECRET` before storing them. They're write-only from then on: the UI shows a masked hint such as `sk-ant-…4f2a`, never the key.
3. Use **Test** to check it. squash tells you which part failed: a bad key, no access to the model, a host it can't reach, or a CLI that isn't installed.

You can add as many providers as you like, for instance an API key for production repositories and a local model for experiments.

### Anthropic

Create an API key in the Claude Console (`platform.claude.com`, **Settings → API keys**). squash lists the models your key can use. On recent Claude models it turns on adaptive thinking at high effort, which uses more tokens and gives better reviews.

### OpenAI

Create an API key at `platform.openai.com/api-keys`. squash lists the models your key can use.

### OpenRouter

Create a key at `openrouter.ai/keys`. One key gives you models from many vendors. Choose a model that supports tool calling, or the reviewer can't explore the repository (see [models without tool calling](#models-without-tool-calling)). OpenRouter reports what each request cost, so squash can show a real dollar figure per review.

### OpenAI-compatible endpoints and local models

Anything that implements the OpenAI Chat Completions API works: Ollama, vLLM, LM Studio, LiteLLM, or a company gateway. Enter the base URL, the one that ends in `/v1`:

| Server | Base URL |
| --- | --- |
| Ollama | `http://<host>:11434/v1` |
| vLLM | `http://<host>:8000/v1` |

The API key is optional; leave it empty if the endpoint doesn't need one.

**Endpoints on your own network.** To protect against server-side request forgery, squash refuses base URLs that resolve to localhost or a private network unless the server is started with:

```sh
SQUASH_ALLOW_PRIVATE_PROVIDER_URLS=1
```

That covers loopback, private ranges (10.x, 172.16–31.x, 192.168.x), carrier-grade NAT (100.64.x, so Tailscale works) and IPv6 unique local addresses. Link-local and cloud metadata addresses are always refused. The address is checked when you save the provider and again before every request, and redirects aren't followed.

If squash runs in Docker and Ollama runs on the host, `localhost` inside the container is the container. Use the host's address instead (with Docker Desktop, `http://host.docker.internal:11434/v1`), and set the variable above.

If you change a provider's base URL, squash asks for the API key again, so a stored key can't be redirected to a different server.

### Models without tool calling

This applies to the providers that speak the OpenAI API: in practice, OpenAI-compatible endpoints and some OpenRouter models. squash first asks for a review with tools. If the endpoint or model rejects tools, it retries in a mode without them: the expected answer format goes into the prompt, and the model reviews from the diff alone. squash remembers that choice for that endpoint and model.

The reviewer's instructions change to match. A model without tools is never told to explore a checkout it can't see; it is told it has only the diff, to report only defects the diff itself demonstrates, and to leave out anything that depends on callers, types or configuration it can't see. Expect fewer findings. Reviews still work, but they're less informed. Small local models are the usual case.

### Claude subscription

This runs the official `claude` CLI (Claude Code) on the squash server, signed in with a token from your subscription.

1. Make sure the `claude` CLI is available to squash. Claude Code is proprietary, so squash's published images can't include it. Pick one:
   - **In a container**, set `SQUASH_INSTALL_CLAUDE_CODE=1`. When the container starts, it downloads the official CLI from Anthropic, checks it against Anthropic's release signature, and installs it into the data volume, where it is reused on later starts. If that fails, squash starts anyway and **Test** reports the missing CLI. It installs the version that image was built and tested with; set `SQUASH_CLAUDE_CODE_VERSION` to choose another.
   - **Build your own image** with `docker build --build-arg INCLUDE_CLAUDE_CODE=true .`, for hosts that can't download at start-up. Don't push that image to a public registry: it contains Claude Code.
   - **Outside a container**, install Claude Code where squash runs, so that `claude` is on the server's `PATH`, or set `SQUASH_CLAUDE_BIN` to its absolute path.

   [Self-hosting](self-hosting.md) and [configuration](configuration.md) have the details for each.
2. On any machine where you have Claude Code, run `claude setup-token`, approve in the browser, and copy the token it prints (it starts `sk-ant-oat01-`; it is valid for a year).
3. Add a **Claude subscription** provider and paste the token.

Models are chosen by alias: `opus`, `sonnet`, `haiku`, `fable`. You can type any model id the CLI accepts.

How squash runs it: in the PR's checkout, with a temporary home directory that is deleted afterwards, and a clean environment (none of squash's own settings or secrets are passed on). All of Claude Code's built-in tools are switched off: no shell, no file reading or editing of its own, no web access. It reads the checkout only through squash's own read-only file tools, served to it by a small MCP server that squash starts for the run, with the same confinement and limits as the API providers. Hooks, slash commands, the repository's own `CLAUDE.md` and `.claude/` settings, and any MCP servers the repository configures are all disabled. After each run squash checks that the CLI offered exactly squash's tools and nothing else; if not, the result is thrown away and the review fails with a configuration error rather than posting anything.

**Test** sends a tiny real prompt, which uses a little of your quota.

### ChatGPT subscription

This runs the official `codex` CLI on the squash server, signed in with your ChatGPT account.

1. Make sure the `codex` CLI is available to squash. squash's default images include it (the `-slim` images don't). Otherwise install the Codex CLI where squash runs, so that `codex` is on the server's `PATH`, or set `SQUASH_CODEX_BIN` to its absolute path.
2. On any machine, run `codex login` and choose **Sign in with ChatGPT**.
3. Add a **ChatGPT subscription** provider and paste the whole contents of `~/.codex/auth.json`.

squash stores the login and keeps it refreshed: when Codex renews its token, squash saves the new one. Don't keep using the same `auth.json` elsewhere after pasting it: squash expects to be the only thing refreshing that login. Reviews for one ChatGPT provider run one at a time.

**Codex never gets a shell.** Codex's built-in way to read files is its shell, and its read-only sandbox still lets commands read the whole disk, including squash's own database. So squash switches the shell off entirely. Codex reads the PR's checkout only through squash's own read-only file tools, served by the same small MCP server as for Claude, with the same confinement and limits as the API providers. Web search, your Codex user configuration and rules, and the repository's own `AGENTS.md` are disabled too. Codex still lists its file-editing tool, which squash can't switch off; the read-only sandbox refuses it, and squash fails any run in which Codex ran a command, changed a file or called another tool server, rather than posting its result.

Models come from the catalogue bundled with the installed CLI.

### Checking a subscription works

The **Test** button on the Models page sends a tiny real prompt through the CLI. To check the whole path before you add the provider, including that the model can read files through squash's tools, run [`scripts/try-engine.ts`](../scripts/try-engine.ts) from a checkout of squash (after `bun install`), on a machine with the CLI installed, with your own credentials:

```sh
SQUASH_TRY_CLAUDE_TOKEN=sk-ant-oat01-… bun scripts/try-engine.ts claude_code --model sonnet --dir .
SQUASH_TRY_CODEX_AUTH_FILE=~/.codex/auth.json bun scripts/try-engine.ts codex --model gpt-5.5 --dir .
```

It asks one question that can only be answered by reading a file, then prints the answer, whether it matches, which tools the model called and the tokens used. Each run uses a little real quota. It works for the API providers too; the script's header lists the variable for each.

If you run squash outside the container image, start it from the app's root directory: the subscription providers launch squash's file-tool server from the source tree with the same `bun` that runs squash. If something is missing, the review fails with a configuration error; squash never quietly reviews without the tools.

## Subscriptions: please read this

The two subscription providers run the vendors' official CLIs with **your own** token. That's intended for running squash for yourself and your own team.

If you operate squash as a service for other people, use API-key providers, and check the vendor's terms before you do anything else. A consumer or team subscription is licensed to its holder, not to every pull request that arrives at your server.

There is also a security trade-off. A subscription provider runs a vendor's program on your server, as the same user as squash. Reading the checkout goes through squash's own file tools, so the confinement to the checkout doesn't depend on the vendor's rules. But the CLI itself is limited only by its own flags and settings (built-in tools off), not by an operating-system sandbox. A bug in the CLI that brought a built-in tool back could read whatever the squash process can read. squash's after-run check would throw that review away, but it can't undo a read. Run squash as its own user or in its own container (the Docker image runs as an unprivileged user), and prefer API-key providers for repositories that accept PRs from strangers. See [SECURITY.md](../SECURITY.md).

## Choosing the model for a repository

The model is a setting like any other, resolved per repository:

1. The **team** default (under **Settings → Models**),
2. overridden by the **organisation**, if set there,
3. overridden by the **repository**, if set there.

A setting is a provider and a model together. Organisation and repository pages say where an inherited model comes from ("Inherited from team") and let you reset an override back to inheriting.

Without a model at any level, nothing is reviewed: squash records a "no model" skip, and replies with a link to the settings if someone asked for a review on the PR.

**Deleting a provider** shows you which settings still use it. Those settings resolve to "no model" afterwards; they do **not** fall back to the team's or organisation's model. Silently switching a repository to a different, possibly more expensive model seemed worse than asking you to pick one.

## Tokens and cost

squash records, for every review, the provider and model used, input and output tokens, and how long it took. What it can tell you about cost depends on the provider:

| Provider | Tokens | Cost in dollars |
| --- | --- | --- |
| Anthropic | Yes (input includes prompt-cache reads and writes) | No |
| OpenAI | Yes | No |
| OpenRouter | Yes | Yes, as reported by OpenRouter |
| OpenAI-compatible | If the endpoint reports them | No |
| Claude subscription | As reported by the CLI | No |
| ChatGPT subscription | As reported by the CLI | No |

squash doesn't keep a price list. Prices change, discounts and batch rates vary, and a confidently wrong cost is worse than none. To work out the cost with Anthropic or OpenAI, multiply the token counts by your rate card, or check the provider's console. Subscriptions aren't billed per token at all: reviews come out of your plan's usage limits.

What drives usage: the size of the diff, how much of the repository the reviewer reads, how many rules apply, and the model (thinking models use more output tokens). Incremental reviews keep follow-up pushes small. Learned rules, if you turn them on, cost one extra model call per closed PR that had feedback to learn from.

## Other places squash calls the model

- **Reviews**, as above.
- **Learned rules** (off by default): when a PR closes, one call using the same provider and model as that repository's reviews, and only when the PR had feedback to learn from. See [rules](rules.md#learned-rules).
- **Test**, when you press it.

Nothing else.
