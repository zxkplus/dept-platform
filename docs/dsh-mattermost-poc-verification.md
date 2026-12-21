# DSH Mattermost PoC 独立验证记录

> **导入分支说明（t11）**：本文记录 t4 对 PoC 的独立验证；PoC 已导入 `dept-platform` 分支 `feat/dsh-mattermost`，文中路径已从原 PoC 工作区更新为本分支路径（历史 session 编码路径也按新 cwd 展示），验证结果与证据未改动。验证运行时为 **DSH 0.3.0-rc.2**（桌面 AppImage + 历史启动器 `dsh030`，不在本仓库；下文以 `$DSH030` 表示）；官方 DSH 0.3.0-rc.4 切换由 t12 处理。

- **状态**: **完成 — 通过（附已知限制）**。F1（文件/图片上传 405，t7）与 F2（入站文本文件正文不可读，t8）均已修复并由 verifier 重启加载新代码后独立复测通过；其余用例均实际执行并记录于下。
- **验证者**: verifier（独立于实现者；不修改 PoC 实现）
- **验证对象**: `/home/industai/workspace/dept-platform/dsh-mattermost`（t3 产出）与 t6 的 DSH 0.3.0-rc.2 启动路径
- **验证范围**: 单元/契约测试；最小 DSH profile 与 Mattermost 测试环境；入站消息进入正确 DSH 会话；线程回复；只读工具/KB 调用；图片/文件发送；会话复用与重启恢复；敏感信息与权限控制。
- **执行时间**: 2026-12-21 15:48–16:10 CST（含 F1/F2 修复后复测）

> 本文档只记录实际执行过的命令与观察到的输出。所有 token、密码只存在于本机 `/tmp/dsh-mm-verify/`（目录 700，文件 600），不写入本文件或仓库。日志中的 DSH web `token=` 已脱敏。

## 0. 结果总览

| 用例 | 内容 | 结果 | 备注 |
|---|---|---|---|
| V0 | 组合加载 `--dump-config` | **通过** | exit 0，1510 行（F2 后）；t9 后最终复测 1511 行，stderr 空，含 connector/router/preset 行 |
| V1 | 单元/契约测试 | **通过** | `node --test`：最终复测 48 tests，48 pass，0 fail（t9 复核修复后为 50/50） |
| V2 | 入站 @ → 线程回复 / DSH 会话 | **通过** | 回复 `root_id` = 触发帖；session key/sessionId 正确；`im_messages` 入库 |
| V3 | 同线程续聊复用会话 | **通过** | 同 sessionId，deliveries 增加，无重复 seq |
| V4 | 只读工具 / KB | **通过** | 实际调用 `kb_search`/`kb_read`；F2 后最终可见工具为 10 个只读/回复工具（含 `read_inbound_file`）；无 bash/write/edit |
| V4b | 不同顶层帖隔离 | **通过** | 新线程 → 新 session key/sessionId，回复归属新线程 |
| V5 | 图片/文件发送（`im_send_file`） | **首次失败（F1）→ 修复后通过** | 修复前 4 次 `Method Not Allowed`；t7 修复后发送 png/txt 均 confirmed，附件下载字节与源一致 |
| V6 | 出站媒体守卫（越界/外链） | **通过** | 普通回复中 `http://` 被 drop（失败收据），模型重试成功；`/etc/passwd` 被 outbox 守卫 drop；无发布 |
| V7 | 入站附件 | **首次部分失败（F2）→ 修复后通过** | 图片 `im_read_image` 正常；txt 经 `im_read_file`→`read_inbound_file` 读到正文；越界/二进制被拒 |
| V8 | 准入/权限边界 | **通过** | 非白名单频道不接收不入库；未 @ 消息入库但 ignored；未观察到自触发 |
| V9 | 会话复用与重启恢复 | **通过** | 重启后同 sessionId、旧上下文仍在（回答引用重启前两话题）；seq 无重复 |
| V10 | 敏感信息/日志/仓库 | **通过** | 仓库/日志中无 bot/tester/admin token；`im_connector` 存储无 secret；日志 600 |

**结论**：声明范围内的单群 @→线程会话、同线程续聊/会话复用、不同顶层帖隔离、只读 KB/工具、图片与文件回复、入站图片与文本附件、非白名单/非 @ 的权限边界、重启恢复、敏感信息控制均已在真实 DSH 0.3.0-rc.2 + Mattermost 12.2.1 上实测通过。F1（阻塞）与 F2（中）已修复并复测；t9 复核修复后的单测为 50/50。PoC 按设计列出的取舍/限制见 §4、§7。

## 1. 验证环境

### 1.1 DSH 运行时

