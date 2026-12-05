# The GitHub App

squash talks to GitHub through one GitHub App that you own. The App provides three things:

- **sign-in**: "Sign in with GitHub" uses the App's OAuth client,
- **access**: installation tokens to read code and post reviews on the repositories you install it on,
- **events**: webhooks that tell squash a PR was opened, pushed to or commented on.

You set it up once per squash instance, on the setup page: let squash **create a new GitHub App** (recommended), or **use an existing GitHub App** you already have.

## First-run setup

When squash starts without a GitHub App configured, it prints a one-time link to the server log:

```
[squash] The GitHub App is not configured yet. Open this link to set it up:

    https://squash.example.com/setup?token=…
```

Open it. The token in the link proves you run the server; both ways of connecting need it. Then choose:

- **Create a new GitHub App**: squash creates it on GitHub for you with the right permissions, addresses and secrets. Best for most people.
- **Use an existing GitHub App**: you already have one. Perhaps you made it for an earlier install, you're moving squash to a new server or a fresh data directory, your organisation only lets admins register Apps, or you created it [by hand](#creating-the-app-by-hand). You enter its credentials and squash checks them with GitHub.

Switching between the two loses nothing you've typed. `/setup?token=…&app=existing` opens the second one directly.

### Create a new GitHub App

Choose:

