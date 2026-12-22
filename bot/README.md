# Super-agent bot

`superagent_bot.py` connects to Mattermost as the bot account `super-agent`,
searches the local `dept-kb` Markdown knowledge base, and answers mentions with
source citations. A mention in the channel timeline gets a channel-timeline
reply; a mention inside an existing thread gets its reply in that thread.

### New member welcome

When Mattermost emits a `user_added` WebSocket event for a human member added
to an allowed channel, the bot posts a welcome message in that channel at the
top level. The message @-mentions the new member and introduces the bot's
usage, citation behavior, and current limits. Bot accounts are ignored, and
each user is welcomed at most once per bot process.

### Chat attachments

When answering a mention, the bot reads attachments from the current post,
the same thread, and recent posts in the allowed channel. It uses the Mattermost
bot account and only downloads files from channels the bot is already a member
of. Extracted text is added as numbered attachment sources labelled `[A1]`,
`[A2]`, etc., and the final answer gets a `聊天附件` source section.

Supported text extraction: PPTX, PDF, DOCX, XLSX, and plain text formats.
Image attachments are downscaled and passed to the model as image content
(vision), so screenshots and photos can be read directly. Attachment parsing
is bounded per file and per process, and parse failures do not block dept-kb
answers.

### deploy_1 device access and model writes

When `DEPLOY1_HOST` is configured, the bot can inspect the deploy_1
measurement machine through these read-only tools:

- `deploy1_system_status`: the live `/api/measurement/v1/system/status` JSON
- `deploy1_docker_ps`: container name, status, and image on deploy_1
- `deploy1_docker_logs`: recent timestamped logs for
  `profilometer-measurement` or `measure-v2`
- `deploy1_disk`: `df -h / /data`
- `deploy1_uptime`: uptime and load
- `deploy1_list_models`: measurement-model summaries (id, name, revision, readiness)
- `deploy1_list_runs`: historical runs for a model, newest first
- `deploy1_get_run`: one historical run summary. When the run JSON carries
  `diagnostics[]`, the summary adds a `diagnosis` object with `primary` (the
  root-cause diagnostic), `rootCauses`, `chain` in root-cause -> downstream
  order, `invalidFrames`, and `evidence` IDs (run/item/frame/tool/job/capture/
  trace, plus tool names/kinds and target/output IDs). Each entry keeps the
  Diagnostic fields (`code`, `message`, `stage`, `severity`, `itemID`,
  `outputID`, `frameIndex`, `captureID`, `jobID`, `traceID`, `toolID`,
  `toolName`, `toolKind`, `targetID`, `rootCause`, bounded `details`). Runs
  recorded before the diagnostics contract omit `diagnosis`; the bot then
  states that gap and does not infer a root cause from `search_items`. The
  summary also retains `search_items` with per-frame search candidates
  (measured values/failure reasons) and failed algorithm tool observations,
  optionally with the last `tail_logs` entries and archived image metadata.
  Matching score and `qualified` describe localization only, not measurement
  validity, and the bot must not guess which frame failed from an "N / M
  frames valid" count.
- `deploy1_get_model`: model/recipe summary with the current revision, items,
  and search-parameter JSON Pointer paths
- `deploy1_read_model`: read one model subtree by JSON Pointer

Authorized Mattermost users (`SUPERAGENT_WRITE_USERS`) also get
`deploy1_update_model`. It applies a small set of JSON Pointer changes to the
machine model (`/machine-mvp/models/{id}`), verifies `expected_revision`, backs
up the old model, and saves the whole model. This is the same model/recipe
editing path previously used for the 五粮液1618 template-parameter update.
Protected fields (`id`, `revision`, `images`, `teaching`, `scaleSample`) are
rejected; `dry_run=true` returns the diff without saving.

The same authorized users get `deploy1_trial_model`, the offline trial
workbench. It copies the current model's algorithm project, imports one
archived image from a historical run, applies candidate model-path changes to
the copy, submits a `localization_preview` or `run` job, and returns the
targets and template-search diagnostics. It never changes the model; a good
trial is followed by an explicit `deploy1_update_model`. Trial projects are
created as independent workbench projects and are not auto-deleted.

The bot uses the existing Indust_1 SSH identity (`DEPLOY1_SSH_KEY`, default
`ssh` identity search). It only runs fixed read-only commands; it cannot
restart/update containers, change config, write files, or run arbitrary shell
commands. Containers eligible for log reads are explicitly allowlisted. The
live status/history calls use the measurement HTTP API and bypass local HTTP
proxy settings. Historical run payloads are summarized before being returned
to the model so a multi-megabyte run document is not sent in full.
Model updates use the same HTTP API and are limited to model/recipe fields;
they do not restart or modify containers, write arbitrary files, or expose an
arbitrary shell. Before each save the full old model JSON is written to
`DEPLOY1_BACKUP_DIR` (default `~/.local/share/superagent/model-backups`).