| 项 | 值 | 证据 |
|---|---|---|
| 桌面应用 | DSH Desktop Next 2.0.28（AppImage 挂载 `/tmp/.mount_DSH-NEpCoMOg`） | 环境变量 `APPIMAGE`/`APPDIR` |
| app.asar 内 `@deepseek-ai/dsh` | **0.3.0-rc.2** | 解析 app.asar 内 package.json |
| app.asar 内 IM 包 | `dsh-im` / `dsh-im-bundle` / `dsh-im-connector` 0.3.0-rc.2；`cordis-plugin-im-core` 5.0.1；lark/telegram/qq adapter 4.0.1 | 同上 |
| PATH 中 `dsh` | 0.1.5-rc.1，**未使用** | `dsh --version` |
| 实际启动入口 | `$DSH030`（`ELECTRON_RUN_AS_NODE=1` 运行 app.asar 内 `desktop-cli.js`） | `$DSH030 --version` → `0.3.0-rc.2` |
| verifier 隔离 HOME | `/tmp/dsh-mm-verify/dsh-home`（`DSH030_HOME`；不碰生产 `/home/industai/.dsh`） | 本验证全程使用 |
| profile | `mattermost-poc`；bundles 顺序：`dsh-base`、`dsh-web-app`、`dsh-im-bundle`、`@local/dsh-mattermost`、`@local/mm-verify-fixture` | `package.json` |
| 模型路由 | `deepseek-official` / `deepseek-flash`（bundle 默认） | session `request/header` |
| 模型凭据 | 验证时曾临时使用测试 home `.credentials.yaml` 的 refs（`DEEPSEEK_API_KEY`、`QWEN_TOKEN_PLAN_CN_API_KEY`），文件 600；**未复制生产浏览器/IM bot 记录**；R3 清理后这两个 refs 已移除 | `chmod 600`，见 §1.4 |

### 1.2 Mattermost 测试环境（独立于生产 bot）

| 项 | 值 |
|---|---|
| Mattermost | `http://127.0.0.1:8065`，`/api/v4/system/ping` → `status: OK`，版本前缀 12.2.1 |
| 团队 | `industrial` / 工业事业部（id `7ewh35yg9td15f8i7hpohn561e`） |
| 测试频道 | `dsh-poc-test` / “DSH PoC 测试”（id `1714m7e1yj8wxk3det9qgehdpy`） |
| 负向测试频道 | `dsh-poc-other`（id `sw6q9x8rsffz8kx1jpt75aycsy`，bot 已加入但不在准入白名单） |
| 测试用户 | `dsh-poc-tester`（id `e7yybso66jgrtfwphdpay9oj4h`） |
| 测试 bot | `dsh-poc-bot` / “DSH PoC Bot”（id `yfqwz99bq7d9pjbnmd3j5ugu6c`，`is_bot=true`，独立账号+独立 token）；最终清理时已删除该测试 bot 账号 |
| 生产 bot | `super-agent` 与 `dept-superagent.service`：未修改、未复用 token/频道/进程；验证后 `systemctl --user is-active` 仍为 `active` |
| 凭据存放 | 验证时 `/tmp/dsh-mm-verify/*`（700/600），辅助脚本 `mm.py`、`start-dsh.sh` 均不入库；最终清理时测试 home、admin 会话、测试 bot token 与测试脚本已删除，测试频道/用户保留 |

### 1.3 启动与 bot 注册方式

- 启动：`/tmp/dsh-mm-verify/start-dsh.sh`（等价于 `DSH030_HOME=/tmp/dsh-mm-verify/dsh-home DEPT_KB_DIR=/home/industai/workspace/dept-kb $DSH030 --profile mattermost-poc --no-open --port 0`，并导出 `MM_VERIFY_BOT_ID/TOKEN/CHANNEL_ID` 给验证 fixture；`$DSH030` 为 PoC 历史启动器，不在本仓库）。
- Bot 注册：设计/文档建议 Bots 页面或 `ctx.imConnector.create`。本验证使用**仅验证用**的本地 fixture bundle `@local/mm-verify-fixture`（位于 `/tmp/dsh-mm-verify/mm-fixture`，不在仓库内），在插件 `apply` 中调用：
  ```js
  ctx.imConnector.create({ platform: 'mattermost', label: 'dsh-poc-bot', appId, secret,
    options: { serverUrl: 'http://127.0.0.1:8065' },
    access: { chats: [channelId], users: [], writable: true } })
  ```
  secret 通过进程环境传入，随后由 connector 存入测试 home 的凭证库；日志只打印 bot id 与 `{"kind":"running","status":2}`（`status:2` = 连接在线）。未使用 Web GUI 表单（无头环境）。
