#!/usr/bin/env bash
# Validate the deployment environment for the DSH Mattermost service.
# Prints only variable names, booleans and paths -- never secret values.
#
# Usage:
#   deploy/dsh-mattermost/scripts/env-check.sh
#   ... --env-file ~/.config/dsh-mattermost/runtime.env --network
#   ... --home /home/industai/.local/share/dsh-mattermost/home --skip-runtime
set -uo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/../../.." && pwd)"
ENV_FILE="${HOME:-/home/industai}/.config/dsh-mattermost/runtime.env"
DSH_HOME_CHECK="${HOME:-/home/industai}/.local/share/dsh-mattermost/home"
CHECK_NETWORK=0
CHECK_RUNTIME=1

while [ $# -gt 0 ]; do
  case "$1" in
    --env-file) ENV_FILE="${2:?}"; shift 2 ;;
    --home) DSH_HOME_CHECK="${2:?}"; shift 2 ;;
    --network) CHECK_NETWORK=1; shift ;;
    --skip-runtime) CHECK_RUNTIME=0; shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "env-check: unknown argument: $1" >&2; exit 2 ;;
  esac
done

fails=0
ok() { printf '[ ok ] %s\n' "$1"; }
warn() { printf '[warn] %s\n' "$1"; }
fail() { printf '[fail] %s\n' "$1"; fails=$((fails + 1)); }

if [ ! -f "$ENV_FILE" ]; then
  fail "env file not found: $ENV_FILE (copy deploy/dsh-mattermost/runtime.env.example, mode 600)"
  exit 1
fi
mode="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || true)"
case "$mode" in
  600|400) ok "env file mode is $mode (owner-only)" ;;
  *) fail "env file $ENV_FILE has mode ${mode:-unknown}; expected 600 (chmod 600)" ;;
esac
dir_mode="$(stat -c '%a' "$(dirname -- "$ENV_FILE")" 2>/dev/null || true)"
case "$dir_mode" in 700|750) ok "env directory mode is $dir_mode" ;; *) warn "env directory mode is ${dir_mode:-unknown}; recommend 700" ;; esac
if [ "$(dirname -- "$ENV_FILE")" = "$REPO_ROOT" ]; then fail "env file must not live in the repository"; fi

# Load the environment file in this process only; values are never printed.
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

require_nonempty() {
  local name="$1"
  if [ -n "${!name:-}" ]; then ok "$name is set"; else fail "$name is empty or missing"; fi
}
for name in DEPT_KB_DIR DEPT_CODE_DIR DEPLOY1_HOST DEPLOY1_USER DEPLOY1_HTTP_BASE DEPLOY1_SSH_KEY \
            DSH_MATTERMOST_REPO_DIR DSH_MATTERMOST_PYTHON DSH_MATTERMOST_CWD DSH_MATTERMOST_OUTBOX; do
  require_nonempty "$name"
done

# Provider-aware key check (F1): the default production route is qwen-token-plan-cn.
# env-check can only verify the named key is present; it cannot verify the balance
# or the actual completion. Runbook §6.3/§11.1 require a real completion smoke.
provider="${DSH_MATTERMOST_PROVIDER:-qwen-token-plan-cn}"
model="${DSH_MATTERMOST_MODEL:-deepseek-v4.1-flash-1214}"
case "$provider" in
  qwen-token-plan-cn)
    key_var="QWEN_TOKEN_PLAN_CN_API_KEY" ;;
  deepseek-official)
    key_var="DEEPSEEK_API_KEY" ;;
  *)
    key_var="" ;;
esac
ok "model route is $provider / $model"
if [ -n "$key_var" ]; then
  if [ -n "${!key_var:-}" ]; then
    ok "$key_var is set (redacted)"
  else
    fail "$key_var is empty or missing for provider $provider"
  fi
  if [ "$provider" = "qwen-token-plan-cn" ] && [ -n "${DEEPSEEK_API_KEY:-}" ]; then
    warn "DEEPSEEK_API_KEY is also set (optional fallback); t25 observed 402/QUOTA on the existing DeepSeek key"
  fi
else
  warn "provider $provider has no env-check key mapping; verify its llm-pi-ai/provider row and apiKeyEnv manually"
fi

if [ -d "${DEPT_KB_DIR:-}" ] && [ -f "${DEPT_KB_DIR}/.dept-kb-root.json" ]; then
  ok "DEPT_KB_DIR has the .dept-kb-root.json marker"
else
  fail "DEPT_KB_DIR is missing or has no .dept-kb-root.json marker"
