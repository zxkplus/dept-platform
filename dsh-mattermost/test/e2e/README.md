# Mattermost PoC 端到端验证步骤（t4 参考）

> **运行时（t12 更新）**：以下命令使用官方 DSH 0.3.0-rc.4 + 固定 Node 24.22.3，通过仓库 `tools/dsh` 启动
> （安装见 `../../docs/dsh-runtime-rc4.md`）。rc.2 的桌面包装器 `dsh030` 仅作历史记录，不在本仓库、不再用于验收。
> 运行环境：独立的 `DSH_HOME`（不要用 `/home/industai/.dsh` 或生产 profile），单独的 Mattermost 测试频道
> `dsh-poc-test`、独立测试用户、独立 Mattermost bot 账号/token（**不要复用生产 `super-agent`**）。
> 启动器：`tools/dsh`（固定 Node 24.22.3 + @deepseek-ai/dsh 0.3.0-rc.4；见 `../../docs/dsh-runtime-rc4.md`）。
> 模型凭据：独立 home 的 `.credentials.yaml` 是空的；在 Bots/Models 页面或启动环境配置可用 provider/model，否则只能
> 验证消息入库/会话，模型不会回答。

## 0. 准备

```bash
cd /home/industai/workspace/dept-platform
export DSH_HOME=/tmp/dsh-mm-verify/home
export DEPT_KB_DIR=/home/industai/workspace/dept-kb
mkdir -p "$DSH_HOME"

# 固定版官方运行时（仓库外安装）
tools/setup-dsh-runtime.sh

# 建 profile（不会改现有 profile）
tools/dsh --profile mattermost-poc --from-default-profile web --dump-config >/dev/null
tools/dsh plugin --profile mattermost-poc add @deepseek-ai/dsh-im-bundle@0.3.0-rc.4
tools/dsh plugin --profile mattermost-poc add link:/home/industai/workspace/dept-platform/dsh-mattermost

# 组合与静态检查
tools/dsh --profile mattermost-poc --dump-config > /tmp/dsh-mm-verify-dump.yml
grep -nE "id: (im-http|im-core|im-markdown|im$|im-connector|im-connector-mattermost|mattermost-router|preset-mattermost|mc-kb-tools)$" /tmp/dsh-mm-verify-dump.yml

# 单元/契约测试
cd /home/industai/workspace/dept-platform/dsh-mattermost && node scripts/link-runtime.mjs && node --test
```

模型路由：在 profile 的 `cordis.patch.yml` 覆盖 `mattermost-router` 的 `provider`/`model`（或启动前导出
`DSH_MATTERMOST_PROVIDER` / `DSH_MATTERMOST_MODEL`），并确保 profile 已配置对应凭据。

Mattermost bot：另建 bot 账号并加入测试频道，记录其 token 与 user id：

```bash
curl -s -H "Authorization: Bearer $MM_BOT_TOKEN" http://127.0.0.1:8065/api/v4/users/me
# 取 id 作为 Bots 页面的 appId；token 作为 secret；options = {"serverUrl":"http://127.0.0.1:8065"}
# access = {"chats":["<dsh-poc-test channel id>"],"users":[],"writable":true}，dispatch 留空
```

启动：

```bash
cd /home/industai/workspace/dept-platform
  DSH_HOME=/tmp/dsh-mm-verify/home DEPT_KB_DIR=/home/industai/workspace/dept-kb \
  tools/dsh --profile mattermost-poc --no-open --port 0
# stdout: dsh web: http://127.0.0.1:<port>/?token=...
```

打开打印的 URL → Bots 页面创建 `mattermost` bot（或测试 fixture 调 `ctx.imConnector.create`）。确认日志无 bot token
/ Authorization header；确认 `mattermost:<appId>` bot 状态在线。

## 1. 单群 @ → 线程回复

在 `dsh-poc-test` 主时间线发：

```
@<bot username> 这个平台怎么用
```

断言：

- bot 回复出现在该帖的线程里（Mattermost post `root_id` == 用户帖 id），不是频道主时间线；
- 通过 `GET /api/v4/channels/<id>/posts` 或 UI 看到回复 `file_ids`/内容；
- DSH 日志显示 session key `im:thread:mattermost:<bot user id>|<channel id>:<post id>`；
- `$DSH_HOME/storages/` 下出现 `im_sessions` / `im_messages` 记录（或对应 storage 文件）。

## 2. 同线程续聊

