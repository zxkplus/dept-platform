#!/usr/bin/env bash
# Daily chat digest for dept-kb: fetch today's Mattermost posts for the
# configured channels, desensitize them, run a headless curator that writes
# one draft under drafts/chat-digest/, then commit and push the draft only.
# Chat stays a lead, not evidence: this job never touches raw/ or wiki/.
# Manual run: tools/dept_kb_chat_digest.sh
# Cron: 30 22 * * * (see crontab -l)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KB="${DEPT_KB_DIR:-$HOME/workspace/dept-kb}"
DSH="${DSH_BIN:-$HOME/.npm-global/bin/dsh}"
[ -x "$DSH" ] || DSH="$(command -v dsh || true)"
PYTHON="${DEPT_KB_CHAT_DIGEST_PYTHON:-/home/industai/anaconda3/bin/python3}"
[ -x "$PYTHON" ] || PYTHON="$(command -v python3 || true)"
FETCH="$SCRIPT_DIR/dept_kb_chat_digest.py"
PROMPT_FILE="${DEPT_KB_CHAT_DIGEST_PROMPT:-$SCRIPT_DIR/dept_kb_chat_digest_prompt.md}"
CREDS="${DEPT_KB_CHAT_DIGEST_CREDS:-$SCRIPT_DIR/../ADMIN_CREDENTIALS.txt}"
MM_URL="${DEPT_KB_CHAT_DIGEST_URL:-http://127.0.0.1:8065}"
CHANNELS="${DEPT_KB_CHAT_DIGEST_CHANNELS:-oxkwhafuaj8ytyqesxbnqog47y:轮廓仪二代设计开发,tg3f6gushbfctkotuktppeccfe:通过式白玻检测设备}"
LINT="$SCRIPT_DIR/dept_lint.py"
LOG_DIR="$HOME/.dsh/logs"
RUN_LOG="$LOG_DIR/dept-kb-chat-digest-runs.log"
LOCK_FILE="$LOG_DIR/dept-kb-chat-digest.lock"
TODAY="$(date '+%F')"
DRY="${DIGEST_DRY:-0}"
SELFTEST="${DIGEST_SELFTEST:-0}"
OFFLINE="${DEPT_KB_CHAT_DIGEST_OFFLINE:-0}"
NO_PUSH="${DEPT_KB_CHAT_DIGEST_NO_PUSH:-0}"

fail() { echo "$1" >&2; exit 1; }

[ -n "$DSH" ] && [ -x "$DSH" ] || fail "dsh not found"
[ -n "$PYTHON" ] && [ -x "$PYTHON" ] || fail "python not found"
[ -f "$FETCH" ] || fail "missing fetcher: $FETCH"
[ -f "$PROMPT_FILE" ] || fail "missing prompt: $PROMPT_FILE"
[ -f "$KB/.dept-kb-root.json" ] || fail "not a valid dept-kb root: $KB"

if [ "$SELFTEST" = "1" ]; then
  exec "$PYTHON" "$FETCH" selftest
fi

mkdir -p "$LOG_DIR"
{ echo "$(date '+%F %T') START pid=$$"; } >> "$RUN_LOG"
trap 'rc=$?; echo "$(date "+%F %T") END rc=$rc" >> "$RUN_LOG"' EXIT

if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    echo "dept-kb chat digest already running"
    exit 0
  fi
fi

if ! git -C "$KB" remote get-url innoai 2>/dev/null | grep -q 'git.innoai.tech'; then
  fail "innoai remote is not the internal GitLab, refusing to run"
fi
if [ -n "$(git -C "$KB" status --porcelain)" ]; then
  echo "dept-kb worktree not clean, skipping digest:" >&2
  git -C "$KB" status --short >&2
  exit 1
fi

WORK_DIR="$HOME/.dsh/tmp/dept-kb-chat-digest/$TODAY"
mkdir -p "$WORK_DIR"
chmod 700 "$WORK_DIR"
MESSAGES="$WORK_DIR/messages.json"
SINCE_MS="$(date -d 'today 00:00' +%s)000"

"$PYTHON" "$FETCH" fetch \
  --creds "$CREDS" --url "$MM_URL" --channels "$CHANNELS" \
  --since-ms "$SINCE_MS" --out "$MESSAGES"

if [ "$DRY" = "1" ]; then
  echo "dry-run: export ready at $MESSAGES (curator not run)"
  exit 0
fi

PROMPT="今天是 $TODAY（Asia/Shanghai）。聊天导出文件：$MESSAGES（只读，勿联网）。频道清单：$CHANNELS。

$(cat "$PROMPT_FILE")"

set +e
cd "$KB"
timeout 20m "$DSH" --profile headless "$PROMPT"
DOC_RC=$?
set -e
if [ "$DOC_RC" -ne 0 ]; then
  fail "headless curator exit code $DOC_RC"
fi

# Boundary guard: only drafts/chat-digest/ may change.
mapfile -t CHANGED < <(git -c core.quotepath=false status --porcelain | sed 's/^...//' | sed 's/.* -> //')
for path in "${CHANGED[@]}"; do
  case "$path" in
    drafts/chat-digest/*) ;;
    *) fail "curator changed files outside drafts/chat-digest/: $path" ;;
  esac
done

# Secret guard: never commit key-like strings into the KB.
if [ "${#CHANGED[@]}" -gt 0 ]; then
  for path in "${CHANGED[@]}"; do
    if [ -f "$path" ] && grep -qE 'sk-[A-Za-z0-9._-]{8,}|(api[_-]?key|token|password|passwd|secret)[[:space:]]*[=:][[:space:]]*[^[:space:]]+|Bearer[[:space:]]+[A-Za-z0-9._-]{8,}' "$path"; then
      rm -f "$path"
      fail "desensitization guard hit in $path; draft removed, nothing committed"
    fi
  done
fi

printf '%s\n' "$("$PYTHON" "$LINT" --kb-dir "$KB" 2>&1)"

if [ "${#CHANGED[@]}" -eq 0 ]; then
  echo "digest produced no changes"
  exit 0
fi

git add -- drafts/chat-digest
git -c user.name='zengxinke' -c user.email='zengxinke@industai.com' \
  commit -q -m "docs: 每日聊天摘要草稿 $TODAY（待审核）"
if [ "$NO_PUSH" != "1" ]; then
  git push innoai main
fi
echo "dept-kb chat digest committed ($TODAY)"
