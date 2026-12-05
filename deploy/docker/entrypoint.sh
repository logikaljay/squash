#!/bin/sh
# squash container entrypoint: runs under tini, before the server, as the squash user (uid 10001).
#
# It does one optional thing, then execs the command (default: `bun serve.ts`):
#
#   SQUASH_INSTALL_CLAUDE_CODE=1
#     Download the official Claude Code CLI from Anthropic (downloads.claude.ai, the channel
#     Anthropic documents for installing a specific version), verify it, and install it under the
#     data volume, so the "Claude subscription" provider works. The published images do not
#     contain Claude Code: you fetch it for your own use, under Anthropic's terms.
#
#     Verification: manifest.json for the version must carry a valid detached signature from
#     Anthropic's release key (fingerprint 31DD DE24 DDFA B679 F42D 7BD2 BAA9 29FF 1A7E CACE,
#     shipped in the image), and the binary must match the SHA-256 that manifest lists. For the
#     version pinned in the image, the checksum must also equal the one pinned at build time.
#
#     Installed to $SQUASH_DATA_DIR/claude-code/<version>/claude (survives restarts; works with a
#     read-only root filesystem). An intact install of the wanted version is reused, never
#     downloaded again. Other versions there are removed after a successful install.
#     SQUASH_CLAUDE_BIN is pointed at it unless you set SQUASH_CLAUDE_BIN yourself.
#
#   SQUASH_CLAUDE_CODE_VERSION=2.1.332   (optional) install this version instead of the pinned one.
#
# Any failure is logged and squash starts anyway: everything except the Claude subscription
# provider works, and that provider's "Test connection" reports the missing CLI.
#
# POSIX sh only. Nothing downloaded is ever executed before it is verified.

set -u

PIN_FILE=/usr/local/share/squash/claude-code.pin
KEYRING=/usr/local/share/squash/claude-code-keyring.gpg
RELEASES=https://downloads.claude.ai/claude-code-releases

log() {
  printf '[squash] %s\n' "$*" >&2
}

fail() {
  log "Claude Code was NOT installed: $*"
  log "squash is starting without it. The Claude subscription provider will report the CLI as missing;"
  log "every other provider works. Fix the cause and restart the container to try again."
  [ -n "${staging:-}" ] && rm -rf "$staging"
  return 1
}

fetch() { # url dest
  curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
    --retry 3 --retry-delay 2 --connect-timeout 20 --max-time 900 -o "$2" "$1"
}

sha256_of() {
  sha256sum "$1" | cut -d' ' -f1
}