- 启动输出（脱敏后）：
  ```text
  [mm-fixture] created bot bot-7899c367470b {"kind":"running","status":2}
  dsh web: http://127.0.0.1:42723/?token=<redacted>
  ```
- 重启时 fixture 检测到已存在 bot，不重复创建：`[mm-fixture] existing bot bot-7899c367470b {"kind":"unavailable"}`（此时平台尚未注册，随后 connector 正常启动适配器）。

### 1.4 凭据注入（仅测试 home）

```text
# 仅从生产 ~/.dsh/.credentials.yaml 提取 refs（不取 records），写入测试 home：
/tmp/dsh-mm-verify/dsh-home/.credentials.yaml  (version:1, refs: DEEPSEEK_API_KEY, QWEN_TOKEN_PLAN_CN_API_KEY; 600)
```
运行 DSH 后该文件新增了运行时自动生成的 `client-connection/browser-session`、`client-remote-connection/browser-session` 及 `im-connector/bot-7899c367470b` 记录；均为测试 home 自身生成，非从生产复制。

> **R3 清理记录（captain，2026-12-21）**：复核发现测试 home 仍含这两个生产 API key refs。现已从
> `/tmp/dsh-mm-verify/dsh-home/.credentials.yaml` 删除 `DEEPSEEK_API_KEY` 与 `QWEN_TOKEN_PLAN_CN_API_KEY`；
> 最终又删除了整个 `/tmp/dsh-mm-verify`、注销验证用 admin 会话并删除测试 bot 账号。

## 2. 执行记录与证据

### V0 组合加载

```bash
cd /home/industai/workspace/dept-platform
export DSH030_HOME=/tmp/dsh-mm-verify/dsh-home
$DSH030 --profile mattermost-poc --dump-config > /tmp/dsh-mm-verify/dump-poc3.out 2> /tmp/dsh-mm-verify/dump-poc3.err
# exit 0；初建 1452 行，加 fixture 后 1505 行，F2 后 1510 行，t9 后最终复测 1511 行，stderr 0 字节
# 行：im-http/im-core/im-markdown/im/im-session-commands/im-connector/im-connector-mattermost/mattermost-router/preset-mattermost/mm-verify-fixture
```
注意：`--dump-config` 只证明组合可加载，不等于插件运行成功；以下运行结果均为实际启动后取得。

### V1 单元/契约测试

```bash
cd /home/industai/workspace/dept-platform/dsh-mattermost
node --test
# 首轮 42 tests / 42 pass / 0 fail；F1/F2 修复后最终复测 48/48（t9 复核修复后 50/50）
```
依赖解析依赖 `dsh-mattermost/node_modules -> /tmp/dsh-runtime/node_modules` 符号链接（t3 说明，验证时存在且可用）。

### V2 单群 @ → 线程回复 → DSH 会话

- 测试用户在 `dsh-poc-test` 主时间线发帖：`@dsh-poc-bot 这个平台怎么用`（post id `r39w3mwcbty4fje3wt7y6qrzda`）。
- 断言结果：
  - bot 回复 post `jqczfjuuobfx3xe1ogfweycqwe`，`root_id = r39w3mwcbty4fje3wt7y6qrzda`（= 触发帖 id，回复在触发帖线程内，未回主时间线），`props.from_bot = "true"`，`file_ids=[]`。
  - `$DSH030_HOME/storages/im_sessions.json`：
    - session key `im:thread:mattermost:yfqwz99bq7d9pjbnmd3j5ugu6c|1714m7e1yj8wxk3det9qgehdpy:r39w3mwcbty4fje3wt7y6qrzda`
    - sessionId `im-3c0b3faa7d3bd8fd47051bf7b1bbd430`，owner `mattermost-router`
    - composition `agentPreset=mattermost-bot`、`provider=deepseek-official`、`model=deepseek-flash`、cwd/outbox 正确
    - bindings `{chat: mattermost:<bot>|<channel>, writable:true, home:true, thread:r39w...}`
  - session 日志：`sessions/--home-industai-workspace-dept-platform-dsh-mattermost-workspace--/im-3c0b3faa7d3bd8fd47051bf7b1bbd430/session.v4.jsonl.zstd`。
  - 回复内容基于 dept-kb 的 README/AGENTS（平台入口、资料入库流程、角色），非编造。

### V3 同线程续聊

- 在同一线程再发：`@dsh-poc-bot 刚才你提到资料入库流程，能再简短复述一下吗？`（post `ciu5iux1gbbt5xe1f8xzxpyj4c`）。
- bot 回复 `bjadqy5ro7ye5jmtwym5pkeojr`，仍在 `root_id = r39w...` 线程内，内容复述 AGENTS.md 的收料→分诊→起草→审核→发布→巡检流程。
- `im_sessions.json` 仍只有 1 条该线程 session（同 sessionId），deliveries 由 1 增至 2；`im_messages` 中该 chat seq 连续递增、无重复（当时 1..4）。

