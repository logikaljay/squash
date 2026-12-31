# How squash works

This page follows a pull request from the moment GitHub tells squash about it to the moment a comment appears, and then on to what happens when somebody fixes the problem. After that come the [settings](#settings) and what each one really does, [every reason a review is skipped](#limits-and-skips), [how the numbers on the overview are counted](#the-numbers-on-the-overview), and [who can do what](#teams-and-roles). It is written for people who run squash and review with it. Contributors who want the internals should read [architecture.md](architecture.md).

In short:

1. GitHub sends squash a webhook: a PR was opened, pushed to, marked ready for review, or someone commented `@squash review`.
2. squash decides whether to review, using the repository's settings.
3. It checks out the PR's code (read-only, never executed) and works out the diff.
4. It takes a [first look](#the-first-look): one short model call on the diff, whose risk level and summary are on the PR before the review starts. A [large PR](#large-pull-requests) stops here unless someone asked for the review: it waits for `@squash review`.
5. It collects the rules that apply to the changed files.
6. A model reviews the change, exploring the checkout as it goes, and returns findings.
7. squash filters the findings, then posts a review with inline comments, updates the summary comment and completes the check run.
8. Later pushes are reviewed incrementally, and findings are marked resolved when they get fixed.

## Which pull requests get reviewed

squash only acts on repositories that are:

- in a GitHub organisation (or personal account) connected to a squash team,
- **watched**. New repositories are not watched; turn them on per repository in the organisation's page in squash,
- not archived, and on an installation that isn't suspended.

### Triggers

The trigger mode is a setting (team default, overridable per organisation and per repository).

| Mode | squash reviews automatically when |
| --- | --- |
| Every push (default) | A PR is opened, reopened or marked ready for review, and on every push to it |
| Once per PR | The first of those events only. After that, comment `@squash review` to review again |
| Manual only | Never. Comment `@squash review` to request a review |

Whatever the mode, a **large PR** (one squash would review in more than one part) is only reviewed when someone asks: see [large PRs wait for a request](#large-prs-wait-for-a-request).

More detail:

- **Drafts** are not reviewed automatically unless **Review draft PRs** is on. With it off, the review happens when the PR is marked ready for review.
- **`@squash review` always works**: in any trigger mode, on drafts, and on PRs from outside contributors. It does not work on closed or merged PRs; squash replies to say so.
- **The same commit is not reviewed twice automatically.** Reopening a PR at a commit squash already reviewed does nothing.
- **A push replaces a pending review.** If a review of an older commit is still queued or running when you push, it is cancelled (its check run shows **Superseded**) and the new commit is reviewed instead. If the cancelled review was one somebody asked for with `@squash review`, the new one still counts as requested, so the request isn't lost. The exception is a [review in parts that is already running](#a-push-never-restarts-a-large-review): it finishes on the commit it started with.
- **Closing a PR** cancels any pending review.
- **No model configured?** squash records a skipped review with the reason "no model". If someone asked with `@squash review`, it replies with a link to the settings page.

### Public repositories and outside contributors

On a **public** repository, automatic reviews only run for PRs whose author is an owner, member or collaborator of the repository (GitHub's `author_association` of `OWNER`, `MEMBER` or `COLLABORATOR`). Anyone can open a PR on a public repository, and each review spends your inference budget. For a PR from anyone else, a maintainer can comment `@squash review`.

One GitHub quirk: members of an organisation whose membership is **private** are reported by GitHub as `CONTRIBUTOR`, so their PRs on public repositories need a `@squash review` too, or they can make their membership public.

Private repositories have no such restriction: everyone who can open a PR there already has access.

### Commands

| Command | What it does |
| --- | --- |
| `@squash review` | Queue a review of the PR's current head |
| `@squash remember <fact>` | Save `<fact>` as a rule for this repository (see [rules](rules.md#squash-remember)) |

- Commands work in the PR conversation and in replies on review comments.
- They are only honoured from owners, members and collaborators. Bots are ignored, including squash itself.
- The command must start a line. Text in quotes (`>` lines), code blocks, inline code and HTML comments never counts.
- The `@` is optional only on the first line of a comment: `squash review` as the whole first line works, but "squash review fixes before merging" in the middle of a comment does not.
- If you named your GitHub App something other than `squash`, `@<app-slug> review` works as well.
- squash reacts with 👀 when it has picked up a command.

## The checkout

For each review squash prepares a working copy of the PR on its own disk:

- It keeps one cached, partial ("blob-less") clone per repository under its data directory, so a review only downloads what changed.
- It fetches the base branch and GitHub's `refs/pull/<number>/head`. That ref lives on the base repository, so this works for PRs from forks and for PRs whose head branch was deleted.
- It checks out the PR's head commit into a temporary directory, used by that review only and deleted when the review ends.
- If the head commit was force-pushed away before the review started, the review is marked superseded; the newer commit gets its own review (or, for a large PR, waits for a request).

**The PR's code is never executed.** No builds, installs, tests or scripts. Git itself runs with hooks, filters, LFS downloads, submodules and credential helpers disabled, and symlinks are checked out as plain files. The reviewer can read files inside the checkout and nothing else.

## The diff

squash computes the same diff GitHub shows under **Files changed**: from the point where the PR branched off its base, to the PR's head. Inline comments can only go on lines in that diff.

Some changed files are not shown to the reviewer. They are listed in the prompt by name, so the reviewer knows they changed:

- lockfiles (`package-lock.json`, `bun.lock`, `Cargo.lock`, `go.sum` and friends, plus anything ending in `.lock`),
- vendored code (`node_modules/`, `vendor/`, `third_party/` and similar),
- generated files: minified bundles, source maps, protobuf output, `*.generated.*`, `*.gen.*` (TanStack Router's `routeTree.gen.ts`, for one), `*.g.dart`, `*.freezed.dart`, `generated/` and `__generated__/` directories, snapshots, `dist/`, Yarn's `.pnp.cjs`; files whose first lines say `@generated`, `DO NOT EDIT` or "this file was automatically generated" (for a file that already existed, only if the base branch's copy says so, so a PR can't hide a file by adding a banner); and anything marked `linguist-generated` or `linguist-vendored` in `.gitattributes`,
- binary files,
- deleted files (the reviewer is reminded to look for leftover references),
- any single file with more than 10,000 changed lines, or more than 1,500 in a data format (JSON, CSV, SVG, XML, SQL, YAML, TOML, plain text). Hand-written files below that are reviewed whatever their size; see [large pull requests](#large-pull-requests).

The diff is shown to the model with a line number on every line, so its comments land on the right line.

### Incremental reviews

With **Incremental reviews** on (the default), a review after the first one looks only at what changed since squash last reviewed the PR. Two refinements:

- If you merge the base branch into your PR, the changes that came from the base branch are not reviewed again. Only parts of the incremental diff that overlap the PR's own changes are shown.
- If the last reviewed commit no longer exists or is no longer an ancestor of the head (after a rebase or force-push), squash falls back to a full review.

The reviewer still has the whole checkout to read, and it updates the PR's summary and risk score rather than starting from scratch.

With incremental reviews off, every review covers the whole PR. Findings squash has already reported are never posted again either way.

## The first look

A review takes minutes. Knowing how carefully a PR needs to be looked at shouldn't. So as soon as squash has the diff, it makes one short model call, without file tools, that returns a summary of the PR and a risk score, and it posts them before the review proper starts:

- the summary comment appears with the risk first, in one of three levels ("**Medium risk** (5/10). Rewrites how sessions are checked."), then the summary, then "**Review in progress** on `abc1234`: squash posts its findings when it's done.";
- the `squash` check on the commit says it for as long as the review runs: "Medium risk (5/10) · reviewing…";
- in squash, the review's page and the lists of reviews show the risk and summary while the review is still running.

Low is 1–3, medium 4–6 and high 7–10. The score is about how much damage a mistake in the change could do and how likely one is: what the code touches (authentication, permissions, money, data migrations, concurrency, public APIs, deployment configuration) and how much logic changes, not how many lines. The model is told not to take the PR description's word for it.

The first look is given the PR's title and description, the list of every changed file with its size, and the diff of the whole PR, also when the review itself is incremental. A diff over about 40,000 characters is cut to fit: every file gets the same share, small files stay whole, and the model is told what it wasn't shown. On a later push it also gets the previous summary and risk, so the score moves only when the new commits give a reason.

When the review finishes, its own summary and risk replace the first look in the same comment. The reviewer has read the code by then, and it is given the first look to refine rather than reword, so the two usually agree. If the review fails, is cancelled or is replaced by a newer one, the comment keeps the first look and says what happened in place of "in progress".

The first look follows the review's triggers: it runs when a review runs (a PR opened or pushed to, or `@squash review`), so not on drafts, and in **Manual only** mode not until someone asks. A [large PR waiting for a request](#large-prs-wait-for-a-request) gets one anyway, since that is when it is most useful. A PR [over the review limit](#the-limit-is-about-cost) doesn't.

It uses the review's model, asked for a quick answer: the lightest reasoning the model offers, and a prompt that says to skim rather than review. Its tokens are added to the review's. It runs only when **PR summary** or **Risk score** is on.

It is meant to arrive within seconds of the PR opening, so squash doesn't wait long for it: an attempt that has no answer after 25 seconds is dropped and tried once more. If that fails too, or the call fails for any other reason, the review carries on and brings its own summary and risk at the end, as it did before there was a first look. The server log says how long each first look took and where the time went.

With a ChatGPT (Codex) provider, runs go one at a time, so a first look waits for a review that is already running on the same provider. Its 25 seconds start only when its turn comes, and it goes before any waiting part of a [review in parts](#large-pull-requests), so it waits for at most the one run in progress.

## Large pull requests

squash reviews large pull requests instead of refusing them, but only when someone asks: a review in parts costs many times an ordinary one, and a work-in-progress branch gets pushed to all the time.

### Large PRs wait for a request

If reviewing the PR **as a whole** would take more than one part, opening it, reopening it, marking it ready for review and pushing to it do not start a review, however small the push. `@squash review` on the PR, or **Review now** / **Review again** in squash, always does (up to the [limit for explicit requests](#the-limit-is-about-cost)). A PR that grows past the line, or shrinks back under it, follows the rule at its next push.

Deciding costs a fetch, a diff and the [first look](#the-first-look), never a review: squash checks the PR out as usual, counts the changed lines of the files it would review, and works out the parts. When it holds a review back it says so once, where the author looks:

- the `squash` check on that commit concludes as **skipped**: "Not reviewed automatically: large PR (52,310 lines, 15 parts)";
- the summary comment gets a note at the top: "**squash reviews large pull requests only when asked.** This one changes 52,310 lines in 238 files that squash reviews (lockfiles, generated, vendored and deleted files don't count), which takes 15 parts, so it isn't reviewed automatically when it's opened or pushed to. When it's ready for review, comment `@squash review`." If squash reviewed the PR before, the note adds that asking again reviews only what changed since (and how much that is). Below the note come the first look's risk and summary of the PR as it is now, and the counts of findings from earlier reviews. (Without a first look, an earlier review's summary and risk stay below the note.)

Later pushes edit the same note (no new comment, no notification), and in squash the PR has one **Large PR: waiting for a request** row that follows it, with a **Review now** button for admins.

An explicit request on a PR squash has reviewed before is [incremental](#incremental-reviews) when that setting is on: asking again after a few more commits costs what those commits cost, not the whole PR.

To review large PRs automatically again, whoever runs squash sets `SQUASH_REVIEW_LARGE_PRS=auto` (see [configuration](configuration.md#behaviour)); the automatic [limit](#the-limit-is-about-cost) then applies.

### A push never restarts a large review

Once a review in parts is running, a push does not stop it, restart it or throw its result away. It finishes on the commit it started with and is published against that commit:

- the review's inline comments are on that commit's lines; GitHub shows the ones on lines changed since as outdated;
- the review, the summary comment and that commit's check all say "**This review covers `abc1234`, not the latest commit.**", that the newer commits are not covered, and that `@squash review` reviews them (only what changed since `abc1234`, with incremental reviews on);
- `abc1234` becomes the last reviewed commit, so the next request is incremental from it.

If the branch was force-pushed so that `abc1234` is no longer part of the PR, its lines can't be commented on: the findings go in the review's text, the review is attached to the PR's current head, and the notice says the reviewed commit is no longer part of the PR and that `@squash review` reviews the PR as it is now (in full).

A push made while the review runs is held back like any other automatic trigger, without a fetch: its check says "Not reviewed: an earlier commit was still being reviewed", and the summary comment says squash is still reviewing `abc1234` until that review replaces the note. A large review that is still **queued** has cost nothing yet, so a push moves it to the new head. A newer `@squash review`, **Cancel review** in squash, the PR closing and a server shutdown still stop a running one. A review in a single pass behaves as before: a push replaces it and its result is discarded.

### How a large PR is reviewed

A diff that fits in one pass is reviewed in one pass. A diff that fits in one pass is reviewed in one pass. A bigger one is split into **parts**, each reviewed by its own run of the same reviewer, and the results are combined into the one review, one summary comment and one check run a small PR gets.

**When it splits.** One pass holds up to 2,500 changed lines, 150,000 characters of numbered diff (about 40,000 tokens) and 150 files. That budget is sized for the smallest context window a reviewer is likely to have (128k tokens), not the largest: it leaves a 128k model room for the instructions, the map of the PR, the rules and, above all, reading the checkout. A model with a 1M-token window gets the same parts and more room to explore; one pass over 30,000 lines is not a good review whatever the window.

**How it splits.** By directory, the way you would hand the work to several people: a directory that fits is one part; one that doesn't is split into its subdirectories and files, and small neighbouring directories are packed back together, with the parts evened out. A single hand-written file bigger than a part is reviewed in parts of its own, a slice of the file each, never dropped. The split is deterministic: the same diff always gives the same parts.

**What each part is told.** Its own slice of the diff, plus everything it needs to see the whole: the PR title and description, a map of every changed file and which part reviews it, the files left out and why, the rules that apply to its paths, and the open findings in (or nearest to) its files. It can read the whole checkout, including files changed in other parts, in their final state. It reports findings only on its own files: if a change in its part breaks code elsewhere, it reports that on its own line; findings it makes on another part's files are dropped, because that part is responsible for them.

**Combining.** The findings of all parts go through the [filtering](#what-squash-does-with-the-answer) as one set, so a defect two parts both notice is posted once. A review in parts may post more findings than a single pass: eight, plus two for every extra part, at most 20 (most severe first). The summary and risk score describe the whole PR: one short extra model call, without file tools, combines the parts' summaries (if that call fails, squash lists the parts' own summaries and takes the riskiest part's score). Earlier findings reported fixed by any part are resolved as usual.

**Running.** A review in parts never takes the last review slot: with the default `SQUASH_REVIEW_CONCURRENCY` of 2, one large PR is reviewed at a time and the other slot stays free for ordinary reviews. A second large review waits for the first to finish (its check run says "Waiting for another large review") and starts after it. Parts run three at a time (`SQUASH_REVIEW_PART_CONCURRENCY`; one at a time for the ChatGPT subscription, which runs one model call per provider anyway, and lets every other call, such as a first look or an ordinary review, go before the next part). Each part has the usual 40 turns and 15 minutes, and is retried up to three times when the provider has a passing problem. A rate limit drops the review to one part at a time; a provider that says it is out for more than five minutes (a subscription's usage limit, say) stops the review, which the job queue retries when the provider said to come back. The whole review has two hours. While it runs, the check run says how many parts are done. A cancel, a newer `@squash review`, the PR closing or a shutdown stops every part at once (a push doesn't; see above). Tokens, cost and duration of every part are added up on the one review.

**Honesty.** A review in parts never looks more complete than it is:

- If a part still can't be reviewed (the model declined it, or it kept failing, or the two hours ran out) but at least half of the changed lines were reviewed, the review is posted, and the summary comment says, whatever your summary settings, **which files were not reviewed and why**. The check run's title starts with "Partly reviewed" and it never concludes as success. The commit isn't marked as reviewed, so the next review (a push, or `@squash review`) covers those files again.
- If more than half could not be reviewed, nothing is posted: the review fails and is retried as a whole, like any failed review.
- Bad credentials, a model that doesn't exist and other configuration problems stop the review at once, whichever part hit them.

The check run and the summary comment both say how the PR was reviewed: "Reviewed in 14 parts (212 files, 31,490 changed lines). Not sent to the model: 24 deleted files, 1 lockfile and 1 generated file."

### The limit is about cost

Each part is a full review, so a large PR costs roughly what that many small PRs would. To keep a hostile or accidental 500,000-line PR from running up your inference bill even when someone asks, each instance has a ceiling, counted in changed lines of the files squash would review (lockfiles, generated, vendored and deleted files don't count): **100,000** when a maintainer asks with `@squash review` or **Review now** (`SQUASH_REVIEW_MAX_LINES_MANUAL`). Over it, squash posts a note saying that this is a configured limit and how big the PR is; the check concludes as skipped. A held-back large PR over this limit gets that note instead of the invitation to ask. The ceiling for automatic reviews, **40,000 lines** (`SQUASH_REVIEW_MAX_LINES`), only matters with `SQUASH_REVIEW_LARGE_PRS=auto`: otherwise an automatic review is a single pass, well under it. See [configuration](configuration.md).

**Incremental reviews** split the same way: a large increment to a PR squash already reviewed is reviewed in parts, and the combined summary updates the previous one. Whether a PR is large is decided on the whole PR, though: a small push to a large PR is held back like any other.

## What the reviewer is told

The reviewer is instructed to optimise for precision: every comment should be something the author agrees is a real problem and fixes. It is told that a review with no findings is the expected outcome for most good changes.

**It looks for** defects that this change introduces or exposes and that would cause incorrect behaviour, crashes, data loss or corruption, security vulnerabilities, resource leaks, race conditions, broken error handling, or broken API compatibility. Each finding must be:

- real: it can name the input, state or sequence of events that triggers it,
- specific: anchored to the exact lines,
- actionable: the author can verify it and knows what to change,
- new: not already reported on this PR.

**It is told never to report** style, formatting or naming; anything a linter would catch; praise or summaries of the code; speculative "consider…" advice; missing tests or docs (unless the absence is itself a bug); problems in code the PR didn't touch (unless the change makes them reachable or worse); micro-optimisations; or anything that depends on how code is called when it hasn't checked how it is called.

**It is told to investigate first.** Before reporting, it reads the callers, the type definitions, the configuration and whatever else confirms or rules out a suspicion in the checkout. It is told never to run anything. A model without file tools is told to be conservative instead; see below.

**Rules take precedence.** The rules that apply to the PR (see [rules](rules.md)) are included. A finding that comes from a rule cites it, and the comment says which rule it was.

What the reviewer receives:

- the repository name, PR number, author, branches and head commit,
- the PR title and description (the description is cut at 8,000 characters),
- the applicable rules,
- the open findings from earlier squash reviews of this PR, so it can report them fixed instead of repeating them,
- the list of changed files it isn't shown, and why,
- the numbered diff,
- the summary and risk the [first look](#the-first-look) already posted, to refine (without one, an incremental review gets the previous review's summary and risk score),
- read access to the checkout through three tools: read a file, list a directory, grep.

The tools are the same for every provider, including the Claude and ChatGPT subscriptions, whose own built-in tools are switched off (see [providers](providers.md#claude-subscription)). They refuse anything outside the checkout, symlinks that lead out of it, and files that look like credentials.

**Without file tools.** An OpenAI-compatible endpoint whose model doesn't support tool calling gets no tools. The reviewer is then told so: it has only the diff, it should report only defects the diff itself demonstrates, and it should leave out anything that depends on code it can't see. Expect fewer, more cautious findings. See [models without tool calling](providers.md#models-without-tool-calling).

Everything that comes from the PR (title, description, diff, rule files from the repository) is wrapped in delimiters the PR author cannot predict, and the reviewer is told to treat it as data, never as instructions. See the [FAQ on prompt injection](faq.md#what-about-prompt-injection-in-a-pr).

Severity, as the reviewer is told to use it:

| Severity | Meaning |
| --- | --- |
| Critical | Exploitable security hole, data loss or corruption, or an outage in normal use |
| High | Incorrect behaviour on a common path, a crash, or a security weakness that needs specific conditions |
| Medium | Incorrect behaviour on an edge case a real user or caller can hit |
| Low | A genuine defect with minor impact. Used sparingly |

The reviewer also gives each finding a confidence (its estimate that the author will agree and fix it), a summary of the PR, and a 1–10 risk score with a one-line rationale. Those two replace the first look's when the review is posted.

## What squash does with the answer

Before anything is posted, squash filters the findings. This step doesn't involve the model, so it behaves the same whichever model you use:

- **Confidence.** Findings below 0.6 confidence are dropped, and low-severity findings, or findings that can't be placed on a line in the diff, need 0.75.
- **No repeats.** A finding is dropped if it has the same path, category and title as anything squash already reported on this PR, including findings dismissed with 👎 or resolved by a human. It is also dropped if it is near an open finding: same file and category within three lines, or a very similar title on the same file. The one exception: a defect that was fixed and has come back can be reported again.
- **Line placement.** A finding pointing slightly outside the diff is moved by up to three lines to the nearest line GitHub accepts comments on, never to the other side of the diff. If that isn't possible, it goes in the review's body instead of inline.
- **Suggestions.** A `suggestion` block is kept only when it replaces exactly the commented lines, on the new side of the diff, at the line the reviewer chose, and actually changes them. Anything less precise is dropped, and the fix stays described in words.
- **At most eight** per review, most severe first. A [review in parts](#large-pull-requests) gets two more per extra part, at most 20.

## What gets posted

**A review**, posted as a plain comment review (squash never approves or requests changes):

- one inline comment per finding, with a severity badge, a one-line title, the explanation, a `suggestion` block where valid, the rule it came from if any, and a reminder that 👎 tells squash it was wrong,
- a short review body with the count by severity; findings that couldn't be placed on a diff line are written out in the body,
- if GitHub rejects the inline comments (it happens when the base branch moves at the wrong moment), squash posts everything in the body rather than losing the review.

**No findings, no review.** squash doesn't post "looks good to me".

**A summary comment.** One comment per PR, edited in place rather than posted again. It contains the risk (if **Risk score** is on): the level, the score and why; then the summary (if **PR summary** is on), and the count of open and resolved findings. It is first written by the [first look](#the-first-look), saying the review is in progress, and rewritten when the review is done. With both settings turned off there's no summary comment, except for the "over the review limit" and [large PR](#large-prs-wait-for-a-request) notices and the list of files a [partial review](#large-pull-requests) could not cover, which are always shown. A large PR's note goes above the first look. A review in parts says so in the comment's footer ("Last reviewed `abc1234` in 14 parts"). If someone deletes it, squash creates a new one next time.

**A check run** called `squash` on the reviewed commit:

| Conclusion | When |
| --- | --- |
| In progress | The review is running. Once the [first look](#the-first-look) is in, the title leads with the risk ("Medium risk (5/10) · reviewing…"). Retries after a provider error say so, and a review in parts says how many parts are done |
| Success | No open findings on the PR ("No issues found"), including a push with nothing new to review |
| Neutral | There are open findings, the review failed ("Review failed", with the reason), or a review in parts could not cover every part ("Partly reviewed: …") |
| Skipped | A [large PR](#large-prs-wait-for-a-request) waiting for a request ("Not reviewed automatically: large PR (52,310 lines, 15 parts)"), a push made while a large review of an earlier commit was running ("Not reviewed: an earlier commit was still being reviewed"), the PR is over the instance's review limit ("Over the review limit (61,234 of 40,000 lines)"), or its diff is over 16 MB ("Too large to review") |
| Cancelled | A newer commit replaced it ("Superseded"), an admin cancelled it ("Cancelled"), or the PR closed ("PR closed") |

The check never concludes as a failure, so squash doesn't block a merge by itself, and a broken provider can't block one either.

Everything that comes from the model is cleaned before posting: no HTML comments (squash uses those as hidden markers), no raw HTML, and no `@mentions`, so a review can't ping people.

If the PR's head moved, or the PR closed, while the review was running, the result is thrown away instead of posted.

## How "resolved" is decided

Every finding is open, resolved or dismissed. These numbers feed the resolution rate on the overview, so the rules are strict:

| Change | How |
| --- | --- |
| Open → resolved (fixed) | A later review reports the defect gone. squash replies "Fixed in `abc1234`, resolving." and resolves the thread |
| Open → resolved (thread resolved) | A person resolves the comment's thread on GitHub |
| Resolved → open | A person unresolves the thread |
| Open → dismissed | 👎 reactions on the comment outnumber 👍 |
| Dismissed → open | The 👎 is withdrawn |

Notes:

- The reviewer is only allowed to call a finding fixed after checking the current code. It is shown the open findings with their ids for exactly this.
- Reactions are read **before each review** and **when the PR closes**, not the instant you click. A 👎 takes effect by the next review at the latest, and dismissed findings are never handed back to the reviewer as open.
- A 👎 never undoes a fix.
- Thread resolution keeps working on repositories you've stopped watching, since the findings still exist.

In the analytics, "resolved" counts fixed findings and human-resolved threads. Dismissed findings count as false positives. The details are [below](#the-numbers-on-the-overview).

## Limits and skips

Every reason squash doesn't review a pull request, and what it tells you.

**Policy skips** leave no trace: no review in squash, nothing on GitHub. They are the behaviour you chose, and recording them would only bury the reviews that did run.

| squash doesn't review because | What to do |
| --- | --- |
| The repository isn't watched, is archived, or its installation is suspended or disconnected. PR commands are ignored there too | Watch it on the organisation's **Repositories** tab |
| The PR is closed or merged | Nothing. `@squash review` on a closed PR gets a reply saying so |
| The trigger is **Manual only**, or **Once per PR** and the PR has already been reviewed | Comment `@squash review` |
| The PR is a draft and **Review draft PRs** is off | Mark it ready for review, or comment `@squash review` |
| The repository is public and the author isn't an owner, member or collaborator | A maintainer comments `@squash review` |
| squash already reviewed this exact commit | Nothing to do: it's been reviewed |
| A review of this commit is already queued or running | Wait for it |

**Recorded skips** show up on the **Reviews** page with a reason, because they're something you would wonder about or can fix:

| Reason in squash | What happened | What you see on GitHub |
| --- | --- | --- |
| No model configured | No model is set for this repository at any level, or the provider it used was deleted | Nothing, unless someone asked with `@squash review`: then a reply with a link to the settings. The overview also warns about watched repositories without a model |
| Large PR: waiting for a request | An automatic trigger on a PR squash would review in more than one part. One row per PR, refreshed on every push | A note in the summary comment with the PR's size and what to type, above the first look's risk and summary; the check concludes as skipped |
| Earlier review still running | A push arrived while a review in parts of an earlier commit was running | The check concludes as skipped; the summary comment says squash is still reviewing the earlier commit |
| Diff too large | Over the instance's review limit: more than 100,000 changed lines when someone asked (40,000 for automatic reviews, with `SQUASH_REVIEW_LARGE_PRS=auto`), counted in files squash reviews; both are settings. Or a diff over 16 MB, more than squash reads into memory | A note in the summary comment saying which limit, and how big the PR is; the check concludes as skipped |
| Nothing to review | Only lockfiles, generated, vendored or binary files changed, or the push only merged the base branch | The check concludes "Nothing new to review" |
| Cancelled | An admin cancelled it from the review's page in squash | The check concludes as cancelled |
| PR closed | The PR closed before the review finished | The check concludes as cancelled |
| Repository unavailable | The repository was unwatched, archived, disconnected or uninstalled while the review waited | Nothing |

A review replaced by a newer push is marked **Superseded**, and its check concludes as cancelled with that title. A review in parts that was already running is never replaced by a push; see [a push never restarts a large review](#a-push-never-restarts-a-large-review).

Inside a review that does run, some files are left out of the diff and listed by name instead (see [the diff](#the-diff)), including any single file with more than 10,000 changed lines (1,500 for data formats). Large pull requests are not skipped: they are [reviewed in parts](#large-pull-requests) when someone asks.

**Run limits.** The reviewer has 40 turns and 15 minutes per review, or per part for a review in parts, which has two hours in total. Its file tools have a budget per run, whichever provider you use: at most 160 tool calls and 600 KB of output in total, and at most 2,000 lines or 48 KB per file read. When the budget runs out the reviewer is told to give its answer with what it has.

**Failures.** Rate limits, timeouts, an unavailable provider, unusable model output, and git or GitHub errors are retried: up to four attempts in total, with increasing delays (or, when a provider rate-limits and says when to come back, after exactly that long). The check run stays in progress and says it is retrying. Bad credentials, a model that doesn't exist, refusals and configuration problems (such as a subscription CLI that isn't installed) fail straight away. Either way the review ends as failed with the reason shown in squash, and the check run concludes as neutral with "Review failed". An admin can run it again with **Review again** on the review's page. A review in parts retries a failing part on its own first; see [large pull requests](#large-pull-requests) for when it posts what it has and when it fails as a whole.

## Forks

PRs from forks are reviewed like any other, with two differences:

- **Rule files come from the base branch.** For a fork PR, squash reads `.squash/rules.md` and `.cursor/BUGBOT.md` from your base branch, never from the PR, so an outside contributor can't rewrite the rules their PR is judged by.
- **Public repositories need a maintainer** to comment `@squash review` for authors who aren't owners, members or collaborators (see [above](#public-repositories-and-outside-contributors)).

Your API keys are never exposed to the fork's code, because that code never runs.

## Settings

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screenshots/settings-dark.png">
  <img src="screenshots/settings.png" alt="Layered settings: a repository inheriting its trigger mode from the team and overriding its model">
</picture>

Every setting has a team default (**Settings → Review defaults**, and the model under **Settings → Models**), which an organisation can override on its **Settings** tab, and a repository on its own **Settings** tab. Each value is resolved on its own: a repository can take its trigger from the team and its model from its organisation. Organisation and repository settings pages say where an inherited value comes from ("Inherited from team"); a value overridden there has a **Reset** that goes back to inheriting. Only admins can change settings.

| Setting | Default | What it does |
| --- | --- | --- |
| Trigger | Every push | When squash reviews on its own: **Every push** (opened, reopened, marked ready for review, and every push), **Once per PR** (the first of those events only), or **Manual only** (never; comment `@squash review`). [Large PRs](#large-prs-wait-for-a-request) wait for `@squash review` in every mode. See [triggers](#triggers) |
| Review draft PRs | Off | Off: drafts wait until they're marked ready for review. On: drafts are reviewed like any other PR. `@squash review` works on drafts either way |
| Incremental reviews | On | On: after the first review, squash reviews only what changed since its last review, and falls back to a full review after a rebase or force-push. Off: every review covers the whole PR. Already-reported findings are never repeated either way |
| PR summary | On | Includes a short summary of the PR in squash's summary comment, from the [first look](#the-first-look) on |
| Risk score | On | Includes the risk in the summary comment and the check run: low, medium or high, the 1–10 score and a one-line rationale. With both this and **PR summary** off, there's no summary comment at all (except the "too large" note) and no first look |
| Suggest rules | Off | When a PR closes, squash proposes up to three rules from the feedback on it, for an admin to accept. Costs one model call per closed PR that had feedback. See [learned rules](rules.md#learned-rules) |
| Model | None | The provider and model that review this repository's PRs. Without one, nothing is reviewed. If the provider is deleted, the setting becomes "no model"; it does not fall back to a parent's model. See [providers](providers.md#choosing-the-model-for-a-repository) |

**Not a setting: who can trigger reviews.** On a public repository, automatic reviews only run for PRs whose author is an owner, member or collaborator of the repository, and PR commands are only honoured from those people, on any repository. There is no switch for either: anyone can open a PR on a public repository, and every review spends your inference budget. See [public repositories and outside contributors](#public-repositories-and-outside-contributors).

## The numbers on the overview

A team's **Overview** shows the last 7, 30 or 90 days, for the whole team, one organisation or one repository. Each number is compared with the period of the same length just before it. Days are counted in UTC, and today is the last, partial day. Hover over a label in the app for the same definitions.

| Number | What it counts |
| --- | --- |
| PRs reviewed | Pull requests with at least one completed review in the period |
| Reviews run | Reviews in the period that ran: completed or failed. The breakdown also shows skipped, superseded and pending reviews. Policy skips are never counted, because they are never recorded |
| Findings | Findings raised in the period, whatever has happened to them since. The severity and open / resolved / dismissed splits are over this set, as they stand now |
| Resolved | Findings resolved in the period, whenever they were raised: fixed in a later commit, or their thread resolved on GitHub. Dismissed findings never count as resolved |
| **Resolution rate** | Of the findings on pull requests **merged** in the period, the share that were resolved |
| Median time to resolve | From a finding being raised to it being resolved, over the findings resolved in the period |
| Median review time | Wall-clock time of the completed reviews in the period |
| Tokens and reported cost | Tokens as the providers reported them, per model. Cost only where the provider reported a price (OpenRouter), with how many reviews that covers. It is never estimated |

The resolution rate is meant to be hard to flatter:

- **Dismissed findings count against squash.** A 👎 is a false positive, and it stays in the denominator.
- **So do findings ignored until merge.** A finding still open when the PR merged wasn't worth fixing, as far as the numbers are concerned.
- **Only merged PRs count.** A PR still open is left out until it merges, because its outcome isn't known yet; counting it would make recent periods look worse and then drift. A PR closed without merging is left out, because that code never shipped.
- **No merged PR with findings in the period** means no rate, not a rate of zero or 100%.

## Teams and roles

Everything in squash belongs to a team: its GitHub organisations, settings, providers, rules and review history. One person can be in several teams.

| Role | Can |
| --- | --- |
| Member | See everything in the team: the overview, reviews, organisations, repositories, settings, rules and members |
| Admin | Also connect and disconnect organisations, watch repositories, change settings, add and remove providers, write rules and accept or dismiss suggested rules, request or cancel a review from squash, invite people as members or admins, remove members, and rename the team |
| Owner | Also invite owners, change roles, remove admins and owners, and delete the team |

A team always keeps at least one owner. Invites are by GitHub login: someone who already has a squash account joins at once; anyone else joins the first time they sign in. Pages for teams you're not in don't exist, as far as you can tell.