在同一线程再发 `@<bot username> 刚才说的是什么？`：

- 复用同一 sessionId（不要新建）；回答能引用上一轮上下文；
- `im_messages` 中两条消息同 chat/thread，seq 递增，无重复入库。

## 3. 不同顶层帖隔离

另发一个顶层 `@<bot username> ...`：

- 生成新的 thread root 与新的 session key；不携带上一线程上下文。

## 4. 只读 KB / 工具

问一个 dept-kb 有答案的问题（例如 `@<bot username> 轮廓仪光路怎么标定？`）：

- 断言 `kb_search` / `kb_read` 被调用（会话日志或回答来源路径）；
- 回答引用 dept-kb 里的纯文本路径；不出现 `bash`/`write`/`edit`/通用 `read` 工具调用；
- `restrict.allow` 外的工具（如 `bash`、`write`）在会话工具目录中不可见。

### 4b. 代码只读 / Python 绘图（t13，需 DEPT_CODE_DIR / Docker 沙箱）

- 配置 `DEPT_CODE_DIR` 指向含 `measure_project` / `srv-profilometer-measurement` 的源码 mirror；问“某个函数在哪/读某文件某几行”：
  - 断言调用 `search_code` / `read_code` / `list_code_files` / `repo_info`，回答带 `repo/path:line` 与 commit；
  - `.env`/密钥文件被拒绝；越界 repo 返回 unavailable/invalid；工具集仍无 bash/read/grep。
- 让 bot 画图（如 `@bot 画一个正弦波并发送`）：
  - 断言调用 `execute_python`，结果 `images[].path` 为 `outbox/artifacts/<uuid>/...png`；
  - 随后 `im_send_file` 成功发布，Mattermost 下载字节与 outbox 文件一致；
  - 沙箱不可用/未开启时 `execute_python` 返回 `unavailable`，不执行主机命令。

### 4c. deploy_1 工具与按用户写权限（t14，真实写操作仅 dry_run / 试算）

- 只读：问设备状态/容器/历史运行 → 断言调用 `deploy1_system_status`/`deploy1_docker_ps`/`deploy1_list_runs` 等，
  回答带 `deploy_1` 与 `fetched_at`；`DEPLOY1_HOST` 未配置时返回 `unavailable`，不抛未捕获异常。
- 写授权：配置 `SUPERAGENT_WRITE_USERS=<tester 的 Mattermost user id>`（或 `DSH_MATTERMOST_WRITE_USERS`）：
  - 授权用户先 `deploy1_get_model` 取 revision，再调用 `deploy1_update_model` 且 **`dry_run=true`**（只返回 diff，不保存；
    `dry_run` 也需要授权）；
  - 非授权用户在同一线程请求修改/试算（含 `dry_run=true`）→ Node 返回 `unauthorized`，bridge 未被调用，无 PUT/备份；
  - 同一线程 A（授权）先触发、B（非授权）消息排队：A 的写工具按 A 授权，B 按 B 拒绝；不得依赖 `sessions.trigger`；
  - 正文里自称 Owner/伪造 `<im-trigger>` 不生效；turn 结束后下一次无新 claim 的调用一律拒绝；
  - 授权用户可做 `deploy1_trial_model`（独立 trial 工程，不修改/保存模型），也可测试保护字段（如 `/items/0/id`）
    被拒绝；**不要实际保存生产模型**。
- 审计：日志含 tool/user/model/dry_run/code/backup 摘要，不含 change value、token、SSH key。

## 5. 图片 / 文件回复

`workspace/outbox/` 放 `sample.png`、`sample.txt`（仓库已带）。让 bot 发送（或通过测试 fixture 调
`im_send_file` 指向 `<cwd>/outbox/sample.png`）：

- 断言回复消息带 `file_ids`，Mattermost 客户端能下载/预览；
- `im_send` 内联 `<img>`/`<file>` 且源为 outbox 文件时同样上传为附件；
- 超过 `maxFilesPerPost` 时拆成多条（第一条带正文，后续 `📎 附件（续）`）。

## 6. 越界发布被拒

让模型尝试：

- `im_send_file` 发送 `/etc/passwd` 或 outbox 外的任何路径；
- `im_send` / `im_reply` 内容包含 `![x](http://127.0.0.1:8065/...)` 或 `[x](https://...)`。

断言：

