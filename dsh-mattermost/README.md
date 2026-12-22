# @local/dsh-mattermost — Mattermost platform plugin PoC

> **运行时（t12/t18 更新）**：本目录由 PoC 工作区导入 `dept-platform` 分支 `feat/dsh-mattermost`；包内默认路径、文档与测试命令已改为本仓库的 `dept-platform/dsh-mattermost` 与 `../docs/`（不提交 `node_modules`、`workspace/.dsh` 或任何测试产物）。验收运行时已从桌面 AppImage 的 DSH 0.3.0-rc.2（历史包装器 `dsh030`，不在本仓库）切换到**官方 npm 包 `@deepseek-ai/dsh@0.3.0-rc.4` + 固定 Node.js v24.22.3**，安装由 [`tools/runtime.lock.json`](../tools/runtime.lock.json) + [`tools/dsh-runtime/package-lock.json`](../tools/dsh-runtime/package-lock.json) 锁定（Node tarball SHA、npm 全量 lock、关键包 version/integrity）；`tools/dsh` 启动前校验运行时并拒绝生产 `DSH_HOME`（含尾斜杠/相对路径/符号链接的 realpath 规范化）。`package.json` 的 peerDependencies 与 profile（`dsh-base`/`dsh-web-app`/`dsh-im-bundle`）均为 rc.4。安装/启动见 [`../docs/dsh-runtime-rc4.md`](../docs/dsh-runtime-rc4.md)，业务工具迁移设计见 [`../docs/dsh-tool-migration.md`](../docs/dsh-tool-migration.md)。PoC 的端到端历史验证记录仍基于 rc.2；rc.4 已完成 `--version`、`--dump-config`、77 个单测与 Web 启动验证。

Minimal Mattermost platform plugin for the **DSH 0.3.0-rc.4** IM runtime. It keeps the Mattermost side thin:
a Satori `Adapter` for Mattermost REST/WebSocket, a connector registration for the Bots page, a small thread ->
hosted-session router with an outbound media guard, read-only `dept-kb`/code tools, a controlled Docker Python
sandbox, attachment text extraction and deploy_1 device tools with per-turn Mattermost-user write authorization.

Design: [`../docs/dsh-mattermost-poc-design.md`](../docs/dsh-mattermost-poc-design.md)
Transport inventory: [`../docs/mattermost-transport-map.md`](../docs/mattermost-transport-map.md)
PoC legacy launch path (DSH 0.3.0-rc.2, historical): [`../docs/dsh-0.3.0-launch.md`](../docs/dsh-0.3.0-launch.md)
Current official runtime (DSH 0.3.0-rc.4): [`../docs/dsh-runtime-rc4.md`](../docs/dsh-runtime-rc4.md)
Business tool migration design: [`../docs/dsh-tool-migration.md`](../docs/dsh-tool-migration.md)
Production migration plan: [`../docs/dsh-mattermost-migration-plan.md`](../docs/dsh-mattermost-migration-plan.md)

## What is in the PoC

- **One Mattermost bot account, one allowed channel** (single group; direct chats decode as `direct` but are not part
  of the verified scope).
- **Thread = DSH session**: `threadRoot = post.root_id || post.id`. Every inbound post carries
  `thread = { id: threadRoot, root: threadRoot }`; a top-level `@bot` post starts a thread and the reply is posted with
  `root_id = that post id` (the PoC intentionally does **not** reply on the channel timeline anymore).
- **Inbound**: `posted` WebSocket events, `@username` mentions, the triggering post's own `file_ids` as `img` / `file` /
  `audio` / `video` elements (internal `satori:` resource URLs). Own posts, `props.from_bot`, and system posts
  (`post.type` non-empty) are ignored.
- **Hosted sessions**: `im:thread:<chatKey>:<threadRoot>`, owner `mattermost-router`, binding
  `{ chat, writable: true, home: true, thread: threadRoot }`, delivery `followup` (one turn per message), `output: none`
  (the model publishes only through `im_reply` / `im_send` / `im_send_file`).
