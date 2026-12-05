# Self-hosting

This guide takes you from nothing to a reviewed pull request, then covers running squash for the long term: reverse proxies, backups, upgrades, monitoring and troubleshooting. Every environment variable is described in [configuration](configuration.md).

- [What you are running](#what-you-are-running)
- [Requirements](#requirements)
- [Choosing an image](#choosing-an-image)
- [Quick start with Docker Compose](#quick-start-with-docker-compose)
- [Plain `docker run`](#plain-docker-run)
- [Behind your own reverse proxy](#behind-your-own-reverse-proxy)
- [Kubernetes](#kubernetes)
- [First run: the GitHub App](#first-run-the-github-app)
- [Using a Claude or ChatGPT subscription](#using-a-claude-or-chatgpt-subscription)
- [Trying it on a laptop](#trying-it-on-a-laptop)
- [Security](#security)
- [Backups and restores](#backups-and-restores)
- [Upgrades](#upgrades)
- [Monitoring](#monitoring)
- [Troubleshooting](#troubleshooting)
- [Building the image yourself](#building-the-image-yourself)

## What you are running

squash is **one process in one container with one volume**:

- a web app (the UI, sign-in, first-run setup),
- the GitHub webhook receiver at `POST /api/webhooks/github`,
- a background worker that runs the reviews,
- a SQLite database, a cache of git clones and temporary review checkouts, all in the data directory (`/data` in the container).

Connections that must work:

| From | To | Why |
| --- | --- | --- |
| GitHub | `SQUASH_URL/api/webhooks/github` | Webhooks: PR opened, pushed, commented on. **This is the one people miss.** |
| Your users' browsers | `SQUASH_URL` | The UI, and the return leg of "Sign in with GitHub" |
| squash | `github.com` / `api.github.com` (HTTPS) | API calls and `git fetch` of the PRs it reviews |
| squash | your inference provider (HTTPS) | `api.anthropic.com`, `api.openai.com`, `openrouter.ai`, your own endpoint, or the vendors the Claude Code and Codex CLIs talk to |

**Run exactly one instance per data directory.** SQLite is a file, and the job queue lives in it. Two containers on the same volume will corrupt it or run every review twice. Scaling up doesn't add capacity anyway; raise `SQUASH_REVIEW_CONCURRENCY` instead. High availability across nodes isn't supported. If squash is down, GitHub keeps failed webhook deliveries (you can redeliver them from the App's settings), and reviews that were queued or running resume when it comes back.

## Requirements

- **A host** that runs containers: a small VPS with Docker (Engine 25 or later, with Compose v2.24 or later for the Compose file), or a Kubernetes cluster. amd64 and arm64 images are published.
- **Resources**: squash idles at about 100 MB of memory. Reviews are what cost memory: plan on 1 CPU and 1 GB of memory for the default two concurrent reviews with API-key providers, 2 GB if you use the Claude or ChatGPT subscription providers (each run starts a CLI that uses a few hundred MB). Disk: a few GB for the git cache of the repositories you watch.
- **Storage**: a local disk or block volume for `/data`. Not NFS, SMB or another network filesystem: SQLite's locking needs a local filesystem.
- **A public HTTPS URL** that GitHub can reach, such as `https://squash.example.com`, with a DNS record pointing at your host. For a trial on a laptop, see [trying it on a laptop](#trying-it-on-a-laptop).
- **A GitHub account** that can create GitHub Apps: your personal account, or an owner or GitHub App manager of your organisation.
- **An inference provider**: an Anthropic, OpenAI or OpenRouter API key, an OpenAI-compatible endpoint, or a Claude or ChatGPT subscription. See [providers](providers.md).

## Choosing an image

Images are published to `ghcr.io/logikaljay/squash` for amd64 and arm64:

| Tag | What it is |
| --- | --- |
| `1.2.3`, `1.2`, `1` | A release, and the newest release in that minor or major series |
| `latest` | The newest release (never a pre-release) |
| `main`, `sha-<commit>` | The current `main` branch. For testing, not production |
| `…-slim` (e.g. `1.2.3-slim`, `latest-slim`) | The same, without the `codex` CLI |

| | Default | `-slim` |
| --- | --- | --- |
| API-key providers (Anthropic, OpenAI, OpenRouter, OpenAI-compatible) | yes | yes |
| ChatGPT subscription (`codex` CLI) | included | no |
| Claude subscription (`claude` CLI) | [installed on request](#using-a-claude-subscription) | [installed on request](#using-a-claude-subscription) |

No published image contains Claude Code. It is Anthropic's proprietary software and squash may not redistribute it, so a container that should use a Claude subscription fetches the official CLI from Anthropic itself when it starts (one setting, see [below](#using-a-claude-subscription)). The Codex CLI is open source (Apache-2.0) and is included in the default image.

In production, pin a release (`1.2.3`) rather than `latest`, so upgrades happen when you decide. See [upgrades](#upgrades). Until the first release is published, [build the image from a clone](#quick-start-with-docker-compose).

**Image size, honestly.** squash itself is small; its runtime is not. The `-slim` image is about 135 MB to download (about 590 MB unpacked): Bun, git and Debian take most of that, and the app's production dependencies about 100 MB unpacked. The Codex CLI adds about 130 MB to download (the default image is about 265 MB, 1 GB unpacked). Claude Code, when you turn it on, is another download of about 400 MB, stored on the data volume rather than in the image.

## Quick start with Docker Compose

[`docker-compose.yml`](../docker-compose.yml) runs squash, and optionally [Caddy](https://caddyserver.com) in front of it, which gets and renews a Let's Encrypt certificate for you. squash itself is only ever published on `127.0.0.1` of the host, never directly to the network. People and GitHub reach it in one of two ways:

1. **Through the bundled Caddy** (`--profile caddy`): Caddy listens on ports 80 and 443 and serves `SQUASH_URL` with HTTPS. This is the easiest way on a VPS.
2. **Through your own reverse proxy** on the same host, pointed at `http://127.0.0.1:3000` (see [behind your own reverse proxy](#behind-your-own-reverse-proxy)).

For path 1, first:

1. Point a DNS record (for example `squash.example.com`) at the host.
2. Open ports 80 and 443 to the internet (Let's Encrypt and GitHub need to reach them).

Then, **from a clone of the repository** (builds the image on your machine; works before any image is published):

```sh
git clone https://github.com/logikaljay/squash && cd squash

cat > .env <<EOF
SQUASH_URL=https://squash.example.com
SQUASH_SECRET=$(openssl rand -hex 32)
EOF
chmod 600 .env

docker compose --profile caddy up -d --build     # path 1: with Caddy and HTTPS
# docker compose up -d --build                   # path 2: squash only, for your own proxy
docker compose logs squash | grep -E 'setup\?token=|claim='
```

Or **with only the Compose file**, using the published image (nothing is built):

```sh
mkdir squash && cd squash
curl -fsSLO https://raw.githubusercontent.com/logikaljay/squash/main/docker-compose.yml
# create .env as above; optionally pin the image: SQUASH_IMAGE=ghcr.io/logikaljay/squash:1.2.3
docker compose --profile caddy up -d
docker compose logs squash | grep -E 'setup\?token=|claim='
```

Then open the setup link from the log and continue with [first run](#first-run-the-github-app). With Caddy, everything happens at `SQUASH_URL`.

- `SQUASH_URL` is the address people and GitHub will use. With Caddy it must start with `https://` and use the domain from step 1: Caddy uses it as its site address, so the certificate, the proxy and squash always agree on the URL.
- `SQUASH_SECRET` encrypts everything secret squash stores. **Keep a copy somewhere safe**, together with your backups. If you lose it or it changes, squash can't decrypt the stored GitHub App credentials or provider keys.
- squash is on `127.0.0.1:3000` of the host either way (`SQUASH_HOST_PORT` changes the port), so `curl -s http://127.0.0.1:3000/api/health` should answer `{"ok":true,"db":"ok",…}`.
- **Just trying it on this machine?** Set `SQUASH_URL=http://localhost:3000`, run `docker compose up -d --build` without Caddy, and open <http://localhost:3000>. GitHub can't deliver webhooks to it; see [trying it on a laptop](#trying-it-on-a-laptop).

What the Compose file sets up:

- the `squash-data` named volume at `/data`,
- `restart: unless-stopped` and a health check on `/api/health`,
- a read-only root filesystem with a tmpfs at `/tmp`, all capabilities dropped and `no-new-privileges`,
- a 40-second stop grace period, so running reviews can finish,
- log rotation (5 × 10 MB).

Everyday commands:

```sh
docker compose ps                    # health status
docker compose logs -f squash        # logs
docker compose pull && docker compose up -d    # upgrade a published image (see "Upgrades")
git pull && docker compose up -d --build       # upgrade a build from a clone
docker compose down                  # stop; the data volume is kept
```

Never run `docker compose down -v` unless you mean to delete the database.

## Plain `docker run`

Without Compose (replace the image with `squash` after `docker build -t squash .` in a clone, until a release is published):

```sh
docker run -d --name squash \
  --env-file .env \
  -p 127.0.0.1:3000:3000 \
  -v squash-data:/data \
  --restart unless-stopped \
  --stop-timeout 40 \
  --read-only --tmpfs /tmp:rw,nosuid,nodev,size=1g \
  --cap-drop ALL --security-opt no-new-privileges:true \
  ghcr.io/logikaljay/squash:latest

docker logs squash 2>&1 | grep -E 'setup\?token=|claim='
```

- `-p 127.0.0.1:3000:3000` keeps squash reachable from this host only. Put a reverse proxy with HTTPS in front of it ([next section](#behind-your-own-reverse-proxy)).
- `--stop-timeout 40`: when stopped, squash finishes running reviews for up to 25 seconds before putting them back in the queue. Docker's default of 10 seconds cuts that short.
- `--read-only`, `--tmpfs /tmp`, `--cap-drop ALL`, `no-new-privileges`: squash reviews code from pull requests, which is attacker-controlled input, so the container gets no more than it needs. It works without these flags too. See [security](#security).

## Behind your own reverse proxy

Any reverse proxy works. Three things matter:

1. **The public URL must equal `SQUASH_URL`**: same scheme, host and port. squash serves from the root of the host; a path prefix like `https://example.com/squash/` is not supported.
2. **Pass the request through unchanged**: keep the `Host` header and don't strip `Origin`, `Sec-Fetch-*` or cookies.
3. **Allow large request bodies** on `/api/webhooks/github`. GitHub's payloads can be several MB; squash accepts up to 25 MB. nginx's default of 1 MB is too small.
4. **Leave squash's response headers alone.** squash sets its own security headers (HSTS when `SQUASH_URL` is `https://`, a Content Security Policy, `X-Frame-Options`, `Referrer-Policy`, …). Don't override them in the proxy.

nginx:

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name squash.example.com;
    # ssl_certificate / ssl_certificate_key …

    client_max_body_size 26m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Caddy (outside Compose, on the same host):

```caddyfile
squash.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

Traefik, HAProxy and cloud load balancers need nothing special beyond the body size. The webhook receiver answers within about 8 seconds, so default timeouts are fine.

## Kubernetes

Plain manifests with a `kustomization.yaml` are in [`deploy/k8s/`](../deploy/k8s):

| File | What it is |
| --- | --- |
| `namespace.yaml` | The `squash` namespace, with the `restricted` Pod Security Standard enforced |
| `configmap.yaml` | Non-secret settings (`SQUASH_URL`, …) |
| `secret.yaml` | Template for `SQUASH_SECRET` (and optional `GITHUB_APP_*`) |
| `statefulset.yaml` | squash: one replica, a 10 Gi volume, probes, resources, hardened security context |
| `service.yaml` | ClusterIP Service on port 80 |
| `ingress.yaml` | An example `Ingress` for any controller (cert-manager annotation optional); adapt it to your cluster |
| `httproute.yaml` | The Gateway API alternative: an example `HTTPRoute` to a Gateway you already run. Not applied by default |
| `networkpolicy.yaml` | Optional example: ingress only from your ingress controller or Gateway; egress DNS + HTTPS to the internet, not to private ranges or the metadata endpoint |

Why a StatefulSet with one replica: SQLite is a file on one volume, and the worker runs in the web process. A StatefulSet never starts the replacement pod before the old one has stopped, so an upgrade can't run two pods against one database. Don't raise `replicas`, and don't convert it to a Deployment.

1. Get the manifests (clone the repository, or copy `deploy/k8s/`).
2. Edit `configmap.yaml`: set `SQUASH_URL` to your public URL.
3. Route traffic to it, with **one** of:
   - `ingress.yaml`: set `ingressClassName` (marked `change-me`), the host (the same as in `SQUASH_URL`) and TLS. Your controller must accept **request bodies up to about 25 MB** (GitHub webhooks); some default to 1 MB and answer `413`. How to raise it is controller-specific, usually an annotation; the file says where.
   - `httproute.yaml` (Gateway API): set the Gateway in `parentRefs` and the host, and replace `ingress.yaml` with `httproute.yaml` in `kustomization.yaml`. The same 25 MB body limit applies; Gateway API has no standard field for it, so check your implementation.
4. Provide the secret. Either fill in `secret.yaml`, or (better, and required if the manifests live in git) create it yourself and remove `secret.yaml` from `kustomization.yaml`:

   ```sh
   kubectl create namespace squash
   kubectl -n squash create secret generic squash-secrets \
     --from-literal=SQUASH_SECRET="$(openssl rand -hex 32)"
   ```

   Keep a copy of that value outside the cluster. Sealed Secrets, External Secrets and SOPS work too; the pod just needs a Secret named `squash-secrets`.
5. Pin the image: set `newTag` in `kustomization.yaml` to a release.
6. Check the storage class. The claim is `ReadWriteOnce`, 10 Gi, from the default class. It must be block storage (not NFS). Set `storageClassName` in `statefulset.yaml` if needed; `ReadWriteOncePod` is an even stronger guarantee if your CSI driver supports it.
7. Apply and find the setup link:

   ```sh
   kubectl apply -k deploy/k8s
   kubectl -n squash rollout status statefulset/squash
   kubectl -n squash logs squash-0 | grep -E 'setup\?token=|claim='
   ```

Before DNS and TLS are ready you can look around with `kubectl -n squash port-forward svc/squash 3000:80`, but finish first-run setup on the real `SQUASH_URL`.

Notes:

- **Termination**: `terminationGracePeriodSeconds: 45` covers the worker's 25-second drain.
- **Probes**: startup, readiness and liveness all use `GET /api/health`. The startup probe allows 5 minutes for migrations on upgrade.
- **Resources**: requests 250m CPU / 512 Mi, memory limit 2 Gi, no CPU limit. Add about 512 Mi per extra concurrent review if you raise `SQUASH_REVIEW_CONCURRENCY` with the subscription providers. A large PR is [reviewed in parts](how-it-works.md#large-pull-requests), up to `SQUASH_REVIEW_PART_CONCURRENCY` (3) at a time, and with a subscription provider each running part is its own CLI process: budget for that if your team opens big PRs.
- **Security context**: non-root (uid/gid 10001, `fsGroup` 10001 so the volume is writable), read-only root filesystem, all capabilities dropped, no privilege escalation, `RuntimeDefault` seccomp, no service account token. `/tmp` is an `emptyDir`.
- **Changing configuration**: `kubectl -n squash rollout restart statefulset/squash` after editing the ConfigMap or Secret.
- **Claude subscription**: uncomment `SQUASH_INSTALL_CLAUDE_CODE: "1"` in `configmap.yaml`; see [using a Claude subscription](#using-a-claude-subscription).

## First run: the GitHub App

squash talks to GitHub through a GitHub App that you own. You set it up once per instance, on the setup page. While no App is configured, squash prints a one-time link to it at every start:

```
[squash] The GitHub App is not configured yet. Open this link to set it up:

    https://squash.example.com/setup?token=…
```

Open it and choose one of two ways:

- **Create a new GitHub App** (recommended). Choose a name, the owner (your account or an organisation) and whether the App is private or public, and confirm on GitHub. GitHub creates the App with the right permissions, events and URLs (all built from `SQUASH_URL`).
- **Use an existing GitHub App**. For an App you already have: one from an earlier install or another server, one your organisation's admins registered, or one you [created by hand](github-app.md#creating-the-app-by-hand). The page lists the URLs, permissions and events it needs; you enter its App ID, client ID, client secret, private key and webhook secret, and squash checks them with GitHub before saving. Wrong credentials are refused; settings you can fix on GitHub later (a missing permission, a webhook pointing elsewhere) are saved with a warning. See [use an existing GitHub App](github-app.md#use-an-existing-github-app) for what it can and can't check.

Either way squash stores the credentials encrypted with `SQUASH_SECRET`. The link stops working once the App is configured. A restart prints a new link and invalidates the old one, so on Kubernetes take the link from the current pod's log.

The setup link is also what makes you the instance's **first user**: only someone who can read the server log can claim a fresh instance, so a stranger who finds it on the internet can't. Sign in from the same browser you ran setup in.

**Or put the App in the environment.** If you'd rather manage the App's credentials as deployment secrets, set all six `GITHUB_APP_*` variables; the setup page is then skipped. Until someone has signed in, squash then prints a first sign-in link at every start instead:

```
[squash] No one has signed in yet. Sign in as this instance's first user with this link:

    https://squash.example.com/api/auth/github?claim=…
```

[The GitHub App](github-app.md#creating-the-app-by-hand) lists every field to fill in on GitHub and [where each variable comes from](github-app.md#or-in-environment-variables).

Then, to your first review:

1. **Sign in with GitHub**: in the browser that ran setup, or with the `?claim=` link above. After the first user, people need an invite (unless `SQUASH_SIGNUPS=open`).
2. **Create a team**, then **connect your organisation** (or personal account). This installs the App; choose which repositories it can see.
3. Under **Settings → Models**, **add a provider** and choose the team's default model. See [providers](providers.md).
4. Under your organisation, **watch a repository**. Nothing is reviewed until you do.
5. **Open a pull request** in that repository. A `squash` check appears, and the review is posted as comments on the PR.

If no check appears, see [webhooks not arriving](#prs-are-never-reviewed-webhooks-not-arriving).

## Using a Claude or ChatGPT subscription

The **ChatGPT subscription** provider works out of the box with the default image: it includes the official Codex CLI. Add the provider under **Settings → Models** and paste the `auth.json` from `codex login` (see [providers](providers.md)). The `-slim` image doesn't include Codex; use the default image for this provider.

### Using a Claude subscription

The **Claude subscription** provider drives Anthropic's official Claude Code CLI, which no published squash image contains: Claude Code is Anthropic's proprietary software, used under [Anthropic's terms](https://www.anthropic.com/legal/commercial-terms), and squash may not redistribute it. Instead, you tell the container to fetch it for you from Anthropic:

```sh
SQUASH_INSTALL_CLAUDE_CODE=1
```

With that set, every start of the container does this before squash starts:

1. If the wanted version is already installed on the data volume and intact, use it. Otherwise:
2. Download the release's `manifest.json` and its signature from `downloads.claude.ai` (Anthropic's own distribution channel), and check the signature against Anthropic's Claude Code release key, which the image carries (fingerprint `31DD DE24 DDFA B679 F42D 7BD2 BAA9 29FF 1A7E CACE`).
3. Download the `claude` binary for the container's CPU and check its SHA-256 against the signed manifest (and, for the version pinned in the image, against the checksum pinned at build time).
4. Install it to `/data/claude-code/<version>/claude` and point `SQUASH_CLAUDE_BIN` at it.

It is about 400 MB, downloaded once per version; restarts reuse it, so a read-only root filesystem is fine. If the download or a check fails, the log says what went wrong and squash starts anyway: everything except the Claude subscription provider works, and that provider's **Test connection** reports the missing CLI. Restart the container to try again. The container needs HTTPS access to `downloads.claude.ai`.

**Docker Compose**: add the line to `.env`, then `docker compose up -d`. **`docker run`**: add `-e SQUASH_INSTALL_CLAUDE_CODE=1`. You should see:

```
[squash] installing Claude Code 2.1.332 (linux-x64) from downloads.claude.ai…
[squash] Claude Code installed: 2.1.332 (Claude Code), at /data/claude-code/2.1.332/claude
```

**Kubernetes**: uncomment `SQUASH_INSTALL_CLAUDE_CODE: "1"` in `deploy/k8s/configmap.yaml`, `kubectl apply -k deploy/k8s`, then `kubectl -n squash rollout restart statefulset/squash`. The binary lives on the pod's volume, so it survives restarts and upgrades of squash. If you use the example NetworkPolicy, it already allows HTTPS to the internet.

Then add the provider under **Settings → Models** with a token from `claude setup-token`, run on any machine where you are signed in to Claude (see [providers](providers.md)).

The version installed is the one this squash release pins and was tested with. `SQUASH_CLAUDE_CODE_VERSION=2.1.340` installs another version instead (2.1.89 or later); use it only if you need a newer CLI before squash pins one. Changing the version downloads it and removes the old one.

Subscription providers are meant for people running squash for themselves. If you run squash as a service for other people, use API-key providers and check Anthropic's and OpenAI's terms.

## Trying it on a laptop

GitHub can't deliver webhooks to `localhost`. For a trial you have two options:

- **A webhook proxy** (simplest). Create a channel at [smee.io](https://smee.io), paste its URL into the setup page's **Webhook proxy URL** field (both setup paths have one; for an existing App, tick **Set the App's webhook on GitHub for me** or change the App's webhook URL on GitHub yourself), and forward deliveries to squash:

  ```sh
  npx smee-client --url https://smee.io/<channel> --target http://localhost:3000/api/webhooks/github
  ```

  Keep `SQUASH_URL=http://localhost:3000`. Sign-in and installs work because your browser can reach localhost.
- **A tunnel with a stable public HTTPS URL**, such as Tailscale Funnel, a named Cloudflare Tunnel or ngrok with a reserved domain. Set `SQUASH_URL` to the tunnel URL before you run setup. Avoid tunnels whose URL changes on every start: the App's URLs are fixed when it is created.

Webhook proxies relay payloads through a third party. Use them for trials, not production.

## Security

squash reviews pull requests, so it handles code and text written by people you may not trust. The image and the manifests are set up so that costs nothing:

- **Non-root**: squash runs as uid/gid 10001. Application files in `/app` are owned by root and read-only to it.
- **Read-only root filesystem**: supported and enabled in the Compose file and the Kubernetes manifests. The only writable paths are:

  | Path | What | Persistence |
  | --- | --- | --- |
  | `/data` | Database, git cache, review checkouts, and Claude Code if you [turned it on](#using-a-claude-subscription) | Volume. Back it up |
  | `/tmp` | A private, temporary HOME for each Claude Code / Codex run (deleted after the run) | tmpfs / `emptyDir`. Give it ~1 GB |

- **No capabilities, no privilege escalation**: run with `--cap-drop ALL` and `no-new-privileges` (Kubernetes: `capabilities.drop: [ALL]`, `allowPrivilegeEscalation: false`).
- **No secrets in the image**: everything comes from the environment at run time.
- **Isolated child processes**: git and the CLIs get a minimal environment built from scratch, never squash's own variables (no `SQUASH_SECRET`, no GitHub credentials). git runs with hooks, filters and submodules disabled, and never executes repository code.
- **tini** is PID 1: it passes `SIGTERM` on to squash and reaps processes the CLIs leave behind.

Residual risks are described in the [architecture](architecture.md#8-inference-byo) and [FAQ](faq.md#what-about-prompt-injection-in-a-pr). In short: if you review PRs from untrusted contributors, prefer API-key providers to the subscription CLIs, and run squash on its own (a dedicated container or namespace is enough). The optional Kubernetes NetworkPolicy blocks squash from private networks and the cloud metadata endpoint.

## Backups and restores

What to back up:

1. **`squash.db`** in the data directory: teams, settings, rules, review history, and the encrypted credentials.
2. **`SQUASH_SECRET`**, stored separately (a password manager or secret store). A database backup is useless for credentials without it.

You don't need `repos/`, `work/` or `claude-code/`: they are caches and are rebuilt (Claude Code is downloaded again on the next start).

### Backing up while squash is running

Don't copy `squash.db` with `cp` while squash runs: the database is in WAL mode, and a plain copy can miss recent writes or be inconsistent. Use SQLite's `VACUUM INTO`, which writes a consistent snapshot without stopping squash. The image has no `sqlite3` binary, but Bun has SQLite built in:

```sh
# Docker Compose (with plain Docker: docker exec squash …, docker cp squash:…)
docker compose exec squash bun -e '
  const { Database } = require("bun:sqlite"); const fs = require("node:fs")
  fs.mkdirSync("/data/backups", { recursive: true })
  const out = `/data/backups/squash-${new Date().toISOString().replace(/[:.]/g, "-")}.db`
  const db = new Database("/data/squash.db"); db.exec("PRAGMA busy_timeout = 10000")
  db.run("VACUUM INTO ?", [out]); console.log(out)'
# prints e.g. /data/backups/squash-2026-01-31T03-00-00-000Z.db
docker compose cp squash:/data/backups/squash-2026-01-31T03-00-00-000Z.db ./
docker compose exec squash rm /data/backups/squash-2026-01-31T03-00-00-000Z.db
```

On Kubernetes, run the same `bun -e` script with `kubectl -n squash exec squash-0 -- bun -e '…'`, then `kubectl -n squash cp squash-0:/data/backups/<file> ./<file>`.

Run it from cron or a CI schedule, keep several copies off the host, and test a restore now and then. Volume snapshots (cloud disk or CSI `VolumeSnapshot`) also work: they are crash-consistent, and SQLite recovers from them like from a power cut.

### Restoring

squash must be stopped while you replace the database.

Docker Compose:

```sh
docker compose stop squash
docker compose run --rm --no-deps -v "$PWD:/backup:ro" --entrypoint sh squash -c '
  cp /backup/squash-2026-01-31T03-00-00-000Z.db /data/squash.db.restore &&
  rm -f /data/squash.db-wal /data/squash.db-shm &&
  mv /data/squash.db.restore /data/squash.db'
docker compose start squash
```

Removing `squash.db-wal` and `squash.db-shm` matters: they belong to the old database.

Kubernetes: scale the StatefulSet to 0, mount the volume in a temporary pod, copy the backup in, and scale back up:

```sh
kubectl -n squash scale statefulset/squash --replicas=0
kubectl -n squash wait --for=delete pod/squash-0 --timeout=120s
kubectl -n squash apply -f - <<'EOF'
apiVersion: v1
kind: Pod
metadata: { name: squash-restore }
spec:
  securityContext: { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001, seccompProfile: { type: RuntimeDefault } }
  containers:
    - name: restore
      image: ghcr.io/logikaljay/squash:latest
      command: ["sleep", "3600"]
      securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: [ALL] } }
      volumeMounts: [{ name: data, mountPath: /data }]
  volumes:
    - name: data
      persistentVolumeClaim: { claimName: data-squash-0 }
EOF
kubectl -n squash wait --for=condition=Ready pod/squash-restore
kubectl -n squash cp ./squash-2026-01-31T03-00-00-000Z.db squash-restore:/data/squash.db.restore
kubectl -n squash exec squash-restore -- sh -c 'rm -f /data/squash.db-wal /data/squash.db-shm && mv /data/squash.db.restore /data/squash.db'
kubectl -n squash delete pod squash-restore
kubectl -n squash scale statefulset/squash --replicas=1
```

The restored instance needs the same `SQUASH_SECRET` as the one that made the backup.

## Upgrades

1. Read the release notes.
2. [Back up](#backing-up-while-squash-is-running) the database.
3. Change the image tag and restart:
   - Compose: set `SQUASH_IMAGE=ghcr.io/logikaljay/squash:<new version>` in `.env`, then `docker compose pull && docker compose up -d`.
   - Kubernetes: set `newTag` in `kustomization.yaml`, then `kubectl apply -k deploy/k8s`. The StatefulSet stops the old pod, then starts the new one.

Database migrations run automatically at start-up, before squash serves requests. Startup takes a little longer on an upgrade; the health check and the Kubernetes startup probe allow for that. Migrations only go forward: to roll back, run the previous image **and restore the backup you took before upgrading**. Running an older squash against a database a newer one has migrated is not supported.

Queued and running reviews survive restarts: on shutdown squash finishes what it can within 25 seconds and puts the rest back in the queue, and on start it picks them up again. Webhooks that arrive while squash is down fail; GitHub shows them under **Advanced → Recent deliveries** in the App's settings, where you can redeliver them.

## Monitoring

**Health**: `GET /api/health` returns

```json
{ "ok": true, "db": "ok", "worker": { "running": true, "inFlight": 0 } }
```

with status 200, or 503 with `"db": "error"` when the database can't be queried. `worker.running` is `false` while squash shuts down, or when `SQUASH_WORKER=off`; nothing gets reviewed then. `inFlight` is the number of jobs running right now. The Docker health check and the Kubernetes probes use this endpoint.

Worth alerting on:

- the health check failing, or the container restarting repeatedly;
- `[squash] boot failed`, `unhandled server error` and `Webhook processing failed` in the logs (squash logs to stdout/stderr);
- free space on the data volume (the git cache grows with the number and size of watched repositories);
- failed deliveries under **Advanced → Recent deliveries** in the GitHub App's settings;
- failed reviews on the **Reviews** page of a team (usually a provider problem: an expired key or token, or a rate limit);
- the TLS certificate's expiry, if your proxy doesn't renew it automatically.

## Troubleshooting

### PRs are never reviewed (webhooks not arriving)

Sign-in works, the repository is watched, but no `squash` check appears.

Start on squash's **GitHub connection** page (account menu → **GitHub connection**, `/instance/github`; instance admins only, see [the GitHub App](github-app.md#managing-the-connection-after-setup)). It checks the App with GitHub, compares its webhook address with where it should point, and lists GitHub's recent deliveries next to when squash last received one. A wrong address is fixed there with **Update webhook address**, which also sets squash's webhook secret on GitHub. If that doesn't explain it:

1. On GitHub, open the App's settings → **Advanced → Recent deliveries** (the page shows the same list).
   - **No deliveries at all**: the App isn't installed on that repository, or the repository isn't among the ones you selected when installing. Check the installation's repository access.
   - **Deliveries fail to connect or time out**: GitHub can't reach the webhook URL. It must be `SQUASH_URL/api/webhooks/github`, public, HTTPS with a valid certificate, and not blocked by a firewall. A `localhost` or private `SQUASH_URL` can't work without a [webhook proxy](#trying-it-on-a-laptop).
   - **`401`**: the signature didn't match. The App's webhook secret differs from the one squash has. **Update webhook address** on the GitHub connection page sets squash's secret on GitHub; with `GITHUB_APP_WEBHOOK_SECRET`, that is the value it sets.
   - **`413`**: your reverse proxy rejected the body. Raise its limit (nginx: `client_max_body_size 26m`).
   - **`503`**: squash has no GitHub App configured (see [secret changed](#the-setup-page-appears-again-or-credentials-cannot-be-decrypted)).
   - **`200`**: squash received the delivery. Pull request events are accepted even for repositories it then ignores, so continue with the next step.
2. Check that the repository is **watched** in squash, and that the team has a **default model**.
3. Look at the **Reviews** page and the squash log for skipped or failed reviews. Draft PRs and PRs from outside contributors may be skipped by your settings.

After fixing the cause, use **Redeliver** on a failed delivery, or comment `@squash review` on the PR.

### Wrong `SQUASH_URL`

Symptoms: sign-in ends on GitHub with "The redirect_uri is not associated with this application", or returns to the wrong host; `/setup?error=setup_state_invalid` after creating the App; you are signed out again immediately; links in PR comments point to the wrong place.

`SQUASH_URL` must be exactly the address in the browser's address bar: `https`, the right host, no path, no port unless you use one. Fix it and restart squash.

### Moving squash to a new address

The GitHub App's URLs were built from the old `SQUASH_URL`, and GitHub doesn't update them for you. After changing `SQUASH_URL` and restarting:

1. Open **GitHub connection** in the account menu and click **Update webhook address** (with **This server** chosen): squash points the App's webhook at the new address.
2. Under **Addresses to change on GitHub** the page lists the homepage, callback (`/api/auth/github/callback`) and setup (`/api/github/installed`) URLs for the new address. GitHub has no API for these, so change them in the App's settings (the page links there). Until the callback URL matches, sign-in ends on GitHub with "The redirect_uri is not associated with this application"; if nobody can sign in to reach the page, fix the callback URL by hand first.

### Permission denied on `/data`

```
SQLiteError: unable to open database file   (code: "SQLITE_CANTOPEN")
EACCES: permission denied, mkdir '/data/…'
```

squash runs as uid 10001 and needs to write to `/data`.

- Docker named volumes get the right owner automatically.
- Bind mounts (`-v ./data:/data`) keep the host directory's owner: `sudo chown -R 10001:10001 ./data`.
- Kubernetes: the StatefulSet sets `fsGroup: 10001`. Some volume types (hostPath, some NFS-like drivers) ignore `fsGroup`; fix the ownership on the volume, or use a different storage class.
- A volume mounted read-only (`:ro`) gives the same errors.

### `SQUASH_SECRET is required in production`

The container exits right after starting with this message (or `SQUASH_SECRET must be at least 32 characters`). Set it in `.env` or the Secret: `openssl rand -hex 32`. If squash already has data, use the **same** secret as before, not a new one.

### The setup page appears again, or credentials cannot be decrypted

The log shows `stored GitHub App config could not be decrypted/parsed (SQUASH_SECRET changed?)`, the setup link is printed again, webhooks get `503`, or providers fail with "Provider credentials cannot be decrypted (was SQUASH_SECRET changed?)".

`SQUASH_SECRET` is not the value the data was encrypted with. **Don't create a new App**: that would leave a second GitHub App behind. Put the original secret back and restart. If the original is truly lost, the stored credentials can't be recovered, but the App on GitHub still works: on its settings page generate a new client secret and private key and set a new webhook secret, then open the setup link, choose **Use an existing GitHub App** and enter them. Re-enter every provider's key under **Settings → Models**. Teams, settings, rules and history are not encrypted and are kept.

### "The `claude` CLI is not installed on the squash server" (or `codex`)

- **`claude`**: no image contains Claude Code. Set `SQUASH_INSTALL_CLAUDE_CODE=1` and restart ([using a Claude subscription](#using-a-claude-subscription)). If you did, look at the first lines of the log: a line starting `[squash] Claude Code was NOT installed:` says why (usually no network access to `downloads.claude.ai`, or a `SQUASH_CLAUDE_CODE_VERSION` that doesn't exist).
- **`codex`**: you are using a `-slim` image, or your own build with `INCLUDE_CODEX=false`. Switch to the default image (a tag without `-slim`).
- Outside the image, install the CLI so that it is on squash's `PATH`, or set `SQUASH_CLAUDE_BIN` / `SQUASH_CODEX_BIN` to its absolute path. On Linux, Claude Code also needs `bubblewrap` (`bwrap`) installed; the image has it.

Other CLI errors: "token was rejected" means the Claude token from `claude setup-token` expired or was revoked; run it again and update the provider. For Codex, sign in again with `codex login` and paste the new `auth.json`. `EROFS: read-only file system` when a CLI starts means `/tmp` is not writable: add the tmpfs (`--tmpfs /tmp`) or `emptyDir` from the examples above.

### The setup link says it is invalid or expired

squash restarted after printing it. Every start prints a new link and invalidates the old one. Take the newest link from the log. On Kubernetes, a pod that keeps restarting (failing probes, out of memory) keeps changing the link: fix that first.

### `No migrations found in …`

Only when running from source: start squash from the repository root, or set `SQUASH_MIGRATIONS_DIR` to the `drizzle/` directory. The container image sets it already.

### squash is killed during shutdown or upgrades

If the log shows `SIGTERM received, stopping worker…` and then nothing, the stop timeout was shorter than squash's 25-second drain. Use `--stop-timeout 40` with `docker run`, `stop_grace_period: 40s` in Compose (already set), or `terminationGracePeriodSeconds` ≥ 30 on Kubernetes (45 in the manifests). Reviews cut off this way are not lost: they are re-queued when squash starts again.

### Out of disk space

`repos/` holds a blob-less clone of every repository squash has reviewed; `work/` holds checkouts of reviews in progress (removed when they finish). Grow the volume. Deleting `repos/` while squash is stopped is safe; it is re-fetched on demand.

## Building the image yourself

```sh
git clone https://github.com/logikaljay/squash && cd squash
docker build -t squash .                                      # git + codex, like the published image
docker build -t squash:slim --build-arg INCLUDE_CODEX=false . # neither CLI
docker build -t squash:claude --build-arg INCLUDE_CLAUDE_CODE=true .   # also bake in Claude Code
```

| Build argument | Default | Meaning |
| --- | --- | --- |
| `INCLUDE_CODEX` | `true` | Include the Codex CLI (pinned version, checksum verified). |
| `INCLUDE_CLAUDE_CODE` | `false` | Bake in the Claude Code CLI (pinned version; the signed manifest and the checksum are verified at build time). **For an image you build for your own use only.** Don't push it to a registry other people can pull from: that would redistribute Anthropic's proprietary software. The project's CI never sets it. |

The [`Dockerfile`](../Dockerfile) pins the Bun base image by digest and the CLI versions by checksum, installs dependencies from `bun.lock` with `--frozen-lockfile`, and builds for amd64 and arm64 (`docker buildx build --platform linux/amd64,linux/arm64 …`). With Compose, `docker compose up -d --build` builds from the clone (set `SQUASH_BUILD_INCLUDE_CODEX` / `SQUASH_BUILD_INCLUDE_CLAUDE_CODE` in `.env` for the arguments above) and tags the result with `SQUASH_IMAGE`.

Running without containers is possible too: Bun 1.4, `git`, and the repository. `bun install --frozen-lockfile && bun run build`, then `bun run start` from the repository root with the variables from [configuration](configuration.md) set. Use a dedicated system user, and keep the data directory on a local disk.