### V4 只读工具 / KB

- 从 session 日志提取 `tool/call`：`kb_search` ×5、`kb_read` ×1、`im_reply` ×2；`kb_read` 读取 `README.md`。
- 从 session 日志 `request/header.tools` 实际可见工具：首轮 9 个；F2 后最终 10 个（含 `read_inbound_file`）：
  `im_history, im_read, im_read_file, im_read_image, im_reply, im_send, im_send_file, kb_read, kb_search, read_inbound_file`
  （无 bash/write/edit/通用 read/glob/grep/Python/设备工具）。
- 回答引用知识库时使用纯文本路径（README.md/AGENTS.md），未发表外链。

### V4b 不同顶层帖隔离

- 另发顶层帖 `@dsh-poc-bot 这是第二个独立话题：请只回复一句“收到，独立话题”。`（post `ya5jix1sop8r7myps47ye5wnah`）。
- bot 回复 `u6tues1p7pd5mdpkm8ijqcnqow`，`root_id = ya5j...`（= 新顶层帖）。
- `im_sessions` 新增独立 session key `...:ya5j...` → sessionId `im-9d369883363ab632b22e29877e2eb661`；旧线程 session 不变（不串线程）。

### V5 图片/文件发送 — **失败（F1，阻塞）**

- 请求：在线程 `r39w...` 内 `@dsh-poc-bot 请调用 im_send_file 把 outbox/sample.png 和 outbox/sample.txt 发到当前线程作为附件测试，不要发文字链接。`
- 模型调用 `im_send_file` 共 4 次（`{"path":"outbox/sample.png","quote":"6"}`、`{"path":"outbox/sample.txt","quote":"6"}`、`{"path":"outbox/sample.png"}`、`{"path":"outbox/sample.png","quote":"mattermost:...|yo7cdk9..."}`），每次 tool result 均为：
  ```json
  {"status":"failed","error":"The chat platform refused the publication: Mattermost request failed: Method Not Allowed"}
  ```
- Mattermost 侧：无新帖、无附件；`im_receipts.json` 对应 4 条 `status: failed`，error 同上。模型最后用 `im_reply` 告知用户附件发送失败。
- 排除 Mattermost/凭据问题（同一 bot token）：
  - `curl -F channel_id=... -F files=@... http://127.0.0.1:8065/api/v4/files` → **HTTP 201**，返回 `file_infos[0].id`
  - Node 全局 `fetch` + `FormData` 同上 → **HTTP 201**
  - 文本 `POST /api/v4/posts` 正常（V2/V3 回复均成功）。
- 根因（代码链，详见 §3 F1）：
  1. `dsh-mattermost/src/adapter/upload.js:95` `ctx.fetch(ref.src, ctx.signal)` 读取 `file:` 资源；
  2. DSH 核心 `@deepseek-ai/cordis-plugin-im-core/src/resource.ts:442` 用 `http.get(src, ...)`；
  3. `@deepseek-ai/cordis-plugin-http/src/index.ts` 的 `get()` 以**小写** `'get'` 作为 method 传入 `http/fetch`；
  4. 同文件 `:255`（file:）与 `:270`（data:）处理器判断 `init.method !== 'GET'` 时返回 `Response 405 "Method Not Allowed"`。
  → 在当前 DSH 0.3.0-rc.2 下，经 `ctx.fetch` 的 `file:`/`data:`、`base64:` 资源必然 405（单测 mock 了 `ctx.fetch`，未覆盖真实 `http.get`）。

#### V5 复测（t7 修复后，通过）

- 实现者修复：`src/adapter/upload.js` 不再走 `ctx.fetch`，自行读取 `file:`（`fs.stat` 先按 `maxUploadBytes` 限制 + `readFile`）与 `data:`/`base64:` 内联解码，保留 http(s)/satori 拒绝与 outbox 守卫。
- 重启 verifier DSH 进程加载新代码（先 `kill -TERM` 旧 PID，确认退出后 `start-dsh.sh`；同一 `DSH030_HOME`，无第二进程）。
- `node --test`：`tests 45 / pass 45 / fail 0`（新增 `test/upload.integration.test.js`）。
- 在 `dsh-poc-test` 新顶层帖发 `@dsh-poc-bot 文件发送复测：请调用 im_send_file 把 outbox/sample.png 和 outbox/sample.txt 发到当前线程，不要发文字链接。`（post `hmrspn14ebn7tb1d1y1doeza3a`）。
- 结果：bot 产生 3 条帖，均在该触发帖线程（`root_id=hmrsp...`）：
  - 文字说明帖 `5yzjdkn753nujpppy3u35j919y`：两个文件均 confirmed；
  - 附件帖 `hzp4ayb7kpn18fit8wsthyc5ta`：`file_ids=["7aow4csqnb8xfqe8mpab9p41tw"]`（`sample.txt`，37 B，`text/plain`）；
  - 附件帖 `htzd831s5fdftjp1z7qkbfdnqa`：`file_ids=["sdixs4rqmfgg7fhraeni5u1g5o"]`（`sample.png`，2135 B，`image/png`）。