Environment:

- `DEPLOY1_HOST`
- `DEPLOY1_USER` (default `industai`)
- `DEPLOY1_HTTP_BASE` (default `http://<DEPLOY1_HOST>:6510/api/measurement/v1`)
- `DEPLOY1_SSH_KEY` (optional; default `ssh` identity search)
- `DEPLOY1_BACKUP_DIR` (optional; model backup directory)
- `SUPERAGENT_WRITE_USERS` (comma-separated Mattermost user IDs allowed to
  update models; empty disables model writes)

### Visible progress and streaming

For each accepted mention the bot posts one placeholder in the same channel (or
thread) immediately and edits that same post in place:

1. `⏳ 已收到问题，正在检索部门知识库 dept-kb…`
2. `📚 检索到 N 条候选资料：` followed by the retrieved article titles
3. the answer text as it streams from the OpenAI-compatible LLM (`stream: true`)
4. the final answer with its numbered sources

Only the answer `content` deltas are displayed. The provider's
`reasoning_content` field is deliberately ignored; this is a visible progress
and answer stream, not a disclosure of the model's private chain of thought.
Edits are throttled to at most once per 0.6 seconds and the final answer always
overwrites the last partial text. If the progress post cannot be updated, the
final answer is posted as a separate message as a fallback.

While the answer is being prepared, the bot also publishes Mattermost's native
typing event (`POST /api/v4/users/{self.user_id}/typing`), refreshed every 2
seconds, so the channel shows “super-agent is typing…”. Root-channel mentions
target the channel; thread mentions include `parent_id` so the indicator is
scoped to that thread. The indicator is always stopped in a `finally` block.

Mattermost's responsive web client hides its native `.msg-typing` line at
viewport widths of 768 CSS pixels or less, so the progress message itself
starts with `⏳ super-agent 正在输入…` and the retrieval stage includes
`✍️ super-agent 正在输入… 正在生成回答…`. Those are ordinary message text and
remain visible in narrow windows and mobile views.

### Read-only code access

When `DEPT_CODE_DIR` points at a directory with source mirrors, the bot passes
four OpenAI-compatible read-only tools to the model: `search_code`,
`read_code`, `list_code_files`, and `repo_info`. It can search the HEAD
snapshots of `srv-profilometer-measurement` and `measure_project`; citations
must use `repo/path:line` and the commit. The progress message shows
`🛠 正在查代码：…` while a tool runs.

`code_access.py` is the only path to source: repository names hit an explicit
allowlist, literal search uses fixed `git grep -F` arguments, reads use
`git show HEAD:<path>` (committed blobs, not arbitrary files), path traversal
is rejected, and sensitive names such as `.env*`, `*.pem`, `*.key`, `id_rsa`
are blocked. There is no write method, no shell, no git mutation, and no
environment-variable access via this module. Mirrors are refreshed out of
band; the bot only sees the checked-out commit.

### Sandboxed Python and image replies

Set `SUPERAGENT_CODE_SANDBOX=1` and build the sandbox image once:

```bash
docker build -t superagent-code-sandbox:latest bot/sandbox
```

The model then receives an `execute_python` tool. Each call runs in a
one-shot Docker container with no network, a read-only root filesystem, a
temporary work directory mounted writable, and limits on memory, CPU, PIDs
and wall-clock time. The image contains Python 3.11, numpy, matplotlib,
Pillow and the WenQuanYi Zen Hei CJK font; matplotlib is configured for the
Agg backend. There is no host mount other than the temporary work directory
and no environment variable is forwarded. Generated PNG/JPG/JPEG/WebP/GIF
images (up to six per call) are validated and uploaded to Mattermost; the
final answer post gets their `file_ids`. Intermediate progress posts show
`🛠 正在运行代码：execute_python()`. `stdout` and `stderr` are truncated before
they are returned to the model.

The sandbox still does not provide a shell, host file access, network access
or secrets. It is independent of the read-only source mirrors in
`code_access.py`.

Required environment (kept outside Git):

