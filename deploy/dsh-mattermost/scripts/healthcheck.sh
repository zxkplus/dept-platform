#!/usr/bin/env bash
# Lightweight health check for the DSH Mattermost service.
# Used by the optional systemd timer and safe to run manually.
#
# Checks:
#   - systemd user unit is active (skipped with --no-systemd or DSH_MATTERMOST_SKIP_SYSTEMD=1)
#   - the DSH web listener answers on 127.0.0.1:$DSH_MATTERMOST_PORT (HTTP 200 or 401 are both alive;
#     the root page requires the per-process web token, so 401 without it means the server is up)
#
# It does not read or print secrets and does not call the Mattermost/LLM APIs.
set -uo pipefail

PORT="${DSH_MATTERMOST_PORT:-3090}"
UNIT="${DSH_MATTERMOST_UNIT:-dsh-mattermost.service}"
CHECK_SYSTEMD=1
while [ $# -gt 0 ]; do
  case "$1" in
    --no-systemd) CHECK_SYSTEMD=0; shift ;;
    --port) PORT="${2:?--port requires a value}"; shift 2 ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    *) echo "healthcheck: unknown argument: $1" >&2; exit 2 ;;
  esac
done
if [ "${DSH_MATTERMOST_SKIP_SYSTEMD:-0}" = "1" ]; then CHECK_SYSTEMD=0; fi

if [ "$CHECK_SYSTEMD" = 1 ]; then
  if ! command -v systemctl >/dev/null 2>&1; then
    echo "healthcheck: systemctl not available" >&2
    exit 1
  fi
  if ! systemctl --user is-active --quiet "$UNIT"; then
    echo "healthcheck: unit $UNIT is not active" >&2
    exit 1
  fi
fi

code="$(curl -sS -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:$PORT/" 2>/dev/null || echo 000)"
case "$code" in
  200|401)
    echo "healthcheck: ok (unit=$UNIT port=$PORT http=$code)"
    exit 0 ;;
  *)
    echo "healthcheck: FAILED (unit=$UNIT port=$PORT http=$code)" >&2
    exit 1 ;;
esac
