#!/usr/bin/env bash
# Prepare a persistent DSH_HOME + mattermost-prod profile without starting anything.
#
# Creates only non-secret directories and the DSH profile (via the pinned rc.4 CLI).
# It does NOT create the Mattermost bot record, does NOT write secrets, does NOT
# install/start systemd units and refuses to touch the production desktop home.
#
# Usage:
#   deploy/dsh-mattermost/scripts/prepare-profile.sh
#   deploy/dsh-mattermost/scripts/prepare-profile.sh --home /tmp/dsh-mm-shadow/home
#   deploy/dsh-mattermost/scripts/prepare-profile.sh --home ... --config-dir .../shadow-config
#   ... --profile mattermost-prod --repo /home/industai/workspace/dept-platform
#
# Layout: without --home (or with the default production home) the runtime dirs stay
# under .../.local/share/dsh-mattermost/ and the config dir is ~/.config/dsh-mattermost.
# For any custom --home (e.g. a shadow home), workspace/outbox/logs/tmp/backups/config
# are derived INSIDE that home so shadow setup never creates or chmods the production
# config/runtime directories; --config-dir overrides only the config directory.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/../../.." && pwd)"
PROFILE="mattermost-prod"
HOME_DIR="${HOME:-/home/industai}/.local/share/dsh-mattermost/home"
IM_BUNDLE_VERSION="0.3.0-rc.4"
CONFIG_DIR=""

while [ $# -gt 0 ]; do
  case "$1" in
    --home) HOME_DIR="${2:?--home requires a directory}"; shift 2 ;;
    --config-dir) CONFIG_DIR="${2:?--config-dir requires a directory}"; shift 2 ;;
    --profile) PROFILE="${2:?--profile requires a name}"; shift 2 ;;
    --repo) REPO_ROOT="$(cd -- "${2:?--repo requires a directory}" && pwd)"; shift 2 ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) echo "prepare-profile: unknown argument: $1" >&2; exit 2 ;;
  esac
done

