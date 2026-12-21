#!/usr/bin/env bash
# Backup the persistent DSH Mattermost home (state, sessions, credentials).
#
# It reads DSH_HOME and writes outside the repository under the private backup
# directory (0700). The archive may contain the connector bot credential; it is
# created mode 600 and must be stored/encrypted accordingly.
#
# It does NOT touch the running service, the repository, the production desktop
# DSH_HOME, or the Mattermost database. Restore procedure is in
# docs/dsh-mattermost-production-runbook.md.
#
# Usage:
#   deploy/dsh-mattermost/scripts/backup.sh
#   ... --home /home/industai/.local/share/dsh-mattermost/home --backup-dir /path/backups
set -euo pipefail

HOME_DIR="${HOME:-/home/industai}/.local/share/dsh-mattermost/home"
BACKUP_DIR="${HOME:-/home/industai}/.local/share/dsh-mattermost/backups"

while [ $# -gt 0 ]; do
  case "$1" in
    --home) HOME_DIR="${2:?}"; shift 2 ;;
    --backup-dir) BACKUP_DIR="${2:?}"; shift 2 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "backup: unknown argument: $1" >&2; exit 2 ;;
  esac
done

prod_home="$(realpath -m -- /home/industai/.dsh)"
home_real="$(realpath -m -- "$HOME_DIR")"
case "$home_real" in
  "$prod_home"|"$prod_home"/*) echo "backup: refusing to back up the production desktop DSH_HOME" >&2; exit 2 ;;
esac
if [ ! -d "$home_real" ]; then
  echo "backup: DSH_HOME not found: $home_real" >&2
  exit 1
fi

umask 077
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
stamp="$(date +%Y%m%d-%H%M%S)"
out="$BACKUP_DIR/dsh-mattermost-home-$stamp.tar.gz"
tmp="$out.part"

# Profile node_modules are reproducible from tools/setup-dsh-runtime.sh +
# prepare-profile.sh (and are large/links); exclude them from the state backup.
tar -C "$home_real" -czf "$tmp" --exclude='./profiles/*/node_modules' --exclude='*/node_modules' .
chmod 600 "$tmp"
mv "$tmp" "$out"
sha256sum "$out" > "$out.sha256"
chmod 600 "$out.sha256"
echo "backup: $out"
echo "backup: sha256 $(sha256sum "$out" | awk '{print $1}')"
echo "backup: sizes:"; du -sh "$out"
echo "backup: restore reminder: profiles/*/node_modules is NOT in this archive."
echo "backup: after extracting to a new DSH_HOME, run:"
echo "  DSH_HOME=<restored-home> tools/dsh plugin --profile mattermost-prod install"
echo "  DSH_HOME=<restored-home> tools/dsh --profile mattermost-prod --dump-config >/tmp/mm-prod-dump.yml 2>/tmp/mm-prod-dump.err"
echo "backup: require empty dump stderr and key rows (mattermost-router, preset-mattermost, mc-business-tools, llm-pi-ai-qwen-token-plan-cn, audit-exporter); do not trust exit 0 alone."
