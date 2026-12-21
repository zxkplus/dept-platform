# @local/dsh-mattermost — Mattermost platform plugin PoC

> **导入分支说明（t11）**：本目录由 PoC 工作区导入 `dept-platform` 分支 `feat/dsh-mattermost`；包内默认路径、文档与测试命令已改为本仓库的 `dept-platform/dsh-mattermost` 与 `../docs/`（不提交 `node_modules`、`workspace/.dsh` 或任何测试产物）。PoC 在 **DSH 0.3.0-rc.2**（桌面 AppImage + 历史包装器 `dsh030`）上完成验证；`dsh030` **不在本仓库**，不是新分支运行时，`package.json` 的 peerDependencies 目前仍指向 rc.2。官方 DSH 0.3.0-rc.4 运行时切换由 t12 接入；在 t12 完成前，下文的 `$DSH030` 命令仅用于历史复现，不要用于生产。

Minimal Mattermost platform plugin for the **DSH 0.3.0-rc.2** IM runtime. It keeps the Mattermost side thin:
a Satori `Adapter` for Mattermost REST/WebSocket, a connector registration for the Bots page, a small thread ->
hosted-session router with an outbound media guard, two read-only `dept-kb` tools and a bounded text reader for
staged inbound attachments.

Design: [`../docs/dsh-mattermost-poc-design.md`](../docs/dsh-mattermost-poc-design.md)
Transport inventory: [`../docs/mattermost-transport-map.md`](../docs/mattermost-transport-map.md)
PoC legacy launch path (DSH 0.3.0-rc.2, historical): [`../docs/dsh-0.3.0-launch.md`](../docs/dsh-0.3.0-launch.md)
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
  `kb_search`, `kb_read`, `read_inbound_file`. No bash / write / edit / generic fs / Python sandbox / device tools.
- **Inbound text attachments**: `im_read_file` stages a non-image attachment under the session's `.dsh/im/`; the model
  then calls `read_inbound_file` with the returned path to get its UTF-8 text body. The tool only reads files inside the
  calling session's **own chat directory** `<session cwd>/.dsh/im/<sha256(chatKey)[:8]>/` (R4; chat keys come from the
  session bindings and hosted ancestors, other chats' staged files are refused), refuses symlinks (in any path
  component), paths escaping that directory, binary files (known binary extensions, NUL bytes or invalid UTF-8; images
  use `im_read_image`) and files over 64 KiB. Binary documents such as PDF/DOCX/XLSX/PPTX are not readable as text and
  the model is instructed to say so rather than pretend it read them.
- **Read-only KB**: `kb_search` / `kb_read` over a `dept-kb` root carrying `.dept-kb-root.json`
  (`schema_version: 1`, `kind: department-kb`). Missing/invalid marker fails closed; the personal KB is refused;
  `people/` and `drafts/` are not readable. `kb_read` is limited to the published article set (`README.md`,
  `wiki/**/*.md`, `spaces/*/wiki/**/*.md`, `spaces/*/README.md`) and refuses hidden paths (`.git`, `.gitignore`),
  `raw/`, `templates/`, `AGENTS.md` and index/log/governance files. `kb_search` indexes the KB **once at plugin start**;
  after the department KB daily update, restart DSH to pick up new/changed articles.
- **Outbound**: Markdown replies via `im_send` / `im_reply`; files/images via `im_send_file` or inline `<img>`/`<file>`
  from `workspace/outbox/`. Uploads use `POST /api/v4/files` multipart and `file_ids` on `POST /api/v4/posts`.
  The adapter reads `file:` / `data:` / `base64:` resource bytes itself (`fs` / inline decoding) instead of
  `PrepareContext.fetch`; DSH 0.3.0-rc.2's `ctx.fetch` calls `ctx.http.get(file:)`, whose lower-case `'get'`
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
- **Recovery**: adapter keeps no mapping; router key is deterministic and `dsh-im` persists `im_sessions` plus Session
  logs under `$DSH_HOME`. Keep `$DSH_HOME` on persistent storage and use one process per home.
