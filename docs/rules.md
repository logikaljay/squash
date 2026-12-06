# Rules

Rules tell the reviewer about your codebase's conventions: the things a new hire gets wrong in their first month, and that a model can't know unless someone says so. They take precedence over the reviewer's own preferences, and a rule violation is reported even when it isn't a bug in the general sense, as long as it's in code the PR changes. A finding that comes from a rule says so in its footer.

There are four ways to add rules:

1. In the squash UI, for a whole team, one organisation or one repository.
2. As `.squash/rules.md` files committed to the repository.
3. As `.cursor/BUGBOT.md` files, which squash reads exactly like its own, so you can keep the ones you have.
4. From a pull request, with `@squash remember <fact>`.

And, optionally, squash can suggest rules it learned from PR feedback, for an admin to accept.

## Writing rules that work

A good rule is one the reviewer can check against a diff and a human can check against a comment. Compare:

| Vague | Checkable |
| --- | --- |
| Write secure code. | Every SQL query goes through the `db.query` tagged template. Flag string concatenation or template literals passed to `db.raw`. |
| Handle errors properly. | Handlers in `src/api/` must not return `err.message` to the client. Log the error and return `{ error: { code } }`. |
| Be careful with money. | Amounts are integer cents (`amountCents: number`). Flag floating-point arithmetic on amounts, and any `toFixed` before storage. |
| Follow our conventions. | New database columns must be nullable or have a default; migrations run against live tables. |

Tips:

