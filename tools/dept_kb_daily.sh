#!/usr/bin/env bash
# Daily curation for the team knowledge base (dept-kb).
# It invokes a headless curator, validates that only governance/index files
# changed, then commits and pushes to the internal GitLab remote.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KB="${DEPT_KB_DIR:-$HOME/workspace/dept-kb}"
DSH="${DSH_BIN:-$HOME/.npm-global/bin/dsh}"
[ -x "$DSH" ] || DSH="$(command -v dsh || true)"
PROMPT_FILE="$SCRIPT_DIR/dept_kb_daily_prompt.md"
LINT="$SCRIPT_DIR/dept_lint.py"
PYTHON="${DEPT_KB_DAILY_PYTHON:-/home/industai/anaconda3/bin/python3}"
LOG_DIR="$HOME/.dsh/logs"
RUN_LOG="$LOG_DIR/dept-kb-daily-runs.log"
LOCK_FILE="$LOG_DIR/dept-kb-daily.lock"
TODAY="$(date '+%F')"
OFFLINE="${DEPT_KB_DAILY_OFFLINE:-0}"
NO_PUSH="${DEPT_KB_DAILY_NO_PUSH:-0}"

if [ -z "$DSH" ] || [ ! -x "$DSH" ]; then
  echo "找不到 dsh" >&2
  exit 1
fi
if [ ! -x "$PYTHON" ]; then
  echo "找不到 python: $PYTHON" >&2
  exit 1
fi
if [ ! -f "$KB/.dept-kb-root.json" ]; then
  echo "不是有效的 dept-kb 根目录: $KB" >&2
  exit 1
fi
if [ ! -f "$PROMPT_FILE" ]; then
  echo "缺少每日整理提示词: $PROMPT_FILE" >&2
  exit 1
fi

cd "$KB"
mkdir -p "$LOG_DIR"

# Serialize daily runs; a second invocation exits without work.
if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    echo "dept-kb daily curation already running"
    exit 0
  fi
fi

{
  echo "$(date '+%F %T') START pid=$$"
} >> "$RUN_LOG"
trap 'rc=$?; echo "$(date "+%F %T") END rc=$rc" >> "$RUN_LOG"' EXIT

if ! git remote get-url innoai 2>/dev/null | grep -q 'git.innoai.tech'; then
  echo "innoai 远端不是内网 GitLab，拒绝运行" >&2
  exit 1
fi

if [ "$OFFLINE" != "1" ]; then
  git fetch innoai main
  git pull --ff-only innoai main
fi

if [ -n "$(git status --porcelain)" ]; then
  echo "dept-kb 工作树不干净，跳过每日整理:" >&2
  git status --short >&2
  exit 1
fi

HEAD_BEFORE="$(git rev-parse HEAD)"
PROMPT="今天是 $TODAY。请按下面的规则完成团队知识库每日整理。

$(cat "$PROMPT_FILE")"

set +e
timeout 20m "$DSH" --profile headless "$PROMPT"
DOC_RC=$?
set -e
if [ "$DOC_RC" -ne 0 ]; then
  echo "headless curator 退出码 $DOC_RC" >&2
  exit "$DOC_RC"
fi

if [ "$(git rev-parse HEAD)" != "$HEAD_BEFORE" ]; then
  echo "curator 越权提交了 git commit，拒绝继续" >&2
  exit 1
fi

TODAY_ENTRY_COUNT="$(grep -c "^## \\[$TODAY\\] 每日整理" "$KB/wiki/治理日志.md" || true)"
if [ "${TODAY_ENTRY_COUNT:-0}" -gt 1 ]; then
  echo "同一天出现多个每日整理条目，拒绝提交；请人工核对" >&2
  exit 1
fi

mapfile -t CHANGED < <(git -c core.quotepath=false diff --name-only HEAD --)
mapfile -t UNTRACKED < <(git -c core.quotepath=false ls-files --others --exclude-standard)
if [ "${#UNTRACKED[@]}" -gt 0 ]; then
  echo "curator 新建了不允许的文件:" >&2
  printf '  %s\n' "${UNTRACKED[@]}" >&2
  exit 1
fi
is_allowed() {
  case "$1" in
    'wiki/治理日志.md'|'wiki/index.md'|spaces/*/wiki/index.md) return 0 ;;
    *) return 1 ;;
  esac
}
for path in "${CHANGED[@]}"; do
  if ! is_allowed "$path"; then
    echo "curator 修改了不允许的文件: $path" >&2
    exit 1
  fi
done

set +e
LINT_OUT="$("$PYTHON" "$LINT" --kb-dir "$KB" 2>&1)"
LINT_RC=$?
set -e
printf '%s\n' "$LINT_OUT"

if [ "${#CHANGED[@]}" -eq 0 ]; then
  echo "curator 没有产生变更"
  exit 0
fi

git add -- "${CHANGED[@]}"
git -c user.name='zengxinke' -c user.email='zengxinke@industai.com' \
  commit -q -m "docs: 每日整理 $TODAY"
if [ "$NO_PUSH" != "1" ]; then
  git push innoai main
fi
echo "dept-kb daily curation committed ($TODAY)"