- **Not in this PoC**: progress placeholder / patch edits / typing indicator, `/new`/`/clear` thread reset, channel
  timeline replies, history backfill, thread/channel history attachments, buttons/selects/reactions, multi-channel and
  multi-bot, `members`, `getMessageList`, edit/delete. See design §2.2.

## Package layout

```
dsh-mattermost/
  package.json                 # "@local/dsh-mattermost", ESM, exports ., ./connector, ./router, ./kb-tools
  cordis.patch.yml             # bundle layer: connector, router, preset-mattermost
  .gitignore                   # node_modules, workspace/.dsh, logs
  scripts/link-runtime.mjs     # rebuild node_modules from the mounted DSH AppImage (app.asar + unpacked overlay)
  src/
    index.js                   # default export MattermostBot (Adapter)
    connector.js               # registers platform `mattermost` with ctx.imConnector + check()
    router.js                  # im/message thread router + im/before-send media guard
    kb-tools.js                # kb_search / kb_read + read_inbound_file (.dsh/im text reader)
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
  test/                        # node --test unit/contract tests
  test/e2e/README.md           # manual end-to-end verification steps
  workspace/
    README.md
    outbox/                    # the only directory media may be sent from (sample.png / sample.txt)
```

## Dependencies / local runtime link

The package imports the DSH 0.3.0-rc.2 runtime packages:

- `@deepseek-ai/cordis`, `@deepseek-ai/cordis-plugin-http`
- `@deepseek-ai/cordis-plugin-im-core` (5.0.1), `@deepseek-ai/cordis-plugin-im-markdown` (4.0.1),
  `@deepseek-ai/satori-element` (4.0.1), `@deepseek-ai/schemastery` (3.20.0)
- `@deepseek-ai/dsh-im`, `@deepseek-ai/dsh-im-connector`, `@deepseek-ai/dsh-tools` (0.3.0-rc.2)

`node_modules` is **not** committed in this branch. During the PoC, `dsh-mattermost/node_modules` was a symlink to the
DSH 0.3.0-rc.2 runtime's extracted `node_modules` (`/tmp/dsh-runtime/node_modules`, unpacked from the desktop
`app.asar`); that is how the linked local package resolved `@deepseek-ai/*` (pnpm prints a peer-dependency warning when
linking a local package). The `scripts/link-runtime.mjs` helper and `/tmp` runtime are PoC-legacy workarounds; the
stable dependency setup for this branch is handled by t12.

### Rebuild the legacy local runtime link (DSH 0.3.0-rc.2, historical)

This helper is only for reproducing the PoC against a mounted desktop AppImage; it is not the production dependency
solution (t12). The mount point can change between launches. Rebuild the extracted tree (including the
`app.asar.unpacked/node_modules` overlay such as `fflate`, which the real asar runtime reads from disk) and relink:

```bash
cd /path/to/dept-platform/dsh-mattermost
APPDIR=/tmp/.mount_DSH-NEpCoMOg     # or: export DSH030_APPDIR=... from the current AppImage mount
node scripts/link-runtime.mjs --appdir "$APPDIR" --out /tmp/dsh-runtime
# equivalent to: npm run runtime:link -- --appdir "$APPDIR" --out /tmp/dsh-runtime
readlink node_modules                 # -> /tmp/dsh-runtime/node_modules
node --test                           # 50 tests
```

