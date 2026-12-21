#!/usr/bin/env bash
# Restore a DSH_MATTERMOST_HOME backup into a NEW/EMPTY target directory, then
# rebuild profile dependencies and strictly validate the composed profile.
#
# It never stops/starts a service and never touches the production desktop
# DSH_HOME (~/.dsh). It also refuses to overwrite a non-empty target: restore to
# a staging directory, verify, then swap directories during the approved
# maintenance window (see docs/dsh-mattermost-production-runbook.md §8.2).
#
# The backup deliberately excludes profiles/*/node_modules (reproducible from
# pnpm-lock.yaml). This script runs the required `tools/dsh plugin ... install`
# and treats a non-empty --dump-config stderr or missing Mattermost rows as a
# failure, because --dump-config can exit 0 while silently skipping the local
# bundle when node_modules is absent (F5).
#
# Network: `plugin install` is pnpm install in the profile. With a warm pnpm
# store it works offline; otherwise it needs registry access. Pass --offline to
# require a fully populated store; it then fails instead of using the network.
#
# Usage:
#   deploy/dsh-mattermost/scripts/restore.sh \
#     --backup backups/dsh-mattermost-home-<ts>.tar.gz \
#     --target /home/industai/.local/share/dsh-mattermost/home.restored-<ts>
#   ... [--profile mattermost-prod] [--repo <checkout>] [--offline]
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/../../.." && pwd)"
BACKUP=""
TARGET=""
PROFILE="mattermost-prod"
RUNTIME_ROOT="${DSH_RUNTIME_ROOT:-${HOME:-/home/industai}/.local/share/dsh-runtime}"
OFFLINE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --backup) BACKUP="${2:?--backup requires a file}"; shift 2 ;;
    --target) TARGET="${2:?--target requires a directory}"; shift 2 ;;
    --profile) PROFILE="${2:?--profile requires a name}"; shift 2 ;;
    --repo) REPO_ROOT="$(cd -- "${2:?--repo requires a directory}" && pwd)"; shift 2 ;;
    --offline) OFFLINE=1; shift ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "restore: unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$BACKUP" ] || [ -z "$TARGET" ]; then
  echo "restore: --backup <archive> and --target <new-empty-dir> are required" >&2
  exit 2
fi
if [ ! -f "$BACKUP" ]; then
  echo "restore: backup not found: $BACKUP" >&2
  exit 1
fi
if [ ! -x "$REPO_ROOT/tools/dsh" ]; then
  echo "restore: tools/dsh not found under $REPO_ROOT" >&2
  exit 1
fi

TARGET_REAL="$(realpath -m -- "$TARGET")"
PROD_HOME="$(realpath -m -- /home/industai/.dsh)"
case "$TARGET_REAL" in
  "$PROD_HOME"|"$PROD_HOME"/*)
    echo "restore: refusing to restore into the production desktop DSH_HOME ($PROD_HOME)" >&2
    exit 2 ;;
esac
if [ -e "$TARGET_REAL" ]; then
  if [ ! -d "$TARGET_REAL" ] || [ -n "$(ls -A "$TARGET_REAL" 2>/dev/null)" ]; then
    echo "restore: target must be absent or empty: $TARGET_REAL" >&2
    exit 2
  fi
else
  mkdir -p "$TARGET_REAL"
fi
umask 077
chmod 700 "$TARGET_REAL"

# Verify the archived checksum when the backup script's .sha256 sidecar exists.
# Compare hashes directly so moving the archive (or using a relative path) works.
if [ -f "$BACKUP.sha256" ]; then
  expected="$(awk 'NR==1 {print $1}' "$BACKUP.sha256")"
  actual="$(sha256sum "$BACKUP" | awk '{print $1}')"
  if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
    echo "restore: sha256 mismatch for $BACKUP (expected $expected, got $actual)" >&2
    exit 1
  fi
fi
tar -C "$TARGET_REAL" -xzf "$BACKUP"
chmod 700 "$TARGET_REAL"

PROFILE_DIR="$TARGET_REAL/profiles/$PROFILE"
if [ ! -f "$PROFILE_DIR/package.json" ]; then
  echo "restore: profile $PROFILE not found in backup at $PROFILE_DIR" >&2
  exit 1
fi

install_args=(install)
if [ "$OFFLINE" = 1 ]; then install_args+=(--offline); fi
echo "restore: rebuilding profile dependencies from pnpm-lock.yaml (pnpm ${install_args[*]})..."
DSH_HOME="$TARGET_REAL" DSH_RUNTIME_ROOT="$RUNTIME_ROOT" \
  "$REPO_ROOT/tools/dsh" plugin --profile "$PROFILE" "${install_args[@]}"

out="$(mktemp)"; err="$(mktemp)"
trap 'rm -f "$out" "$err"' EXIT
echo "restore: strict --dump-config validation (exit code + empty stderr + key rows)..."
if ! DSH_HOME="$TARGET_REAL" DSH_RUNTIME_ROOT="$RUNTIME_ROOT" \
     "$REPO_ROOT/tools/dsh" --profile "$PROFILE" --dump-config >"$out" 2>"$err"; then
  echo "restore: --dump-config failed" >&2
  cat "$err" >&2
  exit 1
fi
if [ -s "$err" ]; then
  echo "restore: --dump-config wrote to stderr; refusing to call this restore successful:" >&2
  cat "$err" >&2
  exit 1
fi
for id in im-connector-mattermost mattermost-router preset-mattermost mc-business-tools \
          llm-pi-ai-qwen-token-plan-cn audit-exporter; do
  if ! grep -q -- "- id: $id" "$out"; then
    echo "restore: composed profile is missing required row: $id" >&2
    exit 1
  fi
done

echo "restore: OK ($TARGET_REAL; profile=$PROFILE; dump rows=$(grep -c '^- id:' "$out"))"
echo "restore: no service was stopped/started. Verify/warm up this home before swapping it into production:"
echo "  # inspect and (when approved) stop the service, swap this directory into place, then start"
