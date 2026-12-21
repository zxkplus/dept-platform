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
#
# Usage:
#   tools/setup-dsh-runtime.sh
#   DSH_RUNTIME_ROOT=/opt/dsh-runtime tools/setup-dsh-runtime.sh
#   tools/setup-dsh-runtime.sh --force   # reinstall dsh packages (keeps node if present)
#
# The large binaries stay outside the repo and must not be committed.
set -euo pipefail

NODE_VERSION="${DSH_NODE_VERSION:-24.22.3}"
DSH_VERSION="${DSH_CLI_VERSION:-0.3.0-rc.4}"
RUNTIME_ROOT="${DSH_RUNTIME_ROOT:-${XDG_DATA_HOME:-$HOME/.local/share}/dsh-runtime}"
FORCE=0
if [ "${1:-}" = "--force" ]; then FORCE=1; fi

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
  actual="$(sha256sum "$DOWNLOADS/$NODE_TARBALL" | awk '{ print $1 }')"
  if [ "$actual" != "$expected" ]; then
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
  if [ "$FORCE" = 0 ] && [ -f "$DSH_BIN" ] && [ -f "$DSH_PREFIX/node_modules/@deepseek-ai/dsh-im-bundle/package.json" ]; then
    local current
    current="$("$NODE_BIN" -e '
const fs = require("fs");
const read = p => { try { return JSON.parse(fs.readFileSync(p, "utf8")).version } catch { return "" } };
console.log(read(process.argv[1] + "/@deepseek-ai/dsh/package.json") + " " + read(process.argv[1] + "/@deepseek-ai/dsh-im-bundle/package.json"));
' "$DSH_PREFIX/node_modules")"
    if [ "$current" = "${DSH_VERSION} ${DSH_VERSION}" ]; then
      echo "@deepseek-ai/dsh + dsh-im-bundle ${DSH_VERSION} already installed at $DSH_PREFIX"
      return
    fi
  fi
  echo "installing @deepseek-ai/dsh@${DSH_VERSION} + dsh-im-bundle@${DSH_VERSION} into $DSH_PREFIX ..."
  rm -rf "$DSH_PREFIX"
  mkdir -p "$DSH_PREFIX" "$RUNTIME_ROOT/home" "$RUNTIME_ROOT/npm-cache"
  # npm needs a writable HOME/cache; keep them under the runtime root so setup does not touch ~/.npm.
  # dsh-im-bundle is installed beside the CLI because the PoC profile loads it; its dependencies also
  # provide the @deepseek-ai/* packages the local dsh-mattermost package imports in tests.
  HOME="$RUNTIME_ROOT/home" npm_config_cache="$RUNTIME_ROOT/npm-cache" \
    PATH="$NODE_DIR/bin:$PATH" \
    "$NODE_BIN" "$NPM_CLI" install --prefix "$DSH_PREFIX" \
      --no-audit --no-fund --loglevel=warn \
      "@deepseek-ai/dsh@${DSH_VERSION}" \
      "@deepseek-ai/dsh-im-bundle@${DSH_VERSION}"
  if [ ! -f "$DSH_BIN" ]; then
    echo "setup-dsh-runtime: dsh entry missing after install: $DSH_BIN" >&2
    exit 1
  fi
  if [ ! -f "$DSH_PREFIX/node_modules/@deepseek-ai/dsh-im-bundle/package.json" ]; then
    echo "setup-dsh-runtime: dsh-im-bundle missing after install" >&2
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
const info = {
  installedAt: new Date().toISOString(),
  node: { version: process.argv[4], executable: path.join(root, process.argv[2], "bin/node") },
  dsh: { version: dshPkg.version, entry: path.join(root, process.argv[3], "node_modules/@deepseek-ai/dsh/lib/bin.js") },
  imBundle: { version: imPkg.version },
  engine: dshPkg.engines,
  root,
};
fs.writeFileSync(path.join(root, "runtime.json"), JSON.stringify(info, null, 2) + "\n");
console.log(JSON.stringify(info, null, 2));
' "$RUNTIME_ROOT" "node-v${NODE_VERSION}-linux-${NODE_ARCH}" "dsh-${DSH_VERSION}" "v${NODE_VERSION}"

echo
echo "installed. Launch from the repository root with:"
echo "  DSH_HOME=/tmp/dsh-mm-rc4/home tools/dsh --version"
