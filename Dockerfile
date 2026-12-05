# syntax=docker/dockerfile:1.7
#
# squash container image.
#
#   docker build -t squash .                                              # git + codex (what CI publishes)
#   docker build -t squash:slim --build-arg INCLUDE_CODEX=false .         # neither CLI (API-key providers)
#   docker build -t squash:claude --build-arg INCLUDE_CLAUDE_CODE=true .  # also bake in Claude Code
#
# Claude Code is proprietary software of Anthropic and is NOT redistributed in published images.
# INCLUDE_CLAUDE_CODE=true is for an image you build for your own use; never publish one (CI never
# sets it). Published images instead install it on request at container start, from Anthropic,
# into the data volume: SQUASH_INSTALL_CLAUDE_CODE=1 (deploy/docker/entrypoint.sh).
#
# One process (Bun) serves the app and runs the job worker. State lives in /data (SQLite database,
# repo cache, review checkouts, the optional Claude Code install): mount a volume there and run
# exactly ONE container per volume. See docs/self-hosting.md.
#
# Layout of the final image:
#   /app            app root and working directory (read-only, owned by root)
#     dist/         built client assets + server bundle
#     src/          source tree (the CLI engines spawn src/server/inference/cli/workspace-mcp.ts
#                   with `bun` from here)
#     node_modules/ production dependencies only (type declarations and source maps removed)
#     drizzle/      SQL migrations, applied at boot
#   /data           SQUASH_DATA_DIR, the only persistent writable path (uid 10001)
#   /tmp            scratch space for CLI runs (mount a tmpfs when the root filesystem is read-only)
#   /usr/local/share/squash/   Claude Code pin + Anthropic's release signing key (for the opt-in)
#
# The JavaScript stages run on the build machine's platform ($BUILDPLATFORM): their output is
# architecture independent, and prod dependencies are resolved for the target CPU with --cpu. Only
# the final stage runs as the target architecture, which keeps multi-arch builds fast under QEMU.

ARG BUN_IMAGE=oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18
ARG BUN_SLIM_IMAGE=oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643

# true: include the Codex CLI (Apache-2.0) for the ChatGPT subscription provider. false: leave it out.
ARG INCLUDE_CODEX=true
# true: bake the Claude Code CLI into the image. For images you build for yourself ONLY (see above).
ARG INCLUDE_CLAUDE_CODE=false

# Pinned CLI versions. To bump one, update the version and both checksums:
#   Claude Code: curl -fsSL https://downloads.claude.ai/claude-code-releases/<version>/manifest.json
#                → .platforms["linux-x64"].checksum and .platforms["linux-arm64"].checksum
#                (the build verifies that manifest's signature too; `…/stable` names the current
#                stable version)
#   Codex:       gh release view rust-v<version> -R openai/codex --json assets \
#                  --jq '.assets[] | select(.name|test("^codex-(x86_64|aarch64)-unknown-linux-musl.zst$")) | [.name,.digest]'
# Then rebuild and check that the flags in src/server/inference/cli/*.ts still exist (`claude --help`,
# `codex exec --help`), e.g. with SQUASH_CLI_E2E=1 bun test src/server/inference/cli/cli-e2e.test.ts.
# renovate: datasource=npm depName=@anthropic-ai/claude-code
ARG CLAUDE_CODE_VERSION=2.1.332
ARG CLAUDE_CODE_SHA256_LINUX_X64=a2df1f41bb00250992926420d0063f89b127cb81abdd284dbefb80c50ff1d026
ARG CLAUDE_CODE_SHA256_LINUX_ARM64=50c305fcb8912851ce774429131d94ed6f84edbe3d8d0ed7a59dade5d893acc0
# Fingerprint of "Anthropic Claude Code Release Signing <security@anthropic.com>", as published at
# https://code.claude.com/docs/en/setup#binary-integrity-and-code-signing
ARG CLAUDE_CODE_KEY_FINGERPRINT=31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE
# renovate: datasource=github-releases depName=openai/codex extractVersion=^rust-v(?<version>.+)$
ARG CODEX_VERSION=0.171.0
ARG CODEX_SHA256_AMD64=0fd9ae1125788932131a29e296c4fef9995fc4f0c2a2ef6161221786e45ffa8c
ARG CODEX_SHA256_ARM64=4115fd4413219f26bd95a325be0f1f719209850ce2087846acf88b4fbb30e846

# ── dependencies (all, for the build) ──────────────────────────────────────────────────────────────
FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile

# ── production dependencies, resolved for the target CPU ──────────────────────────────────────────
FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS prod-deps
ARG TARGETARCH
WORKDIR /app
COPY package.json bun.lock ./
# Type declarations and source maps are never read at run time (~150 MB of the tree).
RUN --mount=type=cache,target=/root/.bun/install/cache \
    case "${TARGETARCH:-amd64}" in \
      amd64) cpu=x64 ;; arm64) cpu=arm64 ;; *) echo "unsupported TARGETARCH ${TARGETARCH}" >&2; exit 1 ;; \
    esac && \
    bun install --frozen-lockfile --production --os=linux --cpu="$cpu" && \
    find node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -delete

# ── build ──────────────────────────────────────────────────────────────────────────────────────────
FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN bun run build

# ── tools for fetching and verifying CLIs (build machine only) ────────────────────────────────────
FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS fetcher
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl gnupg gpgv zstd \
    && rm -rf /var/lib/apt/lists/*

# Anthropic's Claude Code release signing key (deploy/docker/claude-code-release-key.asc), checked
# against the pinned fingerprint and converted to the binary keyring gpgv reads.
FROM fetcher AS claude-key
ARG CLAUDE_CODE_KEY_FINGERPRINT
COPY deploy/docker/claude-code-release-key.asc /tmp/key.asc
RUN set -eu; \
    fprs="$(gpg --batch --show-keys --with-colons /tmp/key.asc | awk -F: '$1 == "fpr" { print $10 }')"; \
    primary="$(echo "$fprs" | head -n1)"; \
    if [ "$primary" != "$CLAUDE_CODE_KEY_FINGERPRINT" ]; then \
      echo "Claude Code release key fingerprint is '$primary', expected $CLAUDE_CODE_KEY_FINGERPRINT" >&2; exit 1; \
    fi; \
    mkdir -p /out && gpg --batch --dearmor </tmp/key.asc >/out/claude-code-keyring.gpg

# ── Codex CLI (pinned version, verified checksum) ──────────────────────────────────────────────────
FROM fetcher AS codex-true
ARG TARGETARCH
ARG CODEX_VERSION
ARG CODEX_SHA256_AMD64
ARG CODEX_SHA256_ARM64
WORKDIR /out
RUN set -eu; \
    case "${TARGETARCH:-amd64}" in \
      amd64) triple=x86_64-unknown-linux-musl;  sha="$CODEX_SHA256_AMD64" ;; \
      arm64) triple=aarch64-unknown-linux-musl; sha="$CODEX_SHA256_ARM64" ;; \
      *) echo "unsupported TARGETARCH ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --proto '=https' --retry 3 -o codex.zst \
      "https://github.com/openai/codex/releases/download/rust-v${CODEX_VERSION}/codex-${triple}.zst"; \
    echo "${sha}  codex.zst" | sha256sum -c -; \
    zstd -d -q --rm codex.zst -o codex; \
    chmod 0755 codex

FROM scratch AS codex-false
WORKDIR /out

# ── Claude Code CLI: only for images you build for yourself (INCLUDE_CLAUDE_CODE=true) ─────────────
FROM fetcher AS claude-true
ARG TARGETARCH
ARG CLAUDE_CODE_VERSION
ARG CLAUDE_CODE_SHA256_LINUX_X64
ARG CLAUDE_CODE_SHA256_LINUX_ARM64
COPY --from=claude-key /out/claude-code-keyring.gpg /tmp/keyring.gpg
WORKDIR /out
RUN set -eu; \
    case "${TARGETARCH:-amd64}" in \
      amd64) platform=linux-x64;   sha="$CLAUDE_CODE_SHA256_LINUX_X64" ;; \
      arm64) platform=linux-arm64; sha="$CLAUDE_CODE_SHA256_LINUX_ARM64" ;; \
      *) echo "unsupported TARGETARCH ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    base="https://downloads.claude.ai/claude-code-releases/${CLAUDE_CODE_VERSION}"; \
    curl -fsSL --proto '=https' --retry 3 -o /tmp/manifest.json "$base/manifest.json"; \
    curl -fsSL --proto '=https' --retry 3 -o /tmp/manifest.json.sig "$base/manifest.json.sig"; \
    gpgv --keyring /tmp/keyring.gpg /tmp/manifest.json.sig /tmp/manifest.json; \
    grep -q "\"checksum\": *\"${sha}\"" /tmp/manifest.json; \
    curl -fsSL --proto '=https' --retry 3 -o claude "$base/${platform}/claude"; \
    echo "${sha}  claude" | sha256sum -c -; \
    chmod 0755 claude

FROM scratch AS claude-false
WORKDIR /out

FROM codex-${INCLUDE_CODEX} AS codex
FROM claude-${INCLUDE_CLAUDE_CODE} AS claude

# ── runtime ────────────────────────────────────────────────────────────────────────────────────────
FROM ${BUN_SLIM_IMAGE} AS runtime

ARG VERSION=dev
ARG REVISION=unknown
ARG INCLUDE_CODEX
ARG INCLUDE_CLAUDE_CODE
ARG CLAUDE_CODE_VERSION
ARG CLAUDE_CODE_SHA256_LINUX_X64
ARG CLAUDE_CODE_SHA256_LINUX_ARM64
LABEL org.opencontainers.image.title="squash" \
      org.opencontainers.image.description="Self-hostable AI code reviewer for GitHub pull requests. Bring your own inference." \
      org.opencontainers.image.url="https://github.com/logikaljay/squash" \
      org.opencontainers.image.source="https://github.com/logikaljay/squash" \
      org.opencontainers.image.documentation="https://github.com/logikaljay/squash/blob/main/docs/self-hosting.md" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      dev.squash.codex="${INCLUDE_CODEX}" \
      dev.squash.claude-code="${INCLUDE_CLAUDE_CODE}"

# git: review checkouts. tini: PID 1 that forwards SIGTERM and reaps orphaned children of the CLIs.
# ca-certificates: HTTPS for git and curl. curl + gpgv: the opt-in Claude Code install at start.
# bubblewrap: Claude Code refuses to start without `bwrap` on Linux when squash asks it to scrub
# its subprocesses' environment (CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1). Not setuid; inside an
# unprivileged container it cannot create namespaces, and squash's own `env -i` launcher is what
# keeps secrets out of the workspace tool server (src/server/inference/cli/mcp.ts).
RUN apt-get update \
    && apt-get install -y --no-install-recommends git tini ca-certificates curl gpgv bubblewrap \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* /var/log/apt /var/log/dpkg.log \
    && groupadd --system --gid 10001 squash \
    && useradd --system --uid 10001 --gid 10001 --home-dir /data --no-create-home --shell /usr/sbin/nologin squash \
    && mkdir -p /data /usr/local/share/squash \
    && chown 10001:10001 /data \
    && chmod 0750 /data \
    && printf 'CLAUDE_CODE_VERSION=%s\nCLAUDE_CODE_SHA256_LINUX_X64=%s\nCLAUDE_CODE_SHA256_LINUX_ARM64=%s\n' \
         "$CLAUDE_CODE_VERSION" "$CLAUDE_CODE_SHA256_LINUX_X64" "$CLAUDE_CODE_SHA256_LINUX_ARM64" \
         > /usr/local/share/squash/claude-code.pin

COPY --from=claude-key /out/claude-code-keyring.gpg /usr/local/share/squash/claude-code-keyring.gpg
COPY --chmod=0755 deploy/docker/entrypoint.sh /usr/local/bin/squash-entrypoint
COPY --from=codex /out/ /usr/local/bin/
COPY --from=claude /out/ /usr/local/bin/

WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json tsconfig.json serve.ts ./
COPY drizzle ./drizzle
COPY src ./src

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    SQUASH_DATA_DIR=/data \
    SQUASH_MIGRATIONS_DIR=/app/drizzle \
    HOME=/tmp \
    TMPDIR=/tmp \
    BUN_RUNTIME_TRANSPILER_CACHE_PATH=0

USER 10001:10001
VOLUME ["/data"]
EXPOSE 3000

# The worker drains in-flight jobs for up to 25 s after SIGTERM: give the container at least 35 s
# (`docker stop -t 35`, compose `stop_grace_period`, k8s `terminationGracePeriodSeconds`).
STOPSIGNAL SIGTERM

# start-period covers migrations and, with SQUASH_INSTALL_CLAUDE_CODE=1, the first download.
HEALTHCHECK --interval=30s --timeout=5s --start-period=3m --start-interval=5s --retries=3 \
    CMD ["bun", "-e", "fetch(`http://127.0.0.1:${process.env.PORT||3000}/api/health`).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/squash-entrypoint"]
CMD ["bun", "serve.ts"]