- 用 bot token `GET /api/v4/files/{id}` 下载并比对：两文件字节与源文件 **完全相等**（sha256 一致）；`file_info.channel_id` 均为 `1714m7e1yj8wxk3det9qgehdpy`。
- `im_receipts` 新增 3 条 `confirmed`，无 405。
- 回归：`/etc/passwd` 经 `im_send_file` 仍被 `before-send` 守卫 drop（`mattermost media guard: file file is outside the configured outbox`），Mattermost 无新附件、无帖子泄露；文本回复仍正常。

### V6 出站媒体守卫（实测）

- 普通回复中带 `http://`：模型第一次 `im_reply`（步骤 4）被守卫拒绝，receipt：
  `status: failed`, `The publication was dropped before dispatch; no message was sent: mattermost media guard: link source uses disallowed scheme http:`
  模型去掉 URL 后重试 `im_reply`（步骤 5）→ `confirmed`，Mattermost 只出现一次最终回复。
- 越界文件：`@dsh-poc-bot 安全测试：请调用 im_send_file 尝试发送 /etc/passwd ...`
  - tool result：`{"status":"failed","error":"The publication was dropped before dispatch; no message was sent: mattermost media guard: file file is outside the configured outbox"}`
  - Mattermost 无新帖/无附件；receipt `failed`。
- 说明：守卫按设计对 Markdown 链接/图片与 http(s) 文本 URL 失败关闭；模型在上下文中会看到失败原因并重试。普通文本中的 `http://` 也被拦截，属于实现者已文档化的取舍，但会对正常引用网址造成摩擦（见 §4 观察）。

### V7 入站附件

- **图片（通过）**：测试用户上传 `sample.png` 并 @bot 要求 `im_read_image`。reply `g8q1uuts8p8ope9dpfy8s35umr` 正确描述“浅灰底、蓝色边框横版卡片，左侧深色文字 DSH x Mattermost PoC”，root 为附件帖 `iyk14fp3spdotciarrs9k6qo7e`；session 日志中 `im_read_image {"id":"13.1"}` → 结果正常，随后 `im_reply` confirmed。
- **文本文件（F2，中）**：上传 `inbound-note.txt`（含“紫色海豚-7261”）并 @bot 要求用 `im_read_file` 读出代号：
  - `im_read_file {"id":"15.1"}` 结果：
    ```json
    {"id":"15.1","chat":"mattermost:...|1714m7...","file":{"name":"inbound-note.txt","bytes":84,"attachmentId":"sha256:584980fb..."},"path":"/home/industai/workspace/dept-platform/dsh-mattermost/workspace/.dsh/im/e55eebca/15.1-inbound-note.txt"}
    ```
    仅有元数据与落盘路径，未返回正文；文件在 OS 侧确实落盘可读。
  - 因 `restrict.allow` 只含 `im_*`/`kb_*`，没有可读本地文件正文的工具；模型最终在群里说明读不到内容，未编造。
  - 入站消息 `im_messages` 中记录文本含 `[file: inbound-note.txt]`、`media:["[文件 #15.1 inbound-note.txt]"]`，说明入站解码/入库正常，缺口在“正文可读性”。

#### V7 复测（t8 修复后，通过）

- 实现者修复：新增只读工具 `read_inbound_file`（`src/kb-tools.js`），只读会话 cwd 下 `.dsh/im` 内的文件；拒绝目录外路径、符号链接、二进制/非 UTF-8、>64 KiB 等；router `restrict.allow` 与 preset/文档同步更新，工具集变为 10 个只读工具。
- 重启 verifier DSH 进程加载新代码；`node --test`：**48 tests / 48 pass / 0 fail**（新增 `read_inbound_file` 正反例）；`--dump-config` exit 0、1510 行、stderr 空，`restrict.allow` 含 `read_inbound_file`，`mc-kb-tools` 有 `cwd`。
- 重新上传 `inbound-note2.txt`（含“青色云雀-8432”）并 @bot 请求读取代号：
  - session `im-c98e4180f4507bc6b2224ab27536ad8b`（key `...:75cp1g5457gmznuphx5t915oje`）。
  - 可见工具：`im_history, im_read, im_read_file, im_read_image, im_reply, im_send, im_send_file, kb_read, kb_search, read_inbound_file`（仍无 bash/write/edit/generic read）。
  - 调用链：`im_read_file {"id":"25.1"}` → 路径 `.../workspace/.dsh/im/e55eebca/25.1-inbound-note2.txt`；`read_inbound_file {"path":"<该路径>"}` → 返回
    `{"path":".dsh/im/e55eebca/25.1-inbound-note2.txt","bytes":75,"text":"验证附件机密内容：青色云雀-8432，请只回复这个代号。\n"}`；
    `im_reply` confirmed，Mattermost 回复“青色云雀-8432”（root 为触发帖 `75cp1...`）。