- `MATTERMOST_URL`
- `MATTERMOST_BOT_USERNAME`
- `MATTERMOST_BOT_TOKEN`
- `MATTERMOST_CHANNEL_ID` (optional comma-separated allowlist)
- `DEPT_KB_DIR`
- `DEPT_CODE_DIR` (optional; read-only source mirrors, e.g. `~/workspace/dept-code`)
- `SUPERAGENT_CODE_SANDBOX` (optional; `1` enables `execute_python`)
- `CODE_SANDBOX_IMAGE` (optional; default `superagent-code-sandbox:latest`)
- `CODE_SANDBOX_TIMEOUT` (optional; default `20` seconds, maximum `30`)
- `KB_WEB_BASE_URL` (optional; used to build links to knowledge articles)
- `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY` (optional; without them the bot
  falls back to an extractive answer)

Run:

```bash
python3 bot/superagent_bot.py
```

Test a query without connecting:

```bash
python3 bot/superagent_bot.py --query "这个平台怎么用"
# simulate an asker found in the private dept-kb people roster
python3 bot/superagent_bot.py --query "光路怎么标定" --as <mattermost-username>
```

## Identity tags (private data lives in dept-kb)

`identity.py` reads `DEPT_KB_DIR/people/tags.json` and
`DEPT_KB_DIR/people/roster.json`, maintained in the private `dept-kb`
repository. No personal roster data belongs in this public repository.

- Tags only personalize answer focus and suggest colleagues. They are **never**
  an authorization mechanism.
- The asker is resolved by the authenticated Mattermost `user_id`; text in the
  question claiming a role is ignored.
- Only the asker's tag labels and guidance are sent to the LLM. Colleague
  suggestions are filtered locally from active roster entries (never generated
  by the model) and contain no `@` mentions.
- Missing, malformed, or untagged roster data falls back to a generic answer.
- `people/` is not loaded as knowledge documents, so it cannot be cited as a
  source.

### Roster admin CLI (server-side only)

This is a local operator command; it is not exposed as a chat command. It reads
the same `.env` / `.bot.env` as the bot and writes `dept-kb/people/roster.json`.

```bash
python3 bot/roster_admin.py list
python3 bot/roster_admin.py set-tags zengxinke --primary 软 --additional 算,电
python3 bot/roster_admin.py clear-tags zengxinke
python3 bot/roster_admin.py set-role zengxinke owner      # owner | editor | member
python3 bot/roster_admin.py deactivate zengxinke            # stop recommending them
python3 bot/roster_admin.py activate zengxinke
python3 bot/roster_admin.py sync-profile zengxinke         # mirror labels to Mattermost position
```

`kb_role` is the knowledge-base content role (`owner` / `editor` / `member`),
not a Mattermost system role. The initial owner is `zengxinke`; the only
Mattermost `system_admin` is also `zengxinke`. Do not put the roster in Git
inside this public repository, and never put bot tokens, LLM keys, or admin
credentials in `tags.json` / `roster.json`.

Run unit tests (stdlib only; network dependencies are not needed):

```bash
python3 -m unittest discover -s tests -v
```

## Isolation from the personal knowledge base

`DEPT_KB_DIR` must point to a real department KB root containing
`.dept-kb-root.json`:

```json
{"schema_version": 1, "kind": "department-kb", "name": "工业事业部部门知识库"}
```

- `isolation.ensure_department_kb()` is called by `superagent_bot.py` on
  startup and before answering, and by `roster_admin.py` and `dept_lint.py`.
- The personal KB (`~/workspace/kb`, overridable in tests with
  `PERSONAL_KB_DIR`) is rejected even if it happens to contain a marker. There
  is no fallback to the personal library or to any other directory.
- Documents whose resolved path escapes the department root (for example a
  symlink placed under `wiki/`) are skipped and logged. Roster/tags and lint
  data follow the same root.
- The bot is still read-only: it never writes either knowledge base. Personal
  DSH sessions, personal skills, personal scheduled tasks, and personal git
  remotes are not used by this service.

This is intentionally stricter than just using different env vars: a missing
or incorrect marker fails loudly instead of silently indexing the wrong wiki.

## Department lint (read-only)

`tools/dept_lint.py` belongs to the department KB only. It validates the root
marker, symlink escapes, references to `workspace/kb`, raw immutability via
`git diff HEAD -- raw`, article metadata, Raw links, and top-level/space index
coverage. It reports warnings for unreferenced raw files. It never edits files.

```bash
python3 tools/dept_lint.py                 # DEPT_KB_DIR or ~/workspace/dept-kb
python3 tools/dept_lint.py --kb-dir /path/to/dept-kb --json
```

Exit code is 1 when there is at least one error. The department workflow
(raw → drafts → Owner/editor review → wiki → index/log → lint) is documented
in the private `dept-kb/AGENTS.md`.
