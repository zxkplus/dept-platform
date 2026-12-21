#!/usr/bin/env bash
# Install a pinned, reproducible official DSH runtime outside the repository.
#
#   Node.js v24.22.3  (official nodejs.org linux-x64 tarball, SHA-256 verified)
#   @deepseek-ai/dsh  0.3.0-rc.4 (official npm package)
#
# Layout (default DSH_RUNTIME_ROOT=$HOME/.local/share/dsh-runtime):
#   node-v24.22.3-linux-x64/bin/node
#   dsh-0.3.0-rc.4/node_modules/@deepseek-ai/dsh/lib/bin.js
#   downloads/                      cached tarball + SHASUMS256.txt
#   runtime.json                    installed versions and paths
#   tools/runtime.lock.json         committed lock: Node SHA + npm lock SHA + key package integrity
#   tools/dsh-runtime/              exact package.json/package-lock.json installed with `npm ci`
#
# Usage:
#   tools/setup-dsh-runtime.sh
#   DSH_RUNTIME_ROOT=/opt/dsh-runtime tools/setup-dsh-runtime.sh
#   tools/setup-dsh-runtime.sh --force   # reinstall dsh packages (keeps node if present)
#
# The large binaries stay outside the repo and must not be committed.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
NODE_VERSION="24.22.3"
DSH_VERSION="0.3.0-rc.4"
# Versions are pinned by tools/runtime.lock.json + tools/dsh-runtime/package-lock.json.
# Environment overrides from the earlier PoC are rejected so setup and tools/dsh cannot drift apart.
if [ "${DSH_NODE_VERSION:-$NODE_VERSION}" != "$NODE_VERSION" ] || [ "${DSH_CLI_VERSION:-$DSH_VERSION}" != "$DSH_VERSION" ]; then
  echo "setup-dsh-runtime: version overrides are disabled; the runtime lock pins Node v${NODE_VERSION} and DSH ${DSH_VERSION}" >&2
  exit 1
fi
PINNED_NODE_TARBALL_SHA256="4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb"
LOCK_FILE="$REPO_ROOT/tools/runtime.lock.json"
LOCK_PACKAGE_JSON="$REPO_ROOT/tools/dsh-runtime/package.json"
LOCK_PACKAGE_LOCK="$REPO_ROOT/tools/dsh-runtime/package-lock.json"
CHECK_SCRIPT="$REPO_ROOT/tools/check-dsh-runtime.mjs"
RUNTIME_ROOT="${DSH_RUNTIME_ROOT:-${XDG_DATA_HOME:-$HOME/.local/share}/dsh-runtime}"
FORCE=0
if [ "${1:-}" = "--force" ]; then FORCE=1; fi

for required in "$LOCK_FILE" "$LOCK_PACKAGE_JSON" "$LOCK_PACKAGE_LOCK" "$CHECK_SCRIPT"; do
  if [ ! -f "$required" ]; then
    echo "setup-dsh-runtime: missing runtime lock/checker file: $required" >&2
    exit 1
  fi
done

case "$(uname -m)" in
  x86_64) NODE_ARCH=x64 ;;
  aarch64|arm64) NODE_ARCH=arm64 ;;
  *) echo "setup-dsh-runtime: unsupported arch $(uname -m)" >&2; exit 1 ;;
esac
if [ "$(uname -s)" != "Linux" ]; then
  echo "setup-dsh-runtime: this pinned installer targets Linux (got $(uname -s))" >&2
  exit 1
fi

NODE_DIR="$RUNTIME_ROOT/node-v${NODE_VERSION}-linux-${NODE_ARCH}"
NODE_BIN="$NODE_DIR/bin/node"
NPM_CLI="$NODE_DIR/lib/node_modules/npm/bin/npm-cli.js"
DSH_PREFIX="$RUNTIME_ROOT/dsh-${DSH_VERSION}"
DSH_BIN="$DSH_PREFIX/node_modules/@deepseek-ai/dsh/lib/bin.js"
DOWNLOADS="$RUNTIME_ROOT/downloads"
NODE_TARBALL="node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"
NODE_URL="https://nodejs.org/dist/v${NODE_VERSION}/${NODE_TARBALL}"
SUMS_URL="https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"

mkdir -p "$RUNTIME_ROOT" "$DOWNLOADS"