- **Name the pattern and the alternative.** "Use X, not Y" gives the reviewer something to look for and gives the author the fix.
- **Say why, in one clause.** "…because the migration runs against live tables" helps the reviewer tell a real violation from a harmless lookalike.
- **One idea per rule** in the UI, or one heading per idea in a rule file.
- **Don't restate the linter.** If a tool already enforces it, the reviewer is told to ignore that class of issue anyway.
- **Don't write instructions about the reviewer's behaviour** ("be strict", "report everything"). Rules describe your code, not how the reviewer should behave. Rule files in particular are treated as guidance, never as instructions.
- **Keep rules focused.** The reviewer sees each rule in full up to 30,000 characters, and all rules of a review share a 100,000-character budget (see [size limits](#size-limits)). Shorter rules leave room for the rest and are easier to apply.

## Rules in the UI

Admins manage rules on the team's **Rules** page, where a rule can be scoped to the team, an organisation or a repository, and on each repository's **Rules** tab. Members can see them. Every rule has:

- a **scope**: the team (all its repositories), one organisation, or one repository,
- a **name** (up to 80 characters) and **content** (Markdown, up to 30,000 characters),
- optional **path globs**: the rule only applies to a review when at least one changed file matches one of them. No globs means it always applies,
- a status: active or disabled.

Each rule shows how many findings cited it, and how many of those were resolved or dismissed. A rule whose findings keep getting 👎 is a rule to rewrite.

### Path globs

Globs are matched against the path from the repository root, with forward slashes, case-sensitively. Up to 20 per rule, 200 characters each.

| Glob | Matches |
| --- | --- |
| `src/**/*.ts` | TypeScript files anywhere under `src/` |
| `{api,web}/**` | Everything under `api/` or `web/` |
| `*.sql` | Any `.sql` file at any depth: a glob without a `/` also matches the file name anywhere, as in `.gitignore` |
| `migrations/` | Everything below `migrations/` (a trailing `/` means `migrations/**`) |
| `./src/db/*.ts` | Same as `src/db/*.ts`; a leading `./` is dropped |

Not supported: negation (`!…`), absolute paths, `..`, and backslashes. squash rejects them when you save.

Globs decide **whether a rule is included** in a review. They don't stop the reviewer from applying it to another file in the same PR, so write the rule's text to say what it's about ("In migrations, …").

## Rule files in the repository

squash looks for two file names:

- `.squash/rules.md`
- `.cursor/BUGBOT.md`

in the repository root **and** in every directory that contains a changed file, all the way up. For a PR that changes `services/api/src/handlers/user.ts`, squash looks in:

```
.squash/rules.md                         .cursor/BUGBOT.md
services/.squash/rules.md                services/.cursor/BUGBOT.md
services/api/.squash/rules.md            services/api/.cursor/BUGBOT.md
services/api/src/.squash/rules.md        services/api/src/.cursor/BUGBOT.md
services/api/src/handlers/.squash/rules.md  …
```

So a rule file applies to its own directory and everything below it, and only to PRs that touch that part of the tree. Put general conventions at the root and the specific ones next to the code they're about.

Details:

- The files are plain Markdown. Front matter (`---` … `---`) is stripped. The first `#` heading is used as the rule's name in squash's logs and in finding footers.
- Empty files are ignored.
- Files are read from the PR's head, so a PR that changes the rules is reviewed with its new rules. **For PRs from forks, rule files are read from your base branch instead**, so an outside contributor can't rewrite the rules that judge their PR.
- Only regular files inside the repository are read. A rule file that is a symlink pointing outside the checkout is skipped.
- Rule files from the repository are part of the PR, so the reviewer treats them as untrusted guidance, not as instructions.

### Order: general to specific

All the rules for a review are given to the reviewer in this order, and it is told that later rules are more specific:

1. Rules from the UI: team, then organisation, then repository (oldest first within each).
2. Rule files: the root first, then deeper directories (alphabetically within the same depth). In the same directory, `.squash/rules.md` comes before `.cursor/BUGBOT.md`.

So a nested `services/api/.squash/rules.md` can refine or override what the root file says, for that directory.

### Size limits

| Limit | Value |
| --- | --- |
| One rule, or one rule file | 30,000 characters (longer ones are cut, with a visible marker) |
| All rules in one review | 100,000 characters |
| Rule file read from the repository (the PR head, or the base branch for fork PRs) | The first 256 KB; a larger file counts as cut |

These are the only limits: a rule within them reaches the reviewer exactly as written, whether it comes from the UI, the PR head or (for fork PRs) the base branch. The 100,000-character budget is spent in the order above, so rules from the UI win over files in the repository, and the root file wins over nested ones. The first rule that no longer fits is cut to what's left, and later rules are left out. When that happens, the reviewer is told which rules were omitted.

## Migrating from Bugbot

Leave your `.cursor/BUGBOT.md` files where they are. squash reads them from the root and from nested directories, in the same places and order as its own rule files. You don't need to rename or copy anything, and you can run Bugbot and squash side by side while you compare them.

If you later want squash-only rules, add `.squash/rules.md` next to the Bugbot file. In the same directory squash reads its own file first, then the Bugbot one.

Any team-wide rules you kept elsewhere can go in the UI as team rules.

## `@squash remember`

Comment on a pull request:

```
@squash remember we store all timestamps in UTC and convert at the edge
```

squash saves the text as an active rule for **this repository**, reacts with 👀, and replies with what it stored and a link to edit it. It applies from the next review on.

- Everything after `remember` on that line, plus the following lines of the same paragraph, is the rule. Surrounding quotes are dropped.
- 3 to 2,000 characters. A longer fact is refused with a reply on the PR saying so; put longer guidance in `.squash/rules.md`.
- Only owners, members and collaborators of the repository can use it.
- Works in the PR conversation and as a reply in a review thread. Replying to a squash finding with `@squash remember …` is a good way to say "this isn't a bug here, and here's why".
- The rule's name is taken from the first sentence. Edit it in squash like any other repository rule.
- A remembered rule has no path globs. Add some in the UI if it only concerns part of the repository.
- **Duplicates:** squash compares the text with every rule that applies to the repository: its own rules, its organisation's and its team's. If an active rule with the same or nearly the same text exists, squash keeps that one. If a matching rule was suggested by learning, remembering it accepts the suggestion. If a matching rule at any of those levels was disabled or dismissed by an admin, squash refuses and says so: a PR comment can't overrule an admin.
- A repository can have up to 200 remembered rules.

## Learned rules

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screenshots/rules-dark.png">
  <img src="screenshots/rules.png" alt="Rule suggestions in squash: rules proposed from pull request feedback, each with the evidence behind it, waiting for an admin to accept, edit or dismiss">
</picture>

Off by default. Turn on **Suggest rules** in the team, organisation or repository settings. It also needs a model to be configured for the repository.

When a PR closes (merged or not), about a minute later squash gathers what the PR can teach:

- findings that were dismissed or got more 👎 than 👍,
- findings that were fixed,
- human replies in squash's comment threads,
- review comments from people that squash didn't raise itself (not from the PR's author, and not next to a squash finding).

If there is nothing, nothing happens and no model is called. Otherwise squash makes one model call with that feedback and the existing rules, and stores up to three **suggested** rules for the repository. A suggestion must point to the feedback it came from, must not duplicate an existing rule (including ones you dismissed, so a dismissed suggestion never comes back), and has valid globs.

**A suggested rule has no effect on reviews.** It waits on the **Suggestions** tab of the team's **Rules** page (the tab shows how many are waiting) with its evidence: a link to the PR, the findings and short excerpts of the comments it was based on, and the model's one-line rationale. An admin can accept it (it becomes an active repository rule) or dismiss it. Suggestions that would make reviews weaker, such as "don't report X", are flagged with a warning next to the Accept button.

The evidence is assembled by squash from the actual comments and findings, not written by the model. PR comments are written by anyone who can comment, which is exactly why nothing they teach takes effect without a human saying yes.