fi
if [ -d "${DEPT_CODE_DIR:-}" ]; then ok "DEPT_CODE_DIR exists"; else fail "DEPT_CODE_DIR does not exist"; fi
if [ -f "${DEPLOY1_SSH_KEY:-}" ]; then
  ok "DEPLOY1_SSH_KEY file exists"
  key_mode="$(stat -c '%a' "$DEPLOY1_SSH_KEY" 2>/dev/null || true)"
  case "$key_mode" in 600|400) ok "DEPLOY1_SSH_KEY mode is $key_mode" ;; *) warn "DEPLOY1_SSH_KEY mode is ${key_mode:-unknown}; recommend 600" ;; esac
else
  fail "DEPLOY1_SSH_KEY file does not exist"
fi
if [ -f "${DSH_MATTERMOST_REPO_DIR:-}/bot/dsh_tool_bridge.py" ]; then ok "tool bridge script exists"; else fail "tool bridge script missing under DSH_MATTERMOST_REPO_DIR/bot"; fi
if [ -x "${DSH_MATTERMOST_PYTHON:-}" ] || command -v "${DSH_MATTERMOST_PYTHON:-}" >/dev/null 2>&1; then
  if "${DSH_MATTERMOST_PYTHON}" -E -s -B -c 'import requests, pypdf, pptx, docx, openpyxl, PIL' >/dev/null 2>&1; then
    ok "Python interpreter has requests/pypdf/pptx/docx/openpyxl/PIL"
  else
    fail "Python interpreter is missing required bridge modules"
  fi
else
  fail "DSH_MATTERMOST_PYTHON is not executable"
fi
if [ -d "${DSH_MATTERMOST_CWD:-}" ] && [ -d "${DSH_MATTERMOST_OUTBOX:-}" ] && [ -w "${DSH_MATTERMOST_OUTBOX:-}" ]; then
  ok "workspace and outbox exist and outbox is writable"
else
  fail "workspace/outbox missing or outbox not writable (run prepare-profile.sh)"
fi
audit_file="${DSH_MATTERMOST_AUDIT_LOG:-}"
if [ -n "$audit_file" ]; then
  audit_dir="$(dirname -- "$audit_file")"
  if [ -d "$audit_dir" ] && [ -w "$audit_dir" ]; then ok "audit log directory is writable ($audit_dir)"; else fail "audit log directory is missing/not writable ($audit_dir)"; fi
else
  warn "DSH_MATTERMOST_AUDIT_LOG is not set; the audit sink row will use its default path"
fi

write_count=0
if [ -n "${SUPERAGENT_WRITE_USERS:-}" ]; then
  IFS=',' read -r -a _writers <<< "$SUPERAGENT_WRITE_USERS"
  for item in "${_writers[@]}"; do [ -n "${item// /}" ] && write_count=$((write_count + 1)); done
fi
if [ "$write_count" -gt 0 ]; then ok "SUPERAGENT_WRITE_USERS has $write_count authorized user id(s)"; else warn "SUPERAGENT_WRITE_USERS is empty: all deploy_1 write/trial tools will be denied"; fi

if [ "${SUPERAGENT_CODE_SANDBOX:-0}" = "1" ]; then
  if docker image inspect "${CODE_SANDBOX_IMAGE:-superagent-code-sandbox:latest}" >/dev/null 2>&1; then
    ok "execute_python sandbox image exists"
  else
    fail "execute_python sandbox image is missing (${CODE_SANDBOX_IMAGE:-superagent-code-sandbox:latest})"
  fi
else
  warn "SUPERAGENT_CODE_SANDBOX is not 1: execute_python will return unavailable"
fi

prod_home="$(realpath -m -- /home/industai/.dsh)"
home_real="$(realpath -m -- "$DSH_HOME_CHECK")"
case "$home_real" in
  "$prod_home"|"$prod_home"/*) fail "DSH_HOME resolves to the production desktop home: $prod_home" ;;
  *) ok "DSH_HOME is isolated from the production desktop home ($home_real)" ;;
esac

if [ "$CHECK_RUNTIME" = 1 ]; then
  if version="$("$REPO_ROOT/tools/dsh" --version 2>&1)" && [ "$version" = "0.3.0-rc.4" ]; then
    ok "pinned runtime lock verified (DSH $version)"
  else
    fail "pinned runtime verification failed: $version"
  fi
fi

if [ "$CHECK_NETWORK" = 1 ]; then
  if curl -fsS --noproxy '*' --max-time 8 "${DEPLOY1_HTTP_BASE%/}/system/status" >/dev/null 2>&1; then
    ok "deploy_1 HTTP base is reachable"
  else
    fail "deploy_1 HTTP base is not reachable"
  fi
fi

if [ "$fails" -gt 0 ]; then
  echo "env-check: $fails check(s) failed" >&2
  exit 1
fi
echo "env-check: all checks passed"