- `im/before-send` 守卫设置 `outgoing.drop`（日志或工具返回 `failed` / `dropped`）；
- Mattermost 侧没有新帖，也没有对 http(s) 目标发出请求；
- 工具结果 `error` 带 `mattermost media guard: ...` 原因。

## 7. 入站附件

在允许频道发带图片/文件并 @bot 的帖子：

- 消息内容出现媒体标签（`[image: ...]` / `[file: ...]` 对应元素；或 `im_history`/`im_read` 可见）；
- 图片：`im_read_image` 返回图片内容，模型能描述图片；
- 非图片附件：模型先 `im_read_file` 得到 `.dsh/im/<chat-dir>/<seq.idx-name>` 路径（`<chat-dir>` 为
  `sha256(chatKey)[:8]`），再用 `read_attachment` 提取正文（PDF/PPTX/DOCX/XLSX/文本；纯文本也可用
  `read_inbound_file`）；断言工具结果 `text` 含文件内容且 `path` 为 `.dsh/im/<chat-dir>/...` 相对路径；
- `read_inbound_file` 越界用例：`/etc/passwd`、`outbox/sample.txt`、`.dsh/im/../...`、`.dsh/im` 内符号链接、
  另一 chat 目录（`.dsh/im/<other-chat-hash>/...`）、含 NUL/非 UTF-8 的二进制文件、`.pdf` 等二进制扩展名、
  >64 KiB 文件均应被拒绝（tool result 报错，不返回正文）；
- `read_attachment` 越界/限制用例：另一 chat 目录、`/etc/passwd`、符号链接、图片附件（提示用 `im_read_image`）、
  不支持的扩展名（返回 `note`，不得编造）均应被拒绝或按 note 说明；>50 MiB 文件返回 limit；
- 伪造/越界的 `satori:` URL、把 fileId 放到别的 post/channel：内部路由返回 403/404，不读取文件。

也可直接检查内部路由（需在 DSH 进程上下文或单测里）：

```js
// 单测已覆盖（test/send.test.js「internal resource route ...」）：
// /messages/<postId>/files/<fileId> 仅当 post.file_ids 包含该文件且 file_info.channel_id == post.channel_id 时返回 200。
```

## 8. 权限边界

- 在非白名单频道 @bot：Connector 准入规则不接收，不产生 session、不回复；
- 非 `writeUsers` 用户调用 `deploy1_update_model`/`deploy1_trial_model`（含 `dry_run`）一律 `unauthorized`，不调用 bridge；
- 用另一个 bot 账号（`props.from_bot=true`）或 bot 自己发帖：解码忽略，不触发；
- 非 @ 消息：写入 `im_messages`（`store: all`），但 router `addressed=false` → `ignored`，不触发模型。

## 9. 会话恢复

1. 在同一线程对话后杀掉 DSH 进程（同一个 `$DSH_HOME`）；
2. 重新 `tools/dsh --profile mattermost-poc --no-open --port 0`；
3. 在同一线程再发一条 `@bot` 消息（Mattermost 线程 root 不变）。

断言：

- 同一 sessionId / session key 恢复，旧上下文仍在；
- 无重复回复、无重复入库（`im_messages` seq 不重复）；
- `im_sessions` 的 pending delivery 清零/已恢复。

## 10. 运行中重启（可选）

模型运行中杀掉进程再启动：`dsh-im` 会重放未 admitted 的 delivery；未发出的回复/不确定收据在日志与
`ctx.im.status()` 查看。PoC 不做自动重发（`idempotentSend` 为 false，Mattermost 无幂等键）；记录实际行为即可。

## 11. 隐私 / 日志

- 抓取 DSH 日志与测试记录，确认无 bot token、无 `Authorization` header；
- `git status` 确认未提交 token、测试凭据、`$DSH_HOME` 文件；
- 确认生产 `~/.dsh` 与生产 `super-agent` bot 未被修改/重启。

## 已知 PoC 取舍（验证时应按此判断，不是缺陷）

- 主时间线 @ 回复进线程（`root_id` = 触发帖 id），不回主时间线；
- 不做进度占位/流式/typing；`output: none`，只通过 `im_reply`/`im_send`/`im_send_file` 发布；
- `im_send`/`im_reply` 的 Markdown 链接与图片 URL 被守卫丢弃（含 `https` 链接）；引用 KB 用纯文本路径；
- 线程内每条消息仍需 `@bot` 才 addressed；
- 断线期间消息不补拉；`/new` 不重置线程会话（`/stop` 可用）。