install_claude_code() {
  staging=''
  # shellcheck disable=SC1090 # root-owned file written at image build time
  [ -r "$PIN_FILE" ] && . "$PIN_FILE"
  pinned_version="${CLAUDE_CODE_VERSION:-}"
  version="${SQUASH_CLAUDE_CODE_VERSION:-$pinned_version}"

  case "$version" in
    '') fail "no version: this image has no pinned Claude Code version; set SQUASH_CLAUDE_CODE_VERSION." ; return 1 ;;
    *[!0-9.]* | .* | *. | *..*) fail "SQUASH_CLAUDE_CODE_VERSION='$version' is not a version number like 2.1.332." ; return 1 ;;
  esac

  case "$(uname -m)" in
    x86_64 | amd64) platform=linux-x64; pinned_sha="${CLAUDE_CODE_SHA256_LINUX_X64:-}" ;;
    aarch64 | arm64) platform=linux-arm64; pinned_sha="${CLAUDE_CODE_SHA256_LINUX_ARM64:-}" ;;
    *) fail "unsupported CPU architecture $(uname -m)." ; return 1 ;;
  esac
  [ "$version" = "$pinned_version" ] || pinned_sha=''

  base="${SQUASH_DATA_DIR:-/data}/claude-code"
  dir="$base/$version"
  bin="$dir/claude"

  # Reuse an intact install of this version.
  if [ -x "$bin" ] && [ -r "$dir/claude.sha256" ]; then
    want="$(cat "$dir/claude.sha256")"
    if [ -n "$want" ] && [ "$(sha256_of "$bin")" = "$want" ]; then
      log "Claude Code $version already installed at $bin"
      use_claude_code "$bin"
      return 0
    fi
    log "the Claude Code $version install at $dir is incomplete or changed; downloading it again"
  fi

  for cmd in curl gpgv sha256sum bun; do
    command -v "$cmd" >/dev/null 2>&1 || { fail "\`$cmd\` is missing from this image." ; return 1 ; }
  done
  [ -r "$KEYRING" ] || { fail "Anthropic's release signing key is missing from this image ($KEYRING)." ; return 1 ; }

  mkdir -p "$base" 2>/dev/null || { fail "cannot create $base (is the data volume mounted and writable by uid $(id -u)?)" ; return 1 ; }
  rm -rf "$base"/.staging.* 2>/dev/null
  staging="$(mktemp -d "$base/.staging.XXXXXX")" || { fail "cannot write to $base." ; return 1 ; }

  log "installing Claude Code $version ($platform) from downloads.claude.ai…"
  fetch "$RELEASES/$version/manifest.json" "$staging/manifest.json" \
    || { fail "could not download $RELEASES/$version/manifest.json (no network, or no such version?)" ; return 1 ; }
  fetch "$RELEASES/$version/manifest.json.sig" "$staging/manifest.json.sig" \
    || { fail "could not download the manifest signature (versions before 2.1.89 are not signed and are not supported)." ; return 1 ; }
  gpgv --homedir "$staging" --keyring "$KEYRING" "$staging/manifest.json.sig" "$staging/manifest.json" >"$staging/gpgv.log" 2>&1 \
    || { cat "$staging/gpgv.log" >&2; fail "the manifest's signature is not a valid signature from Anthropic's release key." ; return 1 ; }

  expected="$(
    MANIFEST="$staging/manifest.json" PLATFORM="$platform" VERSION="$version" \
      bun --no-env-file --config=/dev/null -e '
        const m = JSON.parse(require("node:fs").readFileSync(process.env.MANIFEST, "utf8"))
        const p = m?.platforms?.[process.env.PLATFORM]
        if (m?.version !== process.env.VERSION || p?.binary !== "claude" || !/^[0-9a-f]{64}$/.test(p?.checksum ?? "")) process.exit(1)
        console.log(p.checksum)' 2>/dev/null
  )" || { fail "the signed manifest does not list a $platform binary for version $version." ; return 1 ; }

  if [ -n "$pinned_sha" ] && [ "$expected" != "$pinned_sha" ]; then
    fail "the signed manifest's checksum for $version differs from the one pinned in this image." ; return 1
  fi

  fetch "$RELEASES/$version/$platform/claude" "$staging/claude" \
    || { fail "could not download the Claude Code binary." ; return 1 ; }
  actual="$(sha256_of "$staging/claude")"
  [ "$actual" = "$expected" ] \
    || { fail "checksum mismatch for the downloaded binary (expected $expected, got $actual)." ; return 1 ; }
  chmod 0755 "$staging/claude"

  # Smoke test with an empty environment and a throwaway HOME (no auto-update, nothing persisted).
  mkdir -p "$staging/home"
  reported="$(env -i HOME="$staging/home" TMPDIR="$staging/home" PATH=/usr/local/bin:/usr/bin:/bin \
    DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 "$staging/claude" --version 2>&1)" \
    || { fail "the verified binary does not run on this system: $reported" ; return 1 ; }

  printf '%s\n' "$expected" >"$staging/claude.sha256"
  rm -rf "$dir"
  if ! { mkdir -p "$dir" && mv "$staging/claude" "$staging/claude.sha256" "$staging/manifest.json" "$dir/"; }; then
    fail "could not move the binary into $dir." ; return 1
  fi
  rm -rf "$staging"
  staging=''

  # Keep only this version (each is a few hundred MB).
  for old in "$base"/*; do
    [ -d "$old" ] && [ "$old" != "$dir" ] && rm -rf "$old"
  done

  log "Claude Code installed: $reported, at $bin"
  use_claude_code "$bin"
}

use_claude_code() {
  if [ -n "${SQUASH_CLAUDE_BIN:-}" ] && [ "$SQUASH_CLAUDE_BIN" != "$1" ]; then
    log "SQUASH_CLAUDE_BIN is set ($SQUASH_CLAUDE_BIN), so squash uses that, not $1"
  else
    SQUASH_CLAUDE_BIN="$1"
    export SQUASH_CLAUDE_BIN
  fi
}

case "${SQUASH_INSTALL_CLAUDE_CODE:-}" in
  1 | true) install_claude_code || true ;;
  '' | 0 | false) ;;
  *) log "SQUASH_INSTALL_CLAUDE_CODE='$SQUASH_INSTALL_CLAUDE_CODE' is not 1, true, 0 or false; not installing Claude Code." ;;
esac

exec "$@"