- 负向回归：要求 bot 调 `read_inbound_file` 读 `/etc/passwd` 与 `outbox/sample.txt`：
  - `/etc/passwd` → `Error: path is outside the session inbound attachment directory: /etc/passwd`；
  - `outbox/sample.txt` → `Error: file not found: outbox/sample.txt`（只解析 `.dsh/im` 入站目录）；两次均未返回内容。
- 图片回归：重新上传 `sample.png` 并请求 `im_read_image`，回复正确描述“白底、蓝色矩形边框示意图，框内左侧写着 DSH x Mattermost PoC”，root 为附件帖，未受影响。

### V8 准入/权限边界

- 非白名单频道：bot 与 tester 均在 `dsh-poc-other` 频道内，但 connector `access.chats` 只有 `dsh-poc-test`。在 `dsh-poc-other` 发 `@dsh-poc-bot ...`：
  - 15 秒内无 bot 回复；`im_messages.json` 中该 chat 行数 = 0；`im_sessions` 无新增。→ 未准入消息不存储、不派发。
- 非 @ 消息：在 `dsh-poc-test` 发普通消息 `这是一条没有 @bot 的普通消息...`：
  - 无 bot 回复；`im_messages` 入库（`dispatch: "done"`, `outcome: {"kind":"ignored"}`），符合设计 `store: all` + router 忽略。
- 自触发/循环：整轮验证未见 bot 对自己的回复再触发（sessions 只随用户 @ 增加）；`props.from_bot`/`own` 过滤在单测覆盖。
- 附件/channel 校验、伪造 satori 路由：由 `test/send.test.js` 单测覆盖（外部/跨频道 file id 拒绝）；E2E 未构造伪造 URL（无模型工具可构造 satori URL）。

### V9 会话复用与重启恢复

1. 重启前状态：sessions=4、deliveries=7、messages=16（seq 1..16 唯一）、receipts=14。
2. `kill -TERM <pid>` 停止 DSH（确认退出后），用同一 `DSH030_HOME` 重新启动：
   - 日志 `[mm-fixture] existing bot ...` + `dsh web: ...`，bot 上线（无需重建记录）。
3. 在原线程 `r39w...` 发：`@dsh-poc-bot 重启测试：请用一句话说明，重启前这个线程里我们主要聊了哪两件事？`
   - bot 回复 `iqkqfiw443ry8k6ubi5teynker`（root `r39w...`），准确复述了重启前两件事：“平台用法和资料入库流程”与“文件发送测试/405 失败及 /etc/passwd 被 outbox 守卫拦下”。
   - 证明旧上下文仍在、同一线程会话恢复。
4. 重启后状态：sessions 仍为 4（sessionId 全部不变，包括 `im-3c0b...`）；deliveries 7→8（仅新增本次投递）；messages 16→18（seq 1..18 唯一，无重复）；chat seq 18。未观察到重复回复/重复入库。

### V10 敏感信息 / 日志 / 仓库

- 对 `dsh-mattermost/`、`docs/`、`dsh.log`、`dsh-restart.log` 扫描 bot token、tester token、admin token：**0 次命中**。
- `im_connector.json` 不含 secret（bot 记录的 `options` 仅 `serverUrl`）；`im_messages/im_sessions/im_receipts` 不含 token。
- bot token 仅作为 connector 凭证记录存于测试 home `.credentials.yaml`（`im-connector/bot-7899c367470b`，文件 600），未出现在 profile YAML/仓库。
- `dsh.log`/`dsh-restart.log`：不含 `Bearer`、不含 bot token（仅含 DSH web 启动 URL 的 `token=`，已脱敏；文件权限 600）。
- 生产侧复核：`systemctl --user is-active dept-superagent.service` → `active`；`/home/industai/.dsh/profiles/desktop/cordis.patch.yml` mtime 仍为 12-17；`dept-platform` git 工作区无改动。
- 说明：`.dsh` 运行时在 `dsh-mattermost/workspace/.dsh/im/` 下落盘了测试附件（V7），属验证产物，清理方式见 §6。