The script extracts regular file entries of `resources/app.asar`'s `node_modules` and overlays
`resources/app.asar.unpacked/node_modules`. On another machine you can instead install the declared peer
dependencies into `dsh-mattermost/node_modules` (must match DSH 0.3.0-rc.2's `dsh-im`/`dsh-tools` and im-core 5.0.1).
`node_modules` is ignored by `.gitignore`.

Do **not** use the PATH `dsh` (0.1.5-rc.1). The PoC runtime is the historical DSH 0.3.0-rc.2 launcher `$DSH030`
(legacy wrapper `tools/dsh030` from the PoC workspace, **not included in this repository**; see
[`../docs/dsh-0.3.0-launch.md`](../docs/dsh-0.3.0-launch.md), marked historical). Set `DSH030=/path/to/legacy-dsh030`
for the reproduction commands below; after t12 lands the official `@deepseek-ai/dsh` runtime, use that instead.

## Build an isolated DSH profile (does not touch existing profiles)

```bash
REPO=/path/to/dept-platform                         # substitute your checkout (this machine: /home/industai/workspace/dept-platform)
PKG="$REPO/dsh-mattermost"
DSH030=/path/to/legacy-dsh030                    # DSH 0.3.0-rc.2 PoC launcher, not in this repo; t12 replaces it
export DSH030_HOME=/tmp/dsh-mm-engineer/home    # any isolated, persistent home
mkdir -p "$DSH030_HOME"
cd "$REPO"

# 1) create the profile from the shipped web template
"$DSH030" --profile mattermost-poc --from-default-profile web --dump-config >/dev/null

# 2) add the IM bundle first, then the local Mattermost bundle (order matters)
"$DSH030" plugin --profile mattermost-poc add @deepseek-ai/dsh-im-bundle@0.3.0-rc.2
"$DSH030" plugin --profile mattermost-poc add "link:$PKG"

# 3) verify composition
"$DSH030" --profile mattermost-poc --dump-config | grep -nE "id: (im-http|im-core|im-markdown|im$|im-connector|im-connector-mattermost|mattermost-router|preset-mattermost)$"
```

Expected: bundles are ordered `@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`, `@deepseek-ai/dsh-im-bundle`,
`@local/dsh-mattermost`; `--dump-config` exits 0 and contains `im-connector-mattermost`, `mattermost-router` and
`preset-mattermost`. With the current package this is 1511 lines in the verified test home (see `Verification evidence`
below).

### Configuration

The bundle's `cordis.patch.yml` supplies defaults; the profile's `cordis.patch.yml` can override any row:

```yaml
- id: mattermost-router
  name: '@local/dsh-mattermost/router'
  config:
    agentPreset: mattermost-bot
    provider: deepseek-official       # must match a model route configured in the profile
    model: deepseek-flash
    cwd: /abs/path/to/dsh-mattermost/workspace
    delivery: followup                # followup | steer
    outboxDir: /abs/path/to/dsh-mattermost/workspace/outbox
    maxInlineBytes: 10485760
    restrict:
      allow: [im_read, im_history, im_read_image, im_read_file, im_send, im_reply, im_send_file, kb_search, kb_read, read_inbound_file]
```

`mc-kb-tools` also takes `cwd` (bundle default uses `DSH_MATTERMOST_CWD`, the same default as the router). If a
profile overrides `mattermost-router`'s `cwd`, override `mc-kb-tools`' `cwd` with the same value (or set
`inboundDir`) so `read_inbound_file` points at the session's `.dsh/im` staging directory. The adapter and connector
take the same `outboxDir` (connector option `outboxDir`, default `DSH_MATTERMOST_OUTBOX` or
`$DSH_MATTERMOST_CWD/outbox`); keep the router `outboxDir`, adapter `outboxDir` and bot option `outboxDir` aligned —
if they differ, uploads fail closed.

Environment overrides used by the bundle defaults:

- `DSH_MATTERMOST_PROVIDER` / `DSH_MATTERMOST_MODEL` — model route (defaults `deepseek-official` / `deepseek-flash`)
- `DSH_MATTERMOST_CWD` / `DSH_MATTERMOST_OUTBOX` — session cwd / outbox (defaults under this package's `workspace/`)
- `DEPT_KB_DIR` — department KB root (default `$HOME/workspace/dept-kb`)

**Path assumption**: when the env vars above are unset, the bundle defaults assume this checkout sits at
`$HOME/workspace/dept-platform/dsh-mattermost` (and `$HOME/workspace/dept-kb` for the KB). This is the machine layout the
PoC was verified on; on another layout set `DSH_MATTERMOST_CWD`, `DSH_MATTERMOST_OUTBOX` and `DEPT_KB_DIR` explicitly
(and keep `mattermost-router.cwd`, `mattermost-router.outboxDir`, `mc-kb-tools.cwd` and the bot `outboxDir` aligned).

The `im` row's `tools.readOnly` must stay `false` (the model needs `im_send` / `im_reply` / `im_send_file`).
`session-commands`' `/new` does not reset router sessions because `mattermost-router` is not in `resettable`; `/stop`
works. This is a documented PoC limitation.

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
   DSH030_HOME=/tmp/dsh-mm-engineer/home \
   DEPT_KB_DIR=/path/to/dept-kb \
   "$DSH030" --profile mattermost-poc --no-open --port 0
   # stdout: dsh web: http://127.0.0.1:<port>/?token=...
   ```

3. Open the printed URL, go to the **Bots** page (provided by `im-connector-ui`), choose platform **mattermost** and
   create a bot:

   - `label`: `super-agent` (any name)
   - `appId`: the Mattermost bot user id from step 1
   - `secret`: the Mattermost bot token (stored in the credential store `im-connector/<bot id>`; not in YAML)
   - `options`: `{ "serverUrl": "http://127.0.0.1:8065" }` (optional `maxUploadBytes`, `requestTimeoutMs`,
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
  authorization, WebSocket `posted` decoding, `getMessage`, identity mismatch.
- `test/router.test.js` — deterministic thread keys, `ensure`/`deliver` arguments, ignore rules, error propagation,
  media guard (outbox allow, http link/image drop, outside file drop, symlink escape drop, data size limit, satori drop),
  `<at>`/`<emoji>` label smuggling and raw string Markdown pre-check (R1/R8), fail-closed behavior, plugin listener
  registration, default read-only tool allow list (includes `read_inbound_file`; no bash/write/edit/generic read).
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

Manual end-to-end steps: [`test/e2e/README.md`](test/e2e/README.md).

## Verification evidence (this implementation)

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
2. **Local runtime link (PoC legacy)**: this branch does **not** commit `node_modules` or a `/tmp` symlink. In the PoC
   workspace `dsh-mattermost/node_modules` pointed at `/tmp/dsh-runtime/node_modules` unpacked from the running desktop
   AppImage; for local reproduction create a temporary link or install the declared peer dependencies. The 50 JS tests
   were confirmed in this branch with a temporary link; t12 will provide the official DSH 0.3.0-rc.4 runtime/dependency
   setup. If reproducing the legacy path, `node scripts/link-runtime.mjs --appdir <mount> --out /tmp/dsh-runtime` can
   re-extract/relink (see the historical note above).
   Note: when re-extracting `app.asar` manually, also merge `app.asar.unpacked/node_modules` (e.g. `fflate`), which the
   real runtime resolves through the asar; the `upload.integration.test.js` test imports the real Http plugin and needs
   that complete package tree.
3. **Links are dropped**: the PoC guard rejects every `<a>`/Markdown link whose target is not a file inside `outbox/`.
   The persona prompt instructs the model to cite KB paths as plain text and never write Markdown links/images; if a
   model ignores this, the whole publication is dropped (the tool result reports `failed/dropped`).
   `<at>`/`<emoji>` labels are allow-listed (R1) and raw string content is pre-parsed as Markdown (R8).
4. **No progress/streaming/typing**: `output: none`; users see only the final `im_reply`/`im_send`/`im_send_file` post.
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
10. **Inbound text reading scope**: `read_inbound_file` returns UTF-8 text up to 64 KiB; binary attachments (PDF, images,
    Office files, archives) are refused by design (images are read with `im_read_image`, which returns an image block).
    It cannot read arbitrary workspace/host files — only staged paths under this session's chat directory
    `<session cwd>/.dsh/im/<chat-hash>/`. Cross-chat readability is closed for the PoC's single-chat setup (R4); the
    chat directory uses dsh-im's `sha256(chatKey)[:8]` naming and must be updated if upstream changes that staging
    layout (fails closed otherwise).
11. **KB index is not live**: `kb_search` loads documents once at plugin start; after the dept-kb daily job updates
    articles, restart DSH (or mount a new session/process) to see the new content.
12. **`media.source.internal=false` nuance** (R5): that flag only rejects private-address `http(s)` media; `satori:`
    sources are still served by the receiving bot's internal route. In this PoC the model sees media as `[图片 #seq.idx]`
    labels, not raw `satori:` URLs, and there is no tool that accepts a raw URL, so exploitation depends on post/file ids
    being unguessable; the internal route additionally re-checks that the file belongs to the post and channel.