- **Name**: the App's name on GitHub. It must be unique across GitHub, so `squash` is probably taken; something like `acme-squash` works. People can also mention the App by its name in commands (`@acme-squash review`), and `@squash` always works.
- **Owner**: your personal account or an organisation. If it's an organisation, you need to be one of its owners or GitHub App managers.
- **Visibility**: private or public. A **private** App can only be installed on the account that owns it. If one squash instance should review repositories in more than one organisation, or a mix of organisations and personal accounts, make it **public**. See [public Apps](#public-apps-are-fine).
- **Webhook proxy URL** (optional): for instances GitHub can't reach, such as a laptop. Leave it empty in production.

squash then sends you to GitHub with a pre-filled App manifest. Confirm, GitHub creates the App, and sends you back. squash exchanges the one-time code for the App's credentials (ID, private key, client secret and webhook secret) and stores them encrypted with `SQUASH_SECRET`.

### Use an existing GitHub App

The setup page lists everything the App must have, built from the same list squash uses when it creates an App: the callback, setup and webhook URLs (each with a copy button), the permissions and the events. Compare them with the App's settings on GitHub, then enter five values from the App's settings page:

| Field | Where on GitHub |
| --- | --- |
| App ID | At the top of the App's settings page, under "About" |
| Client ID | Just below the App ID |
| Client secret | "Client secrets". GitHub shows a secret only once; if nobody has it, generate a new one |
| Private key | "Private keys" → "Generate a private key" downloads a `.pem` file. Paste it, or choose the file (it is read in your browser) |
| Webhook secret | The secret under "Webhook". GitHub never shows it again; if nobody has it, set a new one there and enter the same one here |

The App's name, slug and URL come from GitHub; you don't type them. The secrets are sent once, stored encrypted with `SQUASH_SECRET`, and never shown again.

Two optional things sit alongside those five values:

- **Webhook proxy URL.** If GitHub can't reach your squash (a laptop, a private network), enter the proxy that forwards to it, such as a [smee.io](https://smee.io) channel. The checklist then shows the proxy as the webhook URL the App should have, and squash checks the App against that instead of against its own address.
- **Set the App's webhook on GitHub for me.** Tick it and squash changes the App's webhook itself (`PATCH /app/hook/config`): the URL (the proxy if you gave one, otherwise this instance), JSON content, SSL verification on, and the webhook secret you entered. It is off by default because an App that another squash instance still uses would stop sending that instance its events. If GitHub refuses the change, the App is still connected and the page tells you what to set by hand.

Before saving, squash signs in as the App and asks GitHub about it (`GET /app` and `GET /app/hook/config`, using a token signed with the private key). What it finds decides what happens:

- **Nothing is saved** when the credentials are simply wrong: the private key isn't a usable RSA private key (a public key, a passphrase-protected key or half a paste), GitHub doesn't accept the App ID and key together, the client ID belongs to a different App, GitHub says the client secret is wrong, or squash can't reach GitHub at all. The page says which field to fix.
- **The App is saved with warnings** when something can be fixed on GitHub afterwards: a missing or read-only permission squash needs, an event it isn't subscribed to, a webhook URL that points somewhere other than this instance or the proxy you entered, no webhook at all, no webhook secret on GitHub's side, form-encoded webhooks instead of JSON, or SSL verification turned off. Fix them in the App's settings whenever you like; after a permission change, each installation has to accept the new permissions.

Some things GitHub can't tell squash, so the page says so instead of pretending:

- **The webhook secret**, unless you let squash set the webhook (then it is the one you entered). GitHub never returns it. If it's wrong, deliveries show `401` under **Advanced → Recent deliveries** in the App's settings; enter the right one by [setting it again on GitHub](#if-something-goes-wrong) and in squash.
- **The client secret, fully.** squash offers it to GitHub's sign-in endpoint with a made-up code. GitHub answers "incorrect client credentials" for a wrong secret, which blocks saving, but it never confirms a right one outright: the first sign-in is the final check.
- **The callback and setup URLs** and "Redirect on update". GitHub doesn't return them, so compare them by hand.

### About the setup link

- It works only until the App is configured, and only on the server that printed it. Restarting squash before you finish prints a new link and invalidates the old one, including a setup that was halfway through.
- `SQUASH_URL` must be the address people and GitHub will use. The App's callback, setup and webhook URLs are built from it, and the setup page warns you if it looks like an address GitHub can't reach (localhost, a private IP, `.local` and similar). Sign-in and installs still work then; reviews won't trigger until webhooks can arrive.
- If you set the `GITHUB_APP_*` environment variables, setup is skipped entirely: the page says the App comes from the environment.

### After setup

squash sends you back to its front page (after creating a new App, by way of GitHub). Sign in with GitHub **in the same browser, within the hour**: it carries the one-time token, and on a new instance only that token can create the first account. Nobody else can claim your instance by finding it first.

If squash restarted before you signed in, or you configured the App through `GITHUB_APP_*`, squash prints a first sign-in link at every start until the first account exists:

```
[squash] No one has signed in yet. Sign in as this instance's first user with this link:

    https://squash.example.com/api/auth/github?claim=…
```

Once the first account exists, everyone else needs an invite from a team (unless `SQUASH_SIGNUPS=open`).

That first account is also the instance's first *instance admin*: to check or change the connection later (a wrong webhook address, new credentials, another App), see [Managing the connection after setup](#managing-the-connection-after-setup).

## What the App asks for, and why

### Repository permissions

| Permission | Access | Why squash needs it |
| --- | --- | --- |
| Pull requests | Read and write | Read PRs, post reviews and inline comments, reply in review threads, resolve threads when a finding is fixed, read reactions on its comments |
| Contents | Read | Fetch the repository's code to check it out for review, and read rule files |
| Checks | Read and write | Create and update the `squash` check run |
| Issues | Read and write | The summary comment, command replies and the 👀 reaction live in the PR conversation, which GitHub treats as issue comments |
| Metadata | Read | Required by GitHub for every App: list repositories and their basic details |

squash asks for no organisation or account permissions. It can't push code, change settings, merge, approve, or read anything outside the repositories you install it on.

### Events

| Event | Why |
| --- | --- |
| Pull request | Opened, reopened, pushed to, ready for review, converted to draft, edited, closed: what triggers reviews and keeps squash's copy of the PR up to date |
| Issue comment | `@squash review` and `@squash remember` in the PR conversation |
| Pull request review comment | The same commands as replies in review threads |
| Pull request review thread | A thread on a finding was resolved or unresolved, which marks the finding resolved or open again |
| Repository | Renamed, archived, made public or private, transferred, deleted: keeps the repository list right |

GitHub also always sends **installation** and **installation repositories** events: squash uses them to notice when the App is installed, uninstalled, suspended, or given access to more or fewer repositories.

squash doesn't subscribe to **Pull request review**: when a PR closes and learned rules are on, it reads the review bodies it needs through the API instead. An App created by an earlier version of squash may still be subscribed to it; those deliveries are acknowledged and ignored, and you can untick the event in the App's settings.

Every webhook is checked against the App's webhook secret before squash does anything with it, and deliveries are de-duplicated, so a redelivery from GitHub's settings page is safe.

## Creating the App by hand

If you'd rather click through GitHub's forms yourself, your organisation requires an admin to register Apps, or the manifest flow doesn't work with your GitHub Enterprise Server, create the App manually. The **Use an existing GitHub App** choice on the setup page shows the same values as below, with copy buttons, for your `SQUASH_URL`.

1. On GitHub, go to **Settings → Developer settings → GitHub Apps → New GitHub App** (for an organisation: the organisation's **Settings → Developer settings → GitHub Apps**).
2. Fill in, replacing `https://squash.example.com` with your `SQUASH_URL`:

   | Field | Value |
   | --- | --- |
   | GitHub App name | Anything unique, e.g. `acme-squash` |
   | Homepage URL | `https://squash.example.com` |
   | Callback URL | `https://squash.example.com/api/auth/github/callback` |
   | Request user authorization (OAuth) during installation | **Off** (when on, GitHub ignores the setup URL) |
   | Setup URL | `https://squash.example.com/api/github/installed` |
   | Redirect on update | On |
   | Webhook: Active | On |
   | Webhook URL | `https://squash.example.com/api/webhooks/github` |
   | Webhook secret | A long random string, e.g. `openssl rand -hex 32` |
   | Repository permissions | As in the [table above](#repository-permissions) |
   | Subscribe to events | As in the [table above](#events) |
   | Where can this GitHub App be installed? | "Only on this account", or "Any account" to connect more than one organisation |

3. Create the App. On its settings page, note the **App ID** and **Client ID**, generate a **client secret**, and generate a **private key** (a `.pem` file downloads).
4. Open the setup link from the server log, choose **Use an existing GitHub App** and enter the five values ([above](#use-an-existing-github-app)). squash checks them with GitHub and stores them encrypted.

### Or in environment variables

If you'd rather keep the App's credentials in your deployment's secrets than in squash's database, set all six variables instead of using the setup page. The App's **slug** is the last part of its public URL, `https://github.com/apps/<slug>`. squash doesn't check these against GitHub at start; a wrong key shows up as failing syncs and reviews in the log.

   ```sh
   GITHUB_APP_ID=123456
   GITHUB_APP_SLUG=acme-squash
   GITHUB_APP_CLIENT_ID=Iv23li…
   GITHUB_APP_CLIENT_SECRET=…
   GITHUB_APP_WEBHOOK_SECRET=…
   GITHUB_APP_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\n…\n-----END RSA PRIVATE KEY-----\n"
   ```

   The private key can contain real newlines or literal `\n`s; squash accepts both. squash only uses the environment configuration when all six are set.

Environment variables take precedence over a configuration saved on the setup page. See [configuration](configuration.md) for how to pass them to your deployment.

## Connecting organisations

The App is installed per account (an organisation or a personal account). In squash, an installation is linked to exactly one team.

**From squash** (recommended): team admins go to the team's **Organisations** page and connect one. squash sends you to GitHub's install page, where you choose all repositories or a selection. When GitHub sends you back, squash checks, using your own GitHub sign-in, that you can really see that installation before linking it to the team. Then it loads the repository list.

**From GitHub**: if you install the App from its page on GitHub instead, squash works out where it belongs when GitHub sends you back. If you're an admin of exactly one team, it's linked there. If you're an admin of several, squash asks which. If you have no team yet, you're taken to create one.

Good to know:

- **You may need an organisation owner.** If you're not an owner, GitHub turns your install into a request. squash shows it as pending until an owner approves it on GitHub.
- **One team per installation.** An installation already linked to another team can't be linked again; disconnect it there first.
- **Repositories start unwatched.** After connecting, choose which repositories squash reviews. Adding repositories to the installation later (on GitHub) makes them appear in squash, also unwatched.
- **Transfers.** If a repository moves to an account that belongs to a different team, or to none, it is unwatched automatically, so one team's inference budget is never spent on another team's code.

### Public Apps are fine

A public GitHub App only means other accounts can install it. Installing it gives nobody access to your squash instance:

- An installation does nothing until a squash team admin links it, and linking requires signing in to squash.
- With the default `SQUASH_SIGNUPS=invite`, only people who already have an account and GitHub logins a team has invited can sign in. The very first account needs the one-time token from the server log (see [after setup](#after-setup)).
- If a stranger installs your App, squash records the installation and otherwise ignores it. You can see who has installed it on the App's **Advanced** settings page on GitHub.

## Managing the connection after setup

Once setup is done, the connection lives on its own page: **GitHub connection**, in the account menu (bottom left), at `/instance/github`. Only *instance admins* see it. The connection belongs to the whole server rather than to a team, so owning a team isn't enough:

- the instance's first account is an instance admin (on an instance that existed before this page, the oldest account becomes one the first time squash needs to know);
- every GitHub login listed in [`SQUASH_ADMINS`](configuration.md#behaviour) is one too. That is also the way back in when the first account is gone: add a login, restart squash.

The page checks the connection live with GitHub, as the App, and says in plain words what is wrong and what to do about it:

- whether GitHub still accepts the App ID and private key, and the client ID and secret people sign in with;
- the App's permissions and events, against [what squash needs](#what-the-app-asks-for-and-why);
- where the App's webhook points, against where it should (this server, or the webhook proxy you told squash about), and whether it has a secret, sends JSON and verifies TLS;
- GitHub's own list of recent deliveries with the answer each got, and when squash last received one. A `401` means the secrets differ; a failure to connect means GitHub can't reach the address.

### Fixing the webhook address

If the App sends its webhooks to the wrong place (a typo at setup, an old address, a server that moved), choose **This server** or **A webhook proxy** under **Webhook address** and click **Update webhook address**. squash sets the App's webhook on GitHub to that address, with JSON payloads, TLS verification and squash's own webhook secret, so it fixes a mismatched secret at the same time. With a proxy, the page shows the `npx smee-client …` command to keep running, and squash remembers the proxy so the health check compares against it. This also works when the App comes from environment variables: it only changes GitHub's side.

### Rotating the webhook secret

**Rotate webhook secret** makes a new random secret, sets it on GitHub and saves it in squash; nobody copies it anywhere. squash accepts the new secret before asking GitHub to use it, and keeps accepting the old one for ten minutes afterwards, so deliveries on their way are not lost. If GitHub refuses, nothing changes; if GitHub doesn't answer, squash says so and accepts both secrets until you rotate again or update the webhook address. For an App from environment variables, change `GITHUB_APP_WEBHOOK_SECRET` and the App's secret on GitHub, then restart.

### Addresses only GitHub can change

GitHub has no API for an App's callback URL and setup URL, and doesn't report them, so squash can't check or fix them. The page lists what they must be for this server, with a link to the App's settings. If you moved squash to a new `SQUASH_URL`, change them there, then update the webhook address from the page.

### Updating credentials, or switching to a different App

**Update credentials** takes an App's credentials again, with the same checks as [first-run setup](#use-an-existing-github-app).

- **The same App** (you generated a new private key or client secret): squash replaces the credentials and nothing else changes.
- **A different App**: squash stops and tells you what that means before you confirm by typing the new App's name. Installations belong to an App, so every connected organisation loses its connection: it is marked uninstalled, as if the old App had been uninstalled, and each team reconnects by installing the new App from its Organisations page. Teams, settings, rules, watched repositories and review history are kept, and repositories move to the new installation when it arrives. People stay signed in to squash, but their GitHub sign-in tokens belonged to the old App, so GitHub asks them to sign in again when squash next needs their account. Switching back to the old App later brings its installations back.

If the App comes from environment variables, change them and restart squash; a different `GITHUB_APP_ID` than last time is handled as a switch, the same way.

### Removing the connection

**Remove connection** (type the App's name to confirm) makes squash forget the App's credentials and go back to first-run setup. The App itself stays on GitHub.

- **What stops**: signing in for anyone without a squash session, webhooks (GitHub's deliveries are answered `503`), queued reviews and repository syncs.
- **What's kept**: teams, members, models, settings, rules, review history, and connected organisations.

You are taken straight to setup with a fresh setup link, so you don't need the server log (the link is printed there too). Connecting the same App again picks up where things were; a different App is a switch, as above. An App from environment variables can only be removed by unsetting the variables and restarting.

## Disconnecting and uninstalling

**Disconnect in squash** (team admins, on the organisation's page) detaches the account from the team and unwatches its repositories. squash can't uninstall a GitHub App on your behalf, so it gives you a link to the installation's settings on GitHub. Rules and settings you made for that organisation and its repositories are kept, in case you connect it again.

**Uninstall on GitHub** (the account's **Settings → GitHub Apps → Configure → Uninstall**): squash marks the account and its repositories as removed. Review history stays. Reinstalling later creates a new installation, which you connect again from squash; the repositories keep their history.

**Suspend on GitHub**: squash stops reviewing until the installation is unsuspended.

**Deleting the App itself** (the App's **Advanced** settings → **Delete GitHub App**) breaks sign-in and reviews for the whole instance. To move to another App, use **Update credentials** or **Remove connection** on the [GitHub connection page](#managing-the-connection-after-setup).

## GitHub Enterprise Server

Set `GITHUB_URL` to your server's address before running setup:

```sh
GITHUB_URL=https://github.example.com
```

squash then uses `https://github.example.com/api/v3` for the REST API and `/api/graphql` for GraphQL, sends the new App's manifest to your server instead of github.com, and checks an existing App's credentials against your server.

GitHub Enterprise Server support is best effort. It is not tested as much as github.com, and older versions may lack features squash uses, such as the App manifest flow (create the App [by hand](#creating-the-app-by-hand) and choose **Use an existing GitHub App** then) or the pull request review thread event. Your server must be able to reach squash's webhook URL, and squash must be able to reach your server.

## If something goes wrong

| Symptom | Likely cause |
| --- | --- |
| The setup link says it is invalid or expired | squash restarted since it printed the link. Use the newest link in the log |
| Back from GitHub to `/setup?error=setup_state_invalid` | You finished in a different browser, or on a different hostname than `SQUASH_URL` |
| Back from GitHub to `/setup?error=conversion_failed` | GitHub's one-time code expired (one hour) or was already used. Start again |
| Sign-in works, but PRs are never reviewed | Webhooks aren't arriving. Open **GitHub connection** in the account menu: it compares the App's webhook with where it should point and lists GitHub's recent deliveries. **Update webhook address** fixes a wrong one |
| Deliveries show `401` | The webhook secret on GitHub doesn't match the one squash has. **Update webhook address** on the GitHub connection page sets squash's secret on GitHub (or rotate it there) |
| "GitHub didn't accept this App ID and private key together" | The App ID is another App's, or the key was deleted on GitHub (or is another App's). Check both on the App's settings page; also check the server's clock |
| "GitHub says this client secret isn't one of the App's" | Generate a new client secret on the App's settings page and paste it straight away |
| Saved, but sign-in fails with `incorrect_client_credentials` in the log | The client secret is wrong after all; GitHub can't confirm a right one before the first sign-in |
| The setup page appears again after a restart | `SQUASH_SECRET` changed, so squash can't decrypt the stored App credentials. Put the old secret back |