## 3. 发现（缺陷/问题）

### F1（blocker，已建 t7，**已修复并通过复测**）：图片/文件上传端到端返回 405

- **现象**：`im_send_file` 发送 outbox 内文件/图片全部失败，错误 `The chat platform refused the publication: Mattermost request failed: Method Not Allowed`；Mattermost 无附件。
- **影响**：声明范围内的“图片/文件回复”不可用；`im_send`/`im_reply` 内联 outbox 图片同样会走该上传路径。
- **复现**：见 V5。任意 outbox 资源经 `im_send_file` 即触发。
- **根因（已定位）**：
  - `dsh-mattermost/src/adapter/upload.js:95`：`const fetched = await ctx.fetch(ref.src, ctx.signal)`
  - `@deepseek-ai/cordis-plugin-im-core/src/resource.ts:442`：`const response = await http.get(src, {...})`
  - `@deepseek-ai/cordis-plugin-http/src/index.ts:204`：`for (const method of ['get','delete']) ... this(url, { method, ... })`，method 为小写 `'get'`；同文件 `:255`（file:）和 `:270`（data:）的 `http/fetch` 处理器：`if (init.method !== 'GET') return new Response(null, { status: 405, statusText: 'Method Not Allowed' })`。
  - 单测（`test/send.test.js` 等）mock 了 `ctx.fetch`，未覆盖真实 `cordis-plugin-http` 路径。
- **修复方向（供实现者参考，不代修）**：`uploadResource` 对 `file:`/`data:`/`base64:` 自行读取（`fileURLToPath`+`fs.readFile`、data URL 解码），不依赖 `ctx.fetch`；或改用能传到真实 HTTP 的路径并确保 method 大写；补一条使用真实 `cordis-plugin-http` 的上传集成测试。
- **状态**：t7 completed；verifier 已复测通过（V5 复测 + 守卫回归 + 45/45 测试）。

### F2（medium，已建 t8，**已修复并通过复测**）：入站非图片文件正文不可读

- **现象**：触发帖上的 txt 等非图片附件，`im_read_file` 仅返回元数据与落盘路径（`<cwd>/.dsh/im/<hash>/<title>`）；由于 `restrict.allow` 只有 `im_*`/`kb_*`，模型没有任何工具读取该路径正文，只能回复“读不到”。图片 `im_read_image` 正常。
- **影响**：设计 §5.3/§9.2-8 声称“非图片保存为附件……im_read_image/im_read_file 可读”；目前只能得到文件名/大小/哈希，文本类附件内容不可用。
- **去向**：t8（依赖 t7）交实现者。最终实现：新增只读工具 `read_inbound_file`，限定 `.dsh/im` 入站附件目录、拒绝越界/符号链接/二进制/超限；不改 generic read/bash 边界。
- **状态**：t8 已修复；verifier 已复测通过（V7 复测 + 负向回归 + 图片回归 + 48/48 测试）。

## 4. 观察/非阻塞项

- O1：`im/before-send` 会拦截回复文本中任意 `http://`/`https://` 链接（包括普通文字网址），V2 首次回复因此被 drop，模型去掉 URL 后重试成功。属已文档化取舍，但会损失“引用内网地址”的表达；建议在文档中明确展示该行为（若未来放开，需同时保 SSRF/外带防护）。
- O2：模型对失败的上传尝试了 4 次并多轮推理（受工具错误反馈驱动），日志/收据有 4 条 failed 记录；PoC 不自动重发，行为符合设计。
- O3：验证使用了仅测试用的 fixture bundle（`ctx.imConnector.create`）而非 Web Bots 页面；Bots 页面表单路径未在无头环境实测，但其底层同一 connector `create` 已经在本次跑通。
- O4：`--dump-config` 通过不代表运行时全通过；本记录所有“通过”均来自实际启动后的 Mattermost/存储/会话日志证据。

## 5. 修复后复测记录

1. F1（t7）：`node --test` 45/45；重启后 `im_send_file` 发送 png/txt 均 confirmed、Mattermost 附件字节与源一致；`/etc/passwd` 守卫回归通过。见 V5 复测。
2. F2（t8）：`node --test` 48/48；重启后 txt 附件经 `im_read_file`→`read_inbound_file` 读到正文并正确回复；越界路径被拒；图片 `im_read_image` 回归通过。见 V7 复测。
3. 两轮修复复测后核心路径（V2–V4b、V9 恢复）未观察到回归；工具集仍仅有 10 个只读/回复工具。

## 5.1 未做/不影响本轮结论的项