install_node() {
  if [ -x "$NODE_BIN" ] && [ "$("$NODE_BIN" --version 2>/dev/null || true)" = "v${NODE_VERSION}" ]; then
    echo "node ${NODE_VERSION} already installed at $NODE_DIR"
    return
  fi
  echo "downloading node v${NODE_VERSION} (${NODE_ARCH})..."
  if [ ! -f "$DOWNLOADS/$NODE_TARBALL" ]; then
    curl -fsSL --retry 3 -o "$DOWNLOADS/$NODE_TARBALL.part" "$NODE_URL"
    mv "$DOWNLOADS/$NODE_TARBALL.part" "$DOWNLOADS/$NODE_TARBALL"
  fi
  if [ ! -f "$DOWNLOADS/SHASUMS256-${NODE_VERSION}.txt" ]; then
    curl -fsSL --retry 3 -o "$DOWNLOADS/SHASUMS256-${NODE_VERSION}.txt" "$SUMS_URL"
  fi
  local expected actual
  expected="$(awk -v f="$NODE_TARBALL" '$2 == f { print $1 }' "$DOWNLOADS/SHASUMS256-${NODE_VERSION}.txt")"
  if [ -z "$expected" ]; then
    echo "setup-dsh-runtime: no SHA-256 entry for $NODE_TARBALL in SHASUMS256.txt" >&2
    exit 1
  fi
  if [ "$expected" != "$PINNED_NODE_TARBALL_SHA256" ]; then
    echo "setup-dsh-runtime: SHASUMS256 entry for $NODE_TARBALL does not match the pinned SHA-256" >&2
    echo "  pinned  $PINNED_NODE_TARBALL_SHA256" >&2
    echo "  fetched $expected" >&2
    exit 1
  fi
  actual="$(sha256sum "$DOWNLOADS/$NODE_TARBALL" | awk '{ print $1 }')"
  if [ "$actual" != "$PINNED_NODE_TARBALL_SHA256" ]; then
    echo "setup-dsh-runtime: checksum mismatch for $NODE_TARBALL" >&2
    echo "  expected $expected" >&2
    echo "  actual   $actual" >&2
    exit 1
  fi
  echo "checksum ok: $actual"
  rm -rf "$NODE_DIR"
  tar -xJf "$DOWNLOADS/$NODE_TARBALL" -C "$RUNTIME_ROOT"
  if [ ! -x "$NODE_BIN" ]; then
    echo "setup-dsh-runtime: node binary missing after extract: $NODE_BIN" >&2
    exit 1
  fi
  "$NODE_BIN" --version
}

install_dsh() {
  if [ "$FORCE" = 0 ] && [ -f "$DSH_BIN" ] \
      && "$NODE_BIN" "$CHECK_SCRIPT" --root "$RUNTIME_ROOT" --quiet; then
    echo "@deepseek-ai/dsh + dsh-im-bundle ${DSH_VERSION} already installed and lock-verified at $DSH_PREFIX"
    return
  fi
  echo "installing @deepseek-ai/dsh@${DSH_VERSION} + dsh-im-bundle@${DSH_VERSION} from the committed npm lock (npm ci) into $DSH_PREFIX ..."
  rm -rf "$DSH_PREFIX"
  mkdir -p "$DSH_PREFIX" "$RUNTIME_ROOT/home" "$RUNTIME_ROOT/npm-cache"
  cp "$LOCK_PACKAGE_JSON" "$DSH_PREFIX/package.json"
  cp "$LOCK_PACKAGE_LOCK" "$DSH_PREFIX/package-lock.json"
  # npm needs a writable HOME/cache; keep them under the runtime root so setup does not touch ~/.npm.
  # dsh-im-bundle is installed beside the CLI because the PoC profile loads it; its dependencies also
  # provide the @deepseek-ai/* packages the local dsh-mattermost package imports in tests.
  # `npm ci` installs exactly the committed package-lock tree (top-level + all transitive versions/integrity).
  (
    cd "$DSH_PREFIX"
    HOME="$RUNTIME_ROOT/home" npm_config_cache="$RUNTIME_ROOT/npm-cache" \
      PATH="$NODE_DIR/bin:$PATH" \
      "$NODE_BIN" "$NPM_CLI" ci --no-audit --no-fund --loglevel=warn
  )
  if [ ! -f "$DSH_BIN" ]; then
    echo "setup-dsh-runtime: dsh entry missing after install: $DSH_BIN" >&2
    exit 1
  fi
  if [ ! -f "$DSH_PREFIX/node_modules/@deepseek-ai/dsh-im-bundle/package.json" ]; then
    echo "setup-dsh-runtime: dsh-im-bundle missing after install" >&2
    exit 1
  fi
  if ! "$NODE_BIN" "$CHECK_SCRIPT" --root "$RUNTIME_ROOT" --quiet; then
    echo "setup-dsh-runtime: installed tree does not match tools/runtime.lock.json" >&2
    exit 1
  fi
}

install_node
install_dsh

"$NODE_BIN" -e '
const fs = require("node:fs");
const path = require("node:path");
const root = process.argv[1];
const dshPkg = JSON.parse(fs.readFileSync(path.join(root, process.argv[3], "node_modules/@deepseek-ai/dsh/package.json"), "utf8"));
const imPkg = JSON.parse(fs.readFileSync(path.join(root, process.argv[3], "node_modules/@deepseek-ai/dsh-im-bundle/package.json"), "utf8"));
const lock = JSON.parse(fs.readFileSync(process.argv[5], "utf8"));
const info = {
  installedAt: new Date().toISOString(),
  node: {
    version: process.argv[4],
    executable: path.join(root, process.argv[2], "bin/node"),
    tarballSha256: lock.node.tarballSha256,
  },
  dsh: { version: dshPkg.version, entry: path.join(root, process.argv[3], "node_modules/@deepseek-ai/dsh/lib/bin.js") },
  imBundle: { version: imPkg.version },
  engine: dshPkg.engines,
  lock: {
    file: "tools/runtime.lock.json",
    npmLock: "tools/dsh-runtime/package-lock.json",
    npmLockSha256: lock.npmLock.sha256,
    keyPackages: Object.keys(lock.keyPackages).length,
  },
  root,
};
fs.writeFileSync(path.join(root, "runtime.json"), JSON.stringify(info, null, 2) + "\n");
console.log(JSON.stringify(info, null, 2));
' "$RUNTIME_ROOT" "node-v${NODE_VERSION}-linux-${NODE_ARCH}" "dsh-${DSH_VERSION}" "v${NODE_VERSION}" "$LOCK_FILE"

echo
echo "installed. Launch from the repository root with:"
echo "  DSH_HOME=/tmp/dsh-mm-rc4/home tools/dsh --version"