PRODUCTION_HOME="$(realpath -m -- /home/industai/.dsh)"
HOME_REAL="$(realpath -m -- "$HOME_DIR")"
case "$HOME_REAL" in
  "$PRODUCTION_HOME"|"$PRODUCTION_HOME"/*)
    echo "prepare-profile: refusing to use the production desktop DSH_HOME ($PRODUCTION_HOME)" >&2
    exit 2 ;;
esac

RUNTIME_ROOT="${DSH_RUNTIME_ROOT:-$HOME/.local/share/dsh-runtime}"
PRODUCTION_BASE_HOME="$(realpath -m -- "${HOME:-/home/industai}/.local/share/dsh-mattermost/home")"
if [ "$HOME_REAL" != "$PRODUCTION_BASE_HOME" ]; then
  # Custom/shadow home: keep all runtime dirs (including config) inside the custom home.
  BASE_DIR="$HOME_REAL"
  [ -n "$CONFIG_DIR" ] || CONFIG_DIR="$HOME_REAL/config"
else
  BASE_DIR="$(dirname -- "$HOME_REAL")"
  [ -n "$CONFIG_DIR" ] || CONFIG_DIR="${HOME:-/home/industai}/.config/dsh-mattermost"
fi
WORKSPACE_DIR="$BASE_DIR/workspace"
OUTBOX_DIR="$WORKSPACE_DIR/outbox"
LOGS_DIR="$BASE_DIR/logs"
TMP_DIR="$BASE_DIR/tmp"
BACKUP_DIR="$BASE_DIR/backups"

if [ ! -x "$REPO_ROOT/tools/dsh" ]; then
  echo "prepare-profile: tools/dsh not found under $REPO_ROOT" >&2
  exit 1
fi

version="$(DSH_HOME="$HOME_REAL" DSH_RUNTIME_ROOT="$RUNTIME_ROOT" "$REPO_ROOT/tools/dsh" --version 2>&1)" || {
  echo "prepare-profile: pinned runtime is not ready." >&2
  echo "$version" >&2
  echo "prepare-profile: run tools/setup-dsh-runtime.sh first." >&2
  exit 1
}
if [ "$version" != "0.3.0-rc.4" ]; then
  echo "prepare-profile: expected DSH 0.3.0-rc.4, got: $version" >&2
  exit 1
fi

# The local bundle imports the @deepseek-ai/* packages from its own node_modules
# symlink; link it to the pinned runtime before composing the profile.
NODE_BIN="$RUNTIME_ROOT/node-v24.22.3-linux-x64/bin/node"
if [ ! -x "$NODE_BIN" ]; then
  echo "prepare-profile: pinned Node not found at $NODE_BIN" >&2
  exit 1
fi
(cd "$REPO_ROOT/dsh-mattermost" && DSH_RUNTIME_ROOT="$RUNTIME_ROOT" "$NODE_BIN" scripts/link-runtime.mjs)

umask 077
mkdir -p "$HOME_REAL/profiles" "$WORKSPACE_DIR" "$OUTBOX_DIR" "$LOGS_DIR" "$TMP_DIR" "$BACKUP_DIR" "$CONFIG_DIR"
chmod 700 "$HOME_REAL" "$WORKSPACE_DIR" "$OUTBOX_DIR" "$LOGS_DIR" "$TMP_DIR" "$BACKUP_DIR" "$CONFIG_DIR"

PROFILE_DIR="$HOME_REAL/profiles/$PROFILE"
PROFILE_TEMPLATE_DIR="$REPO_ROOT/deploy/dsh-mattermost/profile"

if [ ! -f "$PROFILE_DIR/package.json" ]; then
  echo "prepare-profile: initializing profile $PROFILE from the shipped web template..."
  DSH_HOME="$HOME_REAL" DSH_RUNTIME_ROOT="$RUNTIME_ROOT" \
    "$REPO_ROOT/tools/dsh" --profile "$PROFILE" --from-default-profile web --dump-config >/dev/null
  if [ ! -f "$PROFILE_DIR/package.json" ]; then
    echo "prepare-profile: profile was not created at $PROFILE_DIR" >&2
    exit 1
  fi
fi

add_bundle_if_missing() {
  local spec="$1" marker="$2"
  if grep -q -- "$marker" "$PROFILE_DIR/package.json"; then
    return 0
  fi
  echo "prepare-profile: adding $spec to profile $PROFILE..."
  DSH_HOME="$HOME_REAL" DSH_RUNTIME_ROOT="$RUNTIME_ROOT" \
    "$REPO_ROOT/tools/dsh" plugin --profile "$PROFILE" add "$spec"
}

# Order matters: the IM bundle must precede the local Mattermost bundle patch layer.
add_bundle_if_missing "@deepseek-ai/dsh-im-bundle@$IM_BUNDLE_VERSION" '"@deepseek-ai/dsh-im-bundle"'
add_bundle_if_missing "link:$REPO_ROOT/dsh-mattermost" '"@local/dsh-mattermost"'

# A profile restored from a backup has package.json/pnpm-lock.yaml but no
# node_modules (backup.sh excludes it). Rebuild from the lock before validation;
# without this, --dump-config can exit 0 while silently skipping the local bundle.
if [ ! -d "$PROFILE_DIR/node_modules" ]; then
  echo "prepare-profile: profile node_modules missing; installing from pnpm-lock.yaml..."
  DSH_HOME="$HOME_REAL" DSH_RUNTIME_ROOT="$RUNTIME_ROOT" \
    "$REPO_ROOT/tools/dsh" plugin --profile "$PROFILE" install
fi

TEMPLATE_PENDING=0
if ! grep -q 'audit-exporter' "$PROFILE_DIR/cordis.patch.yml" 2>/dev/null \
   || ! grep -q 'llm-pi-ai-qwen-token-plan-cn' "$PROFILE_DIR/cordis.patch.yml" 2>/dev/null; then
  # Install the production patch automatically only when the profile patch is the
  # shipped empty layer (comments/blank/[]). Never overwrite a custom patch; leave
  # the template beside it (and fail the validation below until it is merged).
  patch_body="$(sed -e 's/#.*$//' -e '/^[[:space:]]*$/d' "$PROFILE_DIR/cordis.patch.yml" 2>/dev/null || true)"
  if [ -z "$patch_body" ] || [ "$patch_body" = "[]" ]; then
    cp "$PROFILE_TEMPLATE_DIR/cordis.patch.yml" "$PROFILE_DIR/cordis.patch.yml"
    chmod 600 "$PROFILE_DIR/cordis.patch.yml"
    echo "prepare-profile: installed production profile patch template (qwen provider + audit sink)"
  else
    cp "$PROFILE_TEMPLATE_DIR/cordis.patch.yml" "$PROFILE_DIR/cordis.patch.yml.prod-template"
    TEMPLATE_PENDING=1
    echo "prepare-profile: custom profile patch lacks qwen provider/audit sink; template written to $PROFILE_DIR/cordis.patch.yml.prod-template"
  fi
fi

# Validate the composed profile (read-only) and require the PoC rows.  Use a private
# mktemp file (never a predictable /tmp path) and clean it up on exit.
err="$(mktemp)"
trap 'rm -f -- "$err"' EXIT
dump="$(DSH_HOME="$HOME_REAL" DSH_RUNTIME_ROOT="$RUNTIME_ROOT" \
  "$REPO_ROOT/tools/dsh" --profile "$PROFILE" --dump-config 2>"$err")" || {
  echo "prepare-profile: --dump-config failed:" >&2
  cat "$err" >&2
  exit 1
}
if [ -s "$err" ]; then
  echo "prepare-profile: --dump-config wrote warnings to stderr; refusing to continue:" >&2
  cat "$err" >&2
  exit 1
fi
for id in im-connector-mattermost mattermost-router preset-mattermost mc-business-tools \
          llm-pi-ai-qwen-token-plan-cn audit-exporter; do
  if ! printf '%s\n' "$dump" | grep -q -- "- id: $id"; then
    echo "prepare-profile: composed profile is missing row: $id" >&2
    exit 1
  fi
done

echo
echo "prepare-profile: DSH_HOME=$HOME_REAL (dirs: workspace=$WORKSPACE_DIR, outbox=$OUTBOX_DIR, logs=$LOGS_DIR, backups=$BACKUP_DIR, tmp=$TMP_DIR, config=$CONFIG_DIR)"
echo "prepare-profile: profile=$PROFILE verified (--dump-config ok); no service was installed or started."
echo "Next (manually, after review):"
echo "  1) install runtime.env to $CONFIG_DIR/runtime.env (mode 600) from deploy/dsh-mattermost/runtime.env.example"
if [ "$TEMPLATE_PENDING" = 1 ]; then
  echo "  2) merge $PROFILE_DIR/cordis.patch.yml.prod-template into $PROFILE_DIR/cordis.patch.yml (qwen provider + audit sink), then re-run this script"
else
  echo "  2) production profile patch is installed (qwen provider + audit sink); review it before start"
fi
echo "  3) create the Mattermost bot record inside this DSH_HOME (Bots page or reviewed fixture) when ready"
echo "  4) install/start the systemd unit only per docs/dsh-mattermost-production-runbook.md"