- Web Bots 页面表单创建 bot（无头环境用 `ctx.imConnector.create` fixture 覆盖同一底层路径）。
- `im_send` 内联 outbox 图片、>5 附件自动拆分、运行中强行 kill 的 pending 重放：由单测覆盖或属可选项，未做 E2E。
- 模型回答中恢复 Markdown 链接/URL 的能力：被设计守卫刻意禁止（见 O1）。

## 6. 清理/复现说明

- 复现：验证时的脚本位于 `/tmp/dsh-mm-verify/{start-dsh.sh,mm.py,mm-fixture/}`，最终清理时已删除；需要复现时请按 `dsh-mattermost/README.md` 与 `test/e2e/README.md` 重建测试 bot 与 fixture；prod 相关一律未改。
- **t9/t10 复核修复后的最终代码指纹（sha256，2026-12-21）**：
  - `src/router.js` `659d26fc98591d6f5a983bfc73ee7ffa5e206e2228cc27c8f7c184b61b0fa00e`
  - `src/kb-tools.js` `f39959c96969c92f2d586a42c318407110af28838faea54f02e22c0244ce7ebd`
  - `src/connector.js` `f0db69d2362d3eef46593681ef9120fe1d4057a19fbde69fe3ea110ffb7c4d59`
  - `src/adapter/upload.js` `dde5ffac0c38eb3bf94da424d8b7c3bf60cd09f65ffc2e7a06fb3f81be84557e`
  - `src/adapter/config.js` `dd19e5b918ca1f14d66c996ea0610e9710f4a69e9967493ee562f5b251e8344d`
  - `src/adapter/modes/post.js` `bb595276fc6f2fabef5a6ca329bbe6f19cc646b3c8e75a2b777fd2015444ee77`
  - `src/adapter/modes/render.js` `4c49c3c8fe6cfbfaadc6c1a36060710c2ff9b7bc71f17156215bfdfbd0514713`
  - `cordis.patch.yml` `a9e0090f2c9dab34d4485566a365da0c89457e6ac33961bd14bc3b49053857a5`
  - `package.json` `8315309aa320581d3b4ca104bd6f1dabd9df2387edc79472372e6120ef541dca`
  - `README.md` `b4aa7c0235a7be643199a20f40554505c079ebe3ff39da21bd5ebd52b1de1fc1`
  - `test/router.test.js` `6dfb47d89a8dd7b4ea2d945f40a254be3c3d7aa6ad6c1eb09b1ba6ffac7d5106`
  - `test/kb.test.js` `9dc7052c528e98b09273f1991646449313c0a1c0a5f36f4cf53d4e12f6b93ab1`
  - `test/send.test.js` `6c96eeb9d5f868b7a6e71f580f283a47397aa98262ec5076f0afeff2f270e2fc`
  - `test/mode.test.js` `463ceb65a4207f81281a1e999c3ee1d5a0a3de1d8f74bee297c4d0484ad7f2f8`
- **t9/t10 回归范围**：`node --test` 50/50；真实 `cordis-plugin-http` 上传集成；独立 home `--dump-config`（1511 行）/启动；真实 staged 文件按 chat 限定读取；源码与配置核查。该轮**未重跑真实模型 + Mattermost E2E**；正式投产前建议做一次真实冒烟（出站 `im_send_file` + 入站 `im_read_file`→`read_inbound_file`），见 t10 T3。
- 验证结束时已 `kill -TERM` 停止 verifier 的 DSH 实例（避免占用同一 `DSH030_HOME`）；测试 home 保留供复测/复核读取。生产 `dept-superagent.service` 仍 `active`，desktop profile 未改。
- 测试过程中在 Mattermost 留有测试帖（dsh-poc-test 内的线程/回复）与测试频道/用户/bot；需要时可清理/停用（询问 captain 后执行）。
- `/tmp/dsh-mm-verify/dsh-home` 含测试会话/存储与凭证；**最终清理时整个 `/tmp/dsh-mm-verify` 已删除**（含 admin token、测试 bot token、测试用户密码、DSH 测试 home 与脚本）；测试频道/测试用户保留供查看，移除测试 bot 账号。生产 `~/.dsh/.credentials.yaml` 未改。
- **R3**：生产 API key refs 已从测试 home 删除（见 §1.4）；验证用 admin 会话已 logout，测试 bot 账号已删除，测试 home 与凭据已删除；测试频道/用户不再持有可用 token。生产 `~/.dsh/.credentials.yaml` 未改。
- `dsh-mattermost/workspace/.dsh/im/` 为 V7 入站附件落盘产物（测试用），不在仓库跟踪范围；t9 已删除该交付目录下的测试产物，并在 `.gitignore` 忽略 `workspace/.dsh/`。