- **Tools**: only `im_read`, `im_history`, `im_read_image`, `im_read_file`, `im_send`, `im_reply`, `im_send_file`,
  `kb_search`, `kb_read`, `read_inbound_file`, `search_code`, `read_code`, `list_code_files`, `repo_info`,
  `execute_python`, `read_attachment`, `deploy1_system_status`, `deploy1_docker_ps`, `deploy1_docker_logs`,
  `deploy1_disk`, `deploy1_uptime`, `deploy1_list_models`, `deploy1_list_runs`, `deploy1_get_run`,
  `deploy1_get_gantt_data`, `skill`,
  `deploy1_get_model`, `deploy1_read_model`, `deploy1_update_model`, `deploy1_trial_model`. No bash / write / edit /
  generic fs / glob / grep / shell tools. `execute_python` is the only code-execution path and always goes through the
  existing Docker sandbox. The two deploy_1 write/trial tools are visible but require the current turn's Mattermost
  user to be in `writeUsers` (default empty = deny all); see [Business tools](#business-tools-t13t14).
- **Inbound attachments**: `im_read_file` stages a non-image attachment under the session's `.dsh/im/`; the model then
  calls `read_attachment` to extract text from PDF/PPTX/DOCX/XLSX/plain text (max 50 MiB, text ≤ 12000 chars), or
  `read_inbound_file` for plain UTF-8 text (≤ 64 KiB). Both tools only read files inside the calling session's **own
  chat directory** `<session cwd>/.dsh/im/<sha256(chatKey)[:8]>/` (R4; chat keys come from the session bindings and
  hosted ancestors, other chats' staged files are refused), refuse symlinks (in any path component) and paths escaping
  that directory. Images use `im_read_image`; unsupported/parse-failed documents return a `note` and the model is told
  not to pretend it read them.
- **Read-only KB**: `kb_search` / `kb_read` over a `dept-kb` root carrying `.dept-kb-root.json`
  (`schema_version: 1`, `kind: department-kb`). Missing/invalid marker fails closed; the personal KB is refused;
  `people/` and `drafts/` are not readable. `kb_read` is limited to the published article set (`README.md`,
  `wiki/**/*.md`, `spaces/*/wiki/**/*.md`, `spaces/*/README.md`) and refuses hidden paths (`.git`, `.gitignore`),
  `raw/`, `templates/`, `AGENTS.md` and index/log/governance files. `kb_search` indexes the KB **once at plugin start**;
  after the department KB daily update, restart DSH to pick up new/changed articles.
- **Outbound**: Markdown replies via `im_send` / `im_reply`; files/images via `im_send_file` or inline `<img>`/`<file>`
  from `workspace/outbox/`. Uploads use `POST /api/v4/files` multipart and `file_ids` on `POST /api/v4/posts`.
  The adapter reads `file:` / `data:` / `base64:` resource bytes itself (`fs` / inline decoding) instead of
  `PrepareContext.fetch`; DSH 0.3.0-rc.2/rc.4's `ctx.fetch` calls `ctx.http.get(file:)`, whose lower-case `'get'`
  is rejected with 405 by `cordis-plugin-http`'s file/data `http/fetch` handlers (F1). `file:` uploads therefore
  do not depend on that upstream path. As defense in depth (R2), the adapter config carries `outboxDir` and
  `uploadResource` re-checks the realpath of every `file:` source against it before reading bytes; the router guard
  remains the first barrier.
- **Media guard** (`im/before-send`): only `file:` paths whose realpath lies inside `outboxDir`, or `data:` / `base64:`
  within `maxInlineBytes`, are allowed. `http(s):`, `satori:`, out-of-outbox `file:` paths, symlinks escaping the outbox
  and Markdown links/images to such targets set `outgoing.drop` (fail closed; never throws). The guard also inspects
  `<at>` / `<emoji>` attributes (R1; raw HTML labels outside the username/emoji allow-list are dropped and the post mode
  additionally strips unsafe characters) and pre-parses raw string content as Markdown (R8). The persona prompt tells
  the model not to write Markdown links/images at all.
- **Evidence footer and typing**: successful read-tool results for the current turn are collected per session
  (`kb_search`/`kb_read` paths, `search_code`/`read_code` locations and commits, `deploy1_*` tool names/run ids and
  `fetched_at`). `im/before-send` appends a plain-text `依据（可复查）` footer (paths/IDs only, no links) before the media
  guard inspects the final content. `im/activity` start/end drives Mattermost's native typing event
  (`POST /api/v4/users/{self_id}/typing`, refreshed every 2 s); it is best-effort and never blocks an answer.
- **Visible progress**: while a turn runs the bot adds one `⏳` reaction
  (`hourglass_flowing_sand`) to the question post and removes it at turn end — reactions leave no
  deleted-post tombstone in the channel, unlike a temporary progress message. In addition, long text
  replies are revealed with progressive edits after posting (typewriter effect; files and short replies
  are immediate). This is a synthetic reveal, not live model-token streaming.
- **Reply fallback**: sessions use `output: 'none'`, so the model must call `im_reply` / `im_send` /
  `im_send_file` to publish. If a turn ends `done` without any outgoing publication (for example, the model
  wrote its final answer only as plain assistant text), the router publishes the trailing assistant text after
  the last tool call into the trigger thread through the IM send funnel (`replyFallback`, default `true`).
  Evidence footer and media guard still apply; reasoning and intermediate text are never sent.
- **Recovery**: adapter keeps no mapping; router key is deterministic and `dsh-im` persists `im_sessions` plus Session
  logs under `$DSH_HOME`. Keep `$DSH_HOME` on persistent storage and use one process per home.
- **Not in this PoC**: live token-streamed final answers (the post is created and then revealed by edits), `/new`/`/clear`
  thread reset, channel timeline replies, history
  backfill, thread/channel history attachments, buttons/selects/reactions, multi-channel and multi-bot, `members`,
  `getMessageList`, edit/delete of ordinary messages. Native typing is supported; a narrow responsive Mattermost
  client may hide it, but the reaction and typewriter reveal remain visible. See design §2.2.

## Package layout

```
dsh-mattermost/
  package.json                 # "@local/dsh-mattermost", ESM, exports ., ./connector, ./router, ./kb-tools, ./business-tools
  cordis.patch.yml             # bundle layer: connector, router, preset-mattermost
  .gitignore                   # node_modules, workspace/.dsh, logs
  scripts/link-runtime.mjs     # validate pinned official DSH 0.3.0-rc.4 runtime and symlink node_modules
  src/
    index.js                   # default export MattermostBot (Adapter)
    connector.js               # registers platform `mattermost` with ctx.imConnector + check()
    router.js                  # im/message thread router + im/before-send media guard + turn hooks
    typing.js                  # native Mattermost typing lifecycle per hosted session
    progress.js                # per-turn status reaction on the triggering post
    fallback.js                # publish trailing assistant text when a completed turn made no outbound call
    evidence.js                # read-tool evidence collection + automatic citation footer
    kb-tools.js                # kb_search / kb_read + read_inbound_file (.dsh/im text reader)
    tools/                     # mc-business-tools plugin (t13/t14)
      index.js                 # apply: identity tracker + code/python/attachment tools
      identity.js              # per-turn trigger user tracker (im-trigger header + inbox claimed)
      bridge-client.js         # spawns bot/dsh_tool_bridge.py, env allow-list, timeout/abort/output caps
      code-tools.js            # search_code / read_code / list_code_files / repo_info
      python-tool.js           # execute_python -> outbox/artifacts/<uuid>/ images or single-file HTML
      attachment-tools.js      # read_attachment -> PDF/PPTX/DOCX/XLSX/text via chat_files
      device-tools.js          # deploy1_* read tools + update/trial write tools with actor checks
      common.js                # result schema/render + exact hosted-session lookup
    adapter/
      config.js                # MattermostConfig schema
      bot.js                   # MattermostBot: lifecycle, sendPayload, upload, getMessage, WS decoding
      api.js                   # Mattermost v4 REST client
      ws.js                    # WsClientBase: Bearer /api/v4/websocket, posted events
      decode.js                # post -> InboundMessage (thread, mentions, attachments, referrer)
      referrer.js              # MattermostReferrer + root_id resolution
      upload.js                # source/size/outbox-realpath validation, reads bytes, POST /api/v4/files
      resources.js             # satori: internal route for inbound attachments
      errors.js                # Mattermost API/network errors -> PlatformError
      modes/
        post.js                # Mode `post`: GFM text + attachments, split by maxFilesPerPost
        render.js              # markdown escaping/serialization helpers
  test/                        # node --test unit/contract/integration tests
  test/e2e/README.md           # manual end-to-end verification steps
  workspace/
    README.md
    outbox/                    # the only directory media may be sent from (sample.png / sample.txt)
```

The Python bridge lives in the repository root (not in this package, so the business logic is not duplicated):

```
bot/dsh_tool_bridge.py         # one-shot JSON stdin/stdout; fixed op table; reuses code_access/code_runner/chat_files
tests/test_dsh_tool_bridge.py  # Python bridge tests (protocol, dispatch, git mirror, sandbox artifacts, extraction)
```

## Dependencies / local runtime link

The package imports the official DSH 0.3.0-rc.4 runtime packages:

- `@deepseek-ai/cordis` (4.2.1), `@deepseek-ai/cordis-plugin-http` (1.6.2)
- `@deepseek-ai/cordis-plugin-im-core` (5.0.2), `@deepseek-ai/cordis-plugin-im-markdown` (4.0.2),
  `@deepseek-ai/satori-element` (4.0.2), `@deepseek-ai/schemastery` (3.20.1)
- `@deepseek-ai/dsh-im`, `@deepseek-ai/dsh-im-connector`, `@deepseek-ai/dsh-tools` (0.3.0-rc.4)

`node_modules` is **not** committed in this branch. Install the pinned official runtime outside the repo once:

```bash
cd /path/to/dept-platform
tools/setup-dsh-runtime.sh          # Node v24.22.3 + @deepseek-ai/dsh@0.3.0-rc.4 + dsh-im-bundle@0.3.0-rc.4 (from committed npm lock)
cd dsh-mattermost
node scripts/link-runtime.mjs       # validates the rc.4 dependency set and symlinks node_modules
# equivalent to: npm run runtime:link
node --test                         # 77 tests
```

The runtime root defaults to `$HOME/.local/share/dsh-runtime` and can be overridden with `DSH_RUNTIME_ROOT`.
`link-runtime.mjs` no longer extracts `app.asar`; it fails unless the runtime has the pinned rc.4 dependency matrix.
`node_modules` is ignored by `.gitignore`.
`tools/setup-dsh-runtime.sh` installs with `npm ci` from the committed [`tools/dsh-runtime/package-lock.json`](../tools/dsh-runtime/package-lock.json)
and verifies [`tools/check-dsh-runtime.mjs`](../tools/check-dsh-runtime.mjs) against [`tools/runtime.lock.json`](../tools/runtime.lock.json)
(Node version, 14 top-level/key `@deepseek-ai/*` versions + integrity, npm lock SHA); `tools/dsh` runs the same check before
every launch. Version environment overrides are rejected; reinstall with `tools/setup-dsh-runtime.sh --force`.

Do **not** use the PATH `dsh` (0.1.5-rc.1). Use the repository launcher `tools/dsh` (pinned Node 24.22.3 +
@deepseek-ai/dsh 0.3.0-rc.4). `tools/dsh030` (desktop app.asar rc.2) is historical and not in this repo; see
[`../docs/dsh-0.3.0-launch.md`](../docs/dsh-0.3.0-launch.md) and [`../docs/dsh-runtime-rc4.md`](../docs/dsh-runtime-rc4.md).
`tools/dsh` refuses the production `DSH_HOME=/home/industai/.dsh` after realpath normalization (so `/home/industai/.dsh/`,
`/home/industai/./.dsh`, relative `./.dsh` and symlinks resolving there are refused too); `--version`/`--help` do not
read a profile and remain allowed.

## Build an isolated DSH profile (does not touch existing profiles)

```bash
REPO=/path/to/dept-platform                         # substitute your checkout (this machine: /home/industai/workspace/dept-platform)
PKG="$REPO/dsh-mattermost"
export DSH_HOME=/tmp/dsh-mm-rc4/home               # any isolated, persistent home
mkdir -p "$DSH_HOME"
cd "$REPO"

# 0) one-time runtime install (outside the repo)
tools/setup-dsh-runtime.sh

# 1) create the profile from the shipped web template
tools/dsh --profile mattermost-poc --from-default-profile web --dump-config >/dev/null

# 2) add the IM bundle first, then the local Mattermost bundle (order matters)
tools/dsh plugin --profile mattermost-poc add @deepseek-ai/dsh-im-bundle@0.3.0-rc.4
tools/dsh plugin --profile mattermost-poc add "link:$PKG"

# 3) verify composition
tools/dsh --profile mattermost-poc --dump-config | grep -nE "id: (im-http|im-core|im-markdown|im$|im-connector|im-connector-mattermost|mattermost-router|preset-mattermost)$"
```

Expected: bundles are ordered `@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`, `@deepseek-ai/dsh-im-bundle`,
`@local/dsh-mattermost`; `--dump-config` exits 0 and contains `im-connector-mattermost`, `mattermost-router` and
`preset-mattermost`, `mc-business-tools`. With rc.4 + t13/t14 this is 1558 lines in the verified test home (see
`Verification evidence` below).

### Configuration

The bundle's `cordis.patch.yml` supplies defaults; the profile's `cordis.patch.yml` can override any row:

```yaml
- id: mattermost-router
  name: '@local/dsh-mattermost/router'
  config:
    agentPreset: mattermost-bot
    provider: deepseek-official       # bundle default; must match a configured route (production deploy template: qwen-token-plan-cn)
    model: deepseek-flash             # production deploy template: deepseek-v4.1-flash-1214
    cwd: /abs/path/to/dsh-mattermost/workspace
    delivery: followup                # followup | steer
    outboxDir: /abs/path/to/dsh-mattermost/workspace/outbox
    maxInlineBytes: 10485760
    restrict:
      allow: [im_read, im_history, im_read_image, im_read_file, im_send, im_reply, im_send_file,
              kb_search, kb_read, read_inbound_file, search_code, read_code, list_code_files, repo_info,
              execute_python, read_attachment, deploy1_system_status, deploy1_docker_ps, deploy1_docker_logs,
              deploy1_disk, deploy1_uptime, deploy1_list_models, deploy1_list_runs, deploy1_get_run,
              deploy1_get_gantt_data, skill,
              deploy1_get_model, deploy1_read_model, deploy1_update_model, deploy1_trial_model]
```

`mc-kb-tools` also takes `cwd` (bundle default uses `DSH_MATTERMOST_CWD`, the same default as the router). If a
profile overrides `mattermost-router`'s `cwd`, override `mc-kb-tools`' `cwd` with the same value (or set
`inboundDir`) so `read_inbound_file` points at the session's `.dsh/im` staging directory. The adapter and connector
take the same `outboxDir` (connector option `outboxDir`, default `DSH_MATTERMOST_OUTBOX` or
`$DSH_MATTERMOST_CWD/outbox`); keep the router `outboxDir`, adapter `outboxDir` and bot option `outboxDir` aligned —
if they differ, uploads fail closed.

### Business tools (t13/t14)

`preset-mattermost.plugins` includes `mc-business-tools` (`@local/dsh-mattermost/business-tools`). It registers the
t13/t14 tools and always keeps them visible; a missing backend returns `{ ok:false, error:{ code:'unavailable', message } }`
rather than removing the tool (so `restrict.allow` never references an unknown tool):

- **Code (read-only)** — `search_code`, `read_code`, `list_code_files`, `repo_info` reuse `bot/code_access.py`:
  fixed git arguments, `DEPT_CODE_DIR` mirror allow-list, sensitive-file rejection, `repo/path:line` output. No generic
  fs/shell access; `read_code` returns the HEAD commit and bounded line range.
- **Python sandbox** — `execute_python` reuses `bot/code_runner.py` (Docker: no network, read-only root, 512 MB/1 CPU/128
  PIDs, 1–30 s). The bridge sets `code_artifacts`/`code_html_artifacts`, copies validated images and single-file HTML
  into `<session cwd>/outbox/artifacts/<uuid>/`, cleans the temporary workdir, and the Node wrapper returns paths such
  as `outbox/artifacts/<uuid>/chart.png` (`images[]`) or `.../chart.html` (`html[]`) for `im_send_file`. Generated
  images are validated for realpath containment, extension/MIME and ≤ 20 MiB; HTML ≤ 5 MiB, max 2 files.
- **Attachments** — `read_attachment` reuses `bot/chat_files.extract_text` for PDF/PPTX/DOCX/XLSX/plain text (≤ 50 MiB,
  text ≤ 12000 chars). It reuses `read_inbound_file`'s chat-directory/path boundary and rejects images (use
  `im_read_image`).
- **deploy_1 read-only** — `deploy1_system_status`, `deploy1_docker_ps`, `deploy1_docker_logs` (two allowlisted
  containers), `deploy1_disk`, `deploy1_uptime`, `deploy1_list_models`, `deploy1_list_runs`, `deploy1_get_run`,
  `deploy1_get_gantt_data`, `deploy1_get_model`, `deploy1_read_model` reuse `bot/device_access.py` (fixed SSH commands,
  HTTP timeout 20/30 s,
  model/run id and argument validation, JSON Pointer reads). No actor is required for reads; `DEPLOY1_HOST` unset
  returns `unavailable`. `deploy1_get_run` projects the run JSON's `diagnostics[]` into a `diagnosis` object:
  `primary`/`rootCauses` (root-cause diagnostics), `chain` in root-cause → downstream order, `invalidFrames`, and
  `evidence` IDs (run/item/frame/tool/job/capture/trace, tool names/kinds, output/target IDs); each entry keeps the
  Diagnostic fields (`code`, `message`, `stage`, `severity`, `itemID`, `outputID`, `frameIndex`, `captureID`,
  `jobID`, `traceID`, `toolID`, `toolName`, `toolKind`, `targetID`, `rootCause`, bounded `details`). It also keeps
  `search_items` per-frame search candidates (score/qualified, measured value/reason) and failed algorithm tool
  observations. Runs without `diagnostics` omit `diagnosis`; the production persona then requires stating the
  diagnosis gap and never inferring a root cause or frame number from matching scores, `qualified`, `search_items`,
  or the "N / M frames valid" count.
  `deploy1_get_gantt_data` returns compact per-call timing rows (`label/kind`, `ss/se/cl/tm/sv`, submit/compute/archive
  milliseconds) from `DeviceAccess.get_gantt_data`; it is for the fixed software→algorithm Gantt and avoids sending
  the full 600-line-plus run log through the model.
- **deploy_1 write/trial** — `deploy1_update_model` and `deploy1_trial_model` preserve `DeviceAccess` semantics:
  `expected_revision` optimistic lock, `MODEL_WRITE_ROOTS`/`PROTECTED_ITEM_FIELDS` protection, automatic model backup
  before save (default `~/.local/share/superagent/model-backups`, override `DEPLOY1_BACKUP_DIR`), `dry_run=true` diff
  without save, and trial workbench that copies the algorithm project into an independent trial project and **never
  saves the model**. `dry_run` still requires write authorization. **Authorization**: `identity.js` resolves the
  claimed turn's Mattermost user; `writeUsers` (`DSH_MATTERMOST_WRITE_USERS` or `SUPERAGENT_WRITE_USERS`, default empty)
  must contain that user id, and the session must be an exact hosted session (no sub-agent inheritance, no
  `sessions.trigger` fallback, missing header/actor → `unauthorized`). The Node wrapper checks before any bridge call;
  the bridge re-checks the actor against `SUPERAGENT_WRITE_USERS` before calling `DeviceAccess`. Denials and outcomes
  are logged with tool/user/model/dry_run/code/reason/backup only — denied calls of a resolved but non-whitelisted user
  keep `user=<id> reason=not_write_user`; calls without a resolved actor use `user=unknown reason=no_actor` — never
  change values, tokens or SSH keys.
  Successful `DeviceAccess.get_run`/`trial_model` payloads keep their `error` field (`null` or a string); the shared
  `RESULT_SCHEMA` accepts that as well as the `{code, message}` tool-error object (F3), so a successful trial is never
  reported as an invalid output to the model.

Default paths come from the repository layout: bridge `bot/dsh_tool_bridge.py` under `$DSH_MATTERMOST_REPO_DIR`
(default `$HOME/workspace/dept-platform`), Python from `DSH_MATTERMOST_PYTHON` (default `python3`). The bridge is spawned
as `python3 -E -s -B` per call with a minimal environment allow-list (`DEPT_CODE_DIR`, `DEPLOY1_*`,
`SUPERAGENT_CODE_SANDBOX`, `CODE_SANDBOX_IMAGE`, `CODE_SANDBOX_TIMEOUT`, `DEPT_KB_DIR`, `SUPERAGENT_WRITE_USERS`,
`PATH`/`HOME`/locale); **never** `MATTERMOST_BOT_TOKEN`, `DSH_HOME`, LLM keys or proxy variables. The Python environment
must have `requirements.txt` installed (pypdf, python-pptx, python-docx, openpyxl, Pillow, requests) and Docker sandbox
enabled (`SUPERAGENT_CODE_SANDBOX=1`, image present) for `execute_python`; otherwise that tool returns `unavailable`.

`mattermost-router` also emits a per-turn `<im-trigger v="1" user="..." seq="..." />` delivery header. `identity.js`
tracks the user of each claimed turn for the two write tools (never `sessions.trigger`); this is fail-closed when the
header/session is missing. `writeUsers` is empty by default and denies all writes.

Environment overrides used by the bundle defaults:

- `DSH_MATTERMOST_PROVIDER` / `DSH_MATTERMOST_MODEL` — model route (bundle defaults `deepseek-official` / `deepseek-flash`; the production deploy template in `deploy/dsh-mattermost/profile/cordis.patch.yml` installs and selects `qwen-token-plan-cn` / `deepseek-v4.1-flash-1214` with `QWEN_TOKEN_PLAN_CN_API_KEY`; the DeepSeek fallback key was observed 402/QUOTA in t25)
- `DSH_MATTERMOST_CWD` / `DSH_MATTERMOST_OUTBOX` — session cwd / outbox (defaults under this package's `workspace/`)
- `DEPT_KB_DIR` — department KB root (default `$HOME/workspace/dept-kb`)
- `DSH_MATTERMOST_REPO_DIR` / `DSH_MATTERMOST_BRIDGE_SCRIPT` / `DSH_MATTERMOST_PYTHON` — bridge repo root / script path / Python interpreter
- `DEPT_CODE_DIR` — source-code mirror root for the code tools (default unset → `search_code` et al. return `unavailable`)
- `DSH_MATTERMOST_WRITE_USERS` or `SUPERAGENT_WRITE_USERS` — comma-separated Mattermost user ids allowed to run write tools (default empty = deny all)
- `SUPERAGENT_CODE_SANDBOX` / `CODE_SANDBOX_IMAGE` / `CODE_SANDBOX_TIMEOUT` — enable/configure the Docker Python sandbox
- `DEPLOY1_HOST` / `DEPLOY1_USER` / `DEPLOY1_HTTP_BASE` / `DEPLOY1_SSH_KEY` / `DEPLOY1_BACKUP_DIR` — deploy_1 device endpoint, SSH identity and backup directory (unset host → deploy_1 tools return `unavailable`)

**Path assumption**: when the env vars above are unset, the bundle defaults assume this checkout sits at
`$HOME/workspace/dept-platform/dsh-mattermost` (and `$HOME/workspace/dept-kb` for the KB). This is the machine layout the
PoC was verified on; on another layout set `DSH_MATTERMOST_CWD`, `DSH_MATTERMOST_OUTBOX` and `DEPT_KB_DIR` explicitly
(and keep `mattermost-router.cwd`, `mattermost-router.outboxDir`, `mc-kb-tools.cwd`, `mc-business-tools.outboxDir` and
the bot `outboxDir` aligned).

The `im` row's `tools.readOnly` must stay `false` (the model needs `im_send` / `im_reply` / `im_send_file`).
`session-commands`' `/new` does not reset router sessions because `mattermost-router` is not in `resettable`; `/stop`
works. This is a documented PoC limitation.

### Gantt skill (`deploy1-gantt`)

`preset-mattermost` mounts a scoped `@deepseek-ai/dsh-skill-filesystem` (custom directory
`<repo>/dsh-mattermost/skills`, `includeDefaultRoots: false`) and `@deepseek-ai/dsh-tool-skill`; `skill` is in the
router allow-list. The skill file is
[`skills/deploy1-gantt/SKILL.md`](skills/deploy1-gantt/SKILL.md): when the user says “捞记录 / 最近成功记录 / 画甘特图 /
Gantt”, the bot must load it and use the fixed **软件→算法侧调用甘特图** style (submit/compute/archive colors, exact
UTC+8 labels, idle/prep bands, KPI cards, hardware panel, detail table). It reads compact call rows with
`deploy1_get_gantt_data`; it must not substitute a generic stage-duration chart or a table-only answer.

DSH captures a session's preset/tool composition when the session is created. Deploying this skill therefore affects
**new top-level threads**; existing threads keep their previous composition. Restart `dsh-mattermost.service` after
changing the skill or preset files.

## Create the Mattermost bot and start

1. Mattermost side: create a **separate** bot account (or a dedicated normal account), add it to the single test
   channel, and create a token. Do **not** reuse the production `super-agent` token/process. Get its user id:

   ```bash
   curl -s -H "Authorization: Bearer $MM_BOT_TOKEN" http://127.0.0.1:8065/api/v4/users/me
   # => {"id":"<bot user id>","username":"...","...":...}
   ```

2. Start DSH:

   ```bash
   cd /path/to/dept-platform
   DSH_HOME=/tmp/dsh-mm-rc4/home \
   DEPT_KB_DIR=/path/to/dept-kb \
   tools/dsh --profile mattermost-poc --no-open --port 0
   # stdout: dsh web: http://127.0.0.1:<port>/?token=...
   ```

3. Open the printed URL, go to the **Bots** page (provided by `im-connector-ui`), choose platform **mattermost** and
   create a bot:

   - `label`: `super-agent` (any name)
   - `appId`: the Mattermost bot user id from step 1
   - `secret`: the Mattermost bot token (stored in the credential store `im-connector/<bot id>`; not in YAML)
   - `options`: `{ "serverUrl": "http://127.0.0.1:8065" }` (optional `maxUploadBytes`, `requestTimeoutMs`,
     `typewriter` (default `true`),
     `outboxDir`; default `outboxDir` is `DSH_MATTERMOST_OUTBOX` or `$DSH_MATTERMOST_CWD/outbox`)
   - `access`: `{ "chats": ["<test channel id>"], "users": [], "writable": true }` — leave `dispatch` empty; the
     router plugin creates per-thread sessions. `users: []` admits any member of that channel; set Mattermost user ids
     to narrow it.

   No provisioning step exists for Mattermost; the bot is created from supplied credentials. The readiness check calls
   `GET /api/v4/users/me` and verifies the returned id equals `appId`.

4. Post `@<bot username> 这个平台怎么用` in the allowed channel. The bot replies inside that post's thread
   (`root_id = post id`). A second message in the same thread continues the same DSH session; another top-level post
   starts a new session.

Model credentials: an independent `DSH_HOME` starts with an empty `.credentials.yaml`. Configure a provider/model route
(Models page, or inject the API key environment variable without committing it), otherwise messages are stored but no
model answer is produced. This is a runtime precondition, not a package bug.

## Tests

```bash
cd /path/to/dept-platform/dsh-mattermost     # or: cd "$PKG"
node --test
```

The suite uses `node:test` and needs no network or Mattermost instance:

- `test/decode.test.js` — mention rules, self/from_bot/system filtering, `root_id || post.id` threads, attachment
  mapping, empty-message fallback, direct chats, referrer.
- `test/mode.test.js` — runs the `im-core` **offline conformance suite** for the `post` mode (79 cases), Markdown
  serialization, title envelope, degraded controls, media refs, `file_ids`, duplicate media, multi-post attachment
  splitting.
- `test/send.test.js` — `sendPayload` bodies (`channel_id` / `root_id` / `file_ids`), thread resolution order
  (explicit thread > matching referrer > quote), invalid/over-limit refusals, `PlatformError` classification for
  401/403/404/413/429/5xx/network, upload source and size policy, multipart API upload, internal attachment route
  authorization, WebSocket `posted` decoding, `getMessage`, identity mismatch, best-effort typing API, progress
  reaction API and progressive text reveal.
- `test/router.test.js` — deterministic thread keys, `ensure`/`deliver` arguments, ignore rules, error propagation,
  media guard (outbox allow, http link/image drop, outside file drop, symlink escape drop, data size limit, satori drop),
  `<at>`/`<emoji>` label smuggling and raw string Markdown pre-check (R1/R8), fail-closed behavior, plugin listener
  registration, default read-only tool allow list (includes `read_inbound_file`; no bash/write/edit/generic read),
  evidence-footer integration with the media guard and the reply-fallback wiring.
- `test/evidence.test.js` — KB/code/deploy_1 result normalization, commit linking, dedupe/cap, turn reset, and the
  automatic footer only on text publications.
- `test/typing.test.js` — native typing refresh/stop, thread scoping, and best-effort behavior.
- `test/progress.test.js` — status reaction add on start / remove on end, replacement across turns, and
  best-effort behavior for missing or failing adapters.
- `test/fallback.test.js` — trailing-text extraction, publish-on-missing-outbound, suppression after a successful
  publication, cancelled/empty/stale turns and failed-send logging.
- `test/kb.test.js` — marker validation, personal KB refusal, search scope/ranking, skipped index/log/governance files,
  `people/`/`drafts/` refusal, traversal/symlink/64 KiB limits, tool registration and execution, fail-closed start;
  `read_inbound_file` absolute/cwd-relative/root-relative reads, chat-directory scoping (other chat directories
  refused), outside paths, symlink, binary/NUL/PDF, directory, missing staging directory and 64 KiB limit; `kb_read`
  article-set restriction (`.git`, `raw/`, `templates/`, `AGENTS.md`, index/log/governance refused).
- `test/connector.test.js` — platform registration shape (`satoriId`, options schema, `adapterConfig`), readiness
  check outcomes (ready / identity mismatch / unauthorized / unreachable), `apply` registration.
- `test/upload.integration.test.js` — F1 regression: mounts the **real** `cordis-plugin-http` service, wires
  `ctx.fetch` to the same broken `http.get(file:)` path (proving it is not used), uploads a real `file:` resource to a
  local HTTP server standing in for Mattermost, and asserts the multipart body, headers, exact bytes and returned
  `file_infos[0].id`.
- `test/bridge-client.test.js` — JSON protocol, environment allow-list (no Mattermost token/DSH_HOME/LLM keys),
  declared errors, malformed/non-zero output, timeout, abort, output limit and missing runtime.
- `test/identity.test.js` — anchored `<im-trigger>` parsing, claimed-turn tracking (A/B queue race does not use
  `sessions.trigger`), turn/end and dispose cleanup, non-hosted/sub-agent/missing-header fail-closed, write-user list;
  same-turn different-user claims mark the turn `ambiguous` and deny writes until turn end (L2 `steer` fail-closed).
- `test/business-tools.test.js` — tool registration/allow-list, code range validation and bridge passthrough,
  `execute_python` artifact containment/cleanup/validation, `read_attachment` chat-scoped path boundary and size limits.
- `test/business-tools.integration.test.js` — real Python bridge + temporary git mirror + staged text attachment
  end-to-end (requires `git` and the Python requirements; skipped only if the binaries are absent).
- `test/device-tools.test.js` — deploy_1 registration/allow-list, read dispatch and argument validation, per-turn
  user authorization for both write tools (`dry_run=true` included), unauthorized/missing actor/non-hosted/sub-agent/
  empty writeUsers denial without bridge calls, actor forwarding, trial arguments and single-call error mapping;
  steer same-turn A/B claims deny both users until turn end, then a new turn authorizes normally.
- `test/dsh-home-guard.test.js` — executable L1 check: `tools/dsh` refuses `/home/industai/.dsh` with trailing slash,
  `.`/`..` segments, relative `./.dsh` and a symlink resolving there, while an isolated home still works.
- `test/runtime-lock.test.js` — L3 checks: committed runtime lock matches the npm lock/package.json/key package
  integrity; `tools/dsh` refuses a tampered runtime tree; setup rejects version env overrides.

The Python bridge tests use `unittest`:

```bash
cd /path/to/dept-platform
python3 -m unittest discover -s tests -p 'test_dsh_tool_bridge.py'
```

Manual end-to-end steps: [`test/e2e/README.md`](test/e2e/README.md).

## Verification evidence (rc.4, t12/t13/t14)

Run in `/tmp/dsh-mm-rc4/home` (isolated `DSH_HOME`; production `~/.dsh` untouched):

- `tools/dsh --version` → `0.3.0-rc.4`.
- `tools/dsh --profile mattermost-poc --dump-config` → exit 0, **1558 lines** (t13/t14 add `mc-business-tools` and deploy_1 tools), empty stderr; contains
  `im-http`, `im-core`, `im-markdown`, `im`, `im-session-commands`, `im-connector`, `im-connector-mattermost`,
  `mattermost-router`, `preset-mattermost`, `mc-business-tools` and all 18 business tools in `restrict.allow`.
- Node 24.22.3 + rc.4 包：`cd dsh-mattermost && node --test` → **77 tests / 77 pass / 0 fail**（含 F3/F4、L1 DSH_HOME 防护、L2 steer 歧义、L3 runtime lock 测试）。
- 运行时锁定：`tools/setup-dsh-runtime.sh` 从 `tools/dsh-runtime/package-lock.json` 用 `npm ci` 安装；`tools/check-dsh-runtime.mjs` 校验 Node 版本、14 个关键 `@deepseek-ai/*` 包版本/integrity 与 npm lock SHA；`tools/dsh` 每次启动前执行该检查。
- Python bridge tests: `python3 -m unittest discover -s tests -p 'test_dsh_tool_bridge.py'` → **13 tests / OK**
  (includes deploy_1 dispatch, actor double-check, `dry_run`, protected fields and conflict mapping);
  existing `test_device_access.py` 7/7 still passes.
- F3/F4 修复：真实测试账号经 safety proxy 调用 `deploy1_get_run` 与 `deploy1_trial_model`（仅 `localization_preview` 试算），
  结果均通过 DSH output schema 校验（`error:null` 等字段保留），代理 PUT=0；拒绝审计区分 `not_write_user` / `no_actor` 并记录已解析 user id。
- `tools/dsh --profile mattermost-poc --no-open --port 0`（`DEPT_KB_DIR` 指向部门库）→ 打印
  `dsh web: http://127.0.0.1:<port>/?token=...`，stderr 为空，保持运行直到 25s timeout。
- rc.4 的 `cordis-plugin-http` 仍复现 F1（`ctx.http.get(file:)` → 405）；`upload.integration.test.js` 仍通过，
  说明 `uploadResource` 绕过仍生效。

### Historical rc.2 evidence (kept for record)

Run in `/tmp/dsh-mm-engineer/home` (isolated `DSH030_HOME`; production `~/.dsh` untouched):

- `node --test` → 50 tests, 50 pass, 0 fail (about 0.4 s).
- `$DSH030 --profile mattermost-poc --dump-config` → exit 0, 1511 lines, empty stderr; contains
  `im-connector-mattermost`, `mattermost-router`, `preset-mattermost`, `mc-kb-tools`.
- `$DSH030 --profile mattermost-poc --dump-config-schema` → imports every plugin module and reports our rows as
  `status: "schema"` (`/241` connector, `/242` router, `/243` preset). Its non-zero exit comes from pre-existing
  `preset-*` rows (`/227`–`/231`, `/243`) hitting the loader's generic "unrecognized Loader tree carrier" diagnostic;
  the same diagnostic appears for every `@deepseek-ai/dsh-agent-preset` row, not only our preset.
- `$DSH030 --profile mattermost-poc --no-open --port 0` (with `DEPT_KB_DIR` pointing at the department KB) →
  prints `dsh web: http://127.0.0.1:<port>/?token=...`, empty stderr, stayed running until the 25 s test timeout.
  This proves composition/import/startup, not a model-backed end-to-end conversation (see blockers below).
- After the F1 fix, a direct upload through `uploadResource` + real `cordis-plugin-http` against the Mattermost test
  instance (`dsh-poc-test` channel, test bot) returned `file_infos[0].id = gwz7cmpxtbgiiqwqd3g3iyza3h`
  (`sample.png`, 2135 bytes, `image/png`, `channel_id` matches); downloading the file back matched the original bytes
  exactly. The full `im_send_file` end-to-end retest is performed by the verifier after restarting DSH with the fixed
  package.
- After the F2 fix, `read_inbound_file` was run against the real file staged by the verifier's DSH run at
  `workspace/.dsh/im/e55eebca/15.1-inbound-note.txt`: it returned path
  `.dsh/im/e55eebca/15.1-inbound-note.txt`, 84 bytes and the body containing `紫色海豚-7261`; `/etc/passwd` and
  `outbox/sample.txt` were rejected. End-to-end `im_read_file` → `read_inbound_file` retest is performed by the verifier
  after restarting DSH with the updated package.

## Known limitations and blockers

1. **No model credentials in the isolated home**: a real answer requires a configured model route/API key. Verification
   without it can only cover admission, storage, session creation and (with a mock/test fixture) outbound calls.
2. **Runtime install is external**: this branch does **not** commit `node_modules` or a Node binary. Run
   `tools/setup-dsh-runtime.sh` once (outside the repo, default `$HOME/.local/share/dsh-runtime`), then
   `cd dsh-mattermost && node scripts/link-runtime.mjs`. Setup installs with `npm ci` from the committed
   `tools/dsh-runtime/package-lock.json` and verifies `tools/runtime.lock.json`; use `--force` to reinstall (versions and
   version env overrides are pinned by the lock). `tools/dsh` checks the runtime on every launch and refuses a
   mismatched tree. The old desktop app.asar extraction path (`tools/dsh030`, `/tmp/dsh-runtime`) is historical only and
   must not be used for final acceptance.
3. **Links are dropped**: the PoC guard rejects every `<a>`/Markdown link whose target is not a file inside `outbox/`.
   The persona prompt instructs the model to cite KB paths as plain text and never write Markdown links/images; if a
   model ignores this, the whole publication is dropped (the tool result reports `failed/dropped`).
   `<at>`/`<emoji>` labels are allow-listed (R1) and raw string content is pre-parsed as Markdown (R8).
4. **Progress reaction and a typewriter reveal, but no live token stream**: `output: none`; the final answer is one
   `im_reply`/`im_send`/`im_send_file` post. While the turn runs, a `⏳` reaction sits on the question post and is
   removed at turn end; the native Mattermost typing indicator is also shown. Long text answers are posted and then
   revealed with progressive edits, not streamed token-by-token while the model generates. Narrow responsive clients
   may hide the native indicator, but the reaction and the typewriter reveal remain visible.
5. **Top-level @ goes to a thread**, not the channel timeline; threads require `@bot` on each message (`addressed` is
   mention-based, `@all`/`@channel` are not treated as addressing).
6. **No backfill**: Mattermost does not replay missed `posted` events after disconnect; messages posted while DSH is
   down are lost. Session recovery is about DSH sessions, not message replay.
7. **Single process per `$DSH_HOME`**: two DSH processes on the same home would split WebSocket events and storage.
8. **No thread-level reset**: `/new`/`/clear` from `session-commands` do not reset router sessions (by design, to avoid
   resetting every thread in the channel); `/stop` works.
9. **Attachment metadata**: inbound decoding resolves file info (cached 5 minutes); a failed lookup degrades the
   attachment to a `<file name="file">` element, and the internal route re-validates post membership and channel
   ownership before serving bytes.
10. **Inbound attachment reading scope**: `read_inbound_file` returns UTF-8 text up to 64 KiB; `read_attachment` extracts
    text from PDF/PPTX/DOCX/XLSX/plain text up to 50 MiB (text ≤ 12000 chars) and returns a `note` when parsing is
    unsupported/fails. Images are read with `im_read_image`. Neither tool can read arbitrary workspace/host files — only
    staged paths under this session's chat directory `<session cwd>/.dsh/im/<chat-hash>/`. Cross-chat readability is
    closed for the PoC's single-chat setup (R4); the chat directory uses dsh-im's `sha256(chatKey)[:8]` naming and must
    be updated if upstream changes that staging layout (fails closed otherwise).
11. **KB index is not live**: `kb_search` loads documents once at plugin start; after the dept-kb daily job updates
    articles, restart DSH (or mount a new session/process) to see the new content.
12. **`media.source.internal=false` nuance** (R5): that flag only rejects private-address `http(s)` media; `satori:`
    sources are still served by the receiving bot's internal route. In this PoC the model sees media as `[图片 #seq.idx]`
    labels, not raw `satori:` URLs, and there is no tool that accepts a raw URL, so exploitation depends on post/file ids
    being unguessable; the internal route additionally re-checks that the file belongs to the post and channel.
13. **Python bridge dependency**: the code/attachment/Python tools require `python3` with `requirements.txt` installed in
    the DSH process environment; if the bridge or one of its libraries is missing, that tool returns `unavailable` and
    other tools keep working. The bridge is one process per call, with stdin/stdout JSON and a fixed op table; it is not
    a general Python executor. `execute_python` additionally needs Docker (`SUPERAGENT_CODE_SANDBOX=1` + sandbox image).
14. **Write authorization is turn-scoped**: `deploy1_update_model` / `deploy1_trial_model` (including `dry_run=true`)
    authorize using the Mattermost user of the currently claimed turn from `<im-trigger>` + `agent/inbox/claimed`.
    The default `followup` mode keeps turns separate. `steer` is supported only fail-closed: if two different
    Mattermost users are claimed into the same turn, the turn is marked `ambiguous` and **all** write tools return
    `unauthorized` for both users until that turn ends; a fresh turn starts clean (recommended: keep `followup` for
    multi-user groups). Missing header/actor, non-hosted sessions, sub-agents and empty `writeUsers` are denied.
    Audit currently goes to the DSH logger (tool/user/model/dry_run/code/backup only, no change values/tokens); there is
    no separate persistent audit file yet — production should ship logs or add an audit sink. Real write/trial E2E is
    t15 (only dry_run/trial are allowed for review; do not save production models).
15. **Artifact retention**: `execute_python` leaves generated images and single-file HTML under `outbox/artifacts/<uuid>/` so the model can
    pass them to `im_send_file` (empty/failed artifact directories are removed). There is no automatic pruning yet;
    operators should clean old `outbox/artifacts/*` directories periodically. `outbox/` remains the only local media
    source accepted by the router guard and adapter upload check.
