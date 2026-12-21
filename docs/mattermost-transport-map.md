# Mattermost 传输层盘点（t2）

> 目的：盘点 `dept-platform` 当前 Mattermost 传输实现，为 DSH IM runtime 的 Mattermost platform adapter 判定**可直接复用 / 需改写复用 / 必须重写**的原语。
>
> 盘点对象：`/home/industai/workspace/dept-platform`（HEAD `7e62b25`），只读检查，未修改任何 bot 代码或运行行为。
> 生产 bot 进程：`python3 bot/superagent_bot.py`，bot 账号 `super-agent`，Mattermost 团队版验证实例（README 记录版本 12.2.1），API v4。
> 设计文档：`docs/dsh-mattermost-poc-design.md`（design 任务，本文件只给传输层事实与复用判断）。

## 0. 结论速览

| 能力 | 现有实现位置 | 判断 |
| --- | --- | --- |
| WebSocket 事件接收 | `superagent_bot.py:1955-2003` `MattermostBot.run()` | **必须重写事件循环**（同步阻塞、无并发派发、无断线补偿）；URL/鉴权/事件 JSON 解析/ping 方式可照搬 |
| mention 识别与过滤 | `superagent_bot.py:1536-1567` `is_allowed()` / `handle_post()` | 正则与过滤规则可**复用为参考**，搬进 adapter 的入站归一化；频道白名单需在 adapter 侧重做配置 |
| 去重 | `superagent_bot.py:1484,1549-1555` `seen_posts` | **必须重写**：进程内 set，超过 2000 直接 `clear()`，无持久化、无并发保护 |
| 线程回复 | `superagent_bot.py:1399-1408` `build_reply_payload()` | 出站 payload 形状可直接复用；**线程/会话 key 语义必须重写**（见 §3） |
| 消息编辑 / 进度流 | `superagent_bot.py:1798-1953` `_answer_with_progress()` | `PUT /posts/{id}/patch` 形状、0.6s 节流、失败回退可复用；编排逻辑（占位帖生命周期）需按 DSH 事件重写 |
| 文件上传 / 图片回复 | `superagent_bot.py:1503-1528` `_upload_images()`，`1907-1953` | multipart 上传 + `file_ids` 挂载形状可直接复用；错误吞掉策略建议改严 |
| 附件读取与解析 | `superagent_bot.py:1627-1796`、`bot/chat_files.py` | 下载/抽取函数（`chat_files.py` 纯函数）**可直接复用**；附件挑选与权限校验**必须重写**（现有只校验 `channel_id` 相等） |
| 用户查询 | `superagent_bot.py:1530-1534,1588-1593,1616-1625`、`roster_admin.py:98-140` | `GET /users/{id}` + username 缓存可复用；以 Mattermost `user_id` 为身份锚点可沿用；`roster_admin` 的管理员登录写 profile 与 adapter 无关 |
| typing 指示 | `superagent_bot.py:1430-1466` `TypingIndicator` | 可选，形状可直接复用；PoC 可不做 |
| 新成员欢迎 | `superagent_bot.py:1575-1614` `handle_user_added()` | PoC 范围外，不迁移 |
| 运行配置 | 环境变量（`.env.example`、`bot/README.md:157-170`） | 变量名可沿用，adapter 需独立的 bot token / 频道白名单 |

一句话：**现有实现是“单进程同步 Python 脚本 + Mattermost v4 REST/WS 直接调用”，没有可抽出的 adapter 抽象层。** DSH 侧需要的是一个薄适配器：入站事件归一化 + 粗粒度出站方法（回复/编辑/上传/typing）+ 会话 key 与权限边界。Mattermost API 调用本身很薄（`requests` + Bearer token），主要工作是重写事件循环、去重、会话映射和权限校验，而不是重写 HTTP 细节。

## 1. 运行拓扑与配置

- 入口：`bot/superagent_bot.py:2006-2041` `main()`；env 从 `.env`、`.bot.env`、`.llm.env`（根目录与 `bot/` 下）加载（`73-97`）。
- 核心对象：`MattermostBot`（`1469` 起），一个实例一个 bot 账号，持有 `url`、`token`、`username`、`kb_root`、`allowed_channels`、`headers`、`user_id`、`seen_posts`、`greeted_users`、`user_cache`、`attachment_cache`。
- 传输依赖：`requests`（REST）、`websocket-client`（WS，`import websocket`）、`Pillow` + 可选 `python-docx`/`python-pptx`/`pypdf`/`openpyxl`（`chat_files.py`）。
- Mattermost 相关环境变量（见 `.env.example`、`bot/README.md:157-170`）：

| 变量 | 用途 | adapter 建议 |
| --- | --- | --- |
| `MATTERMOST_URL` | 实例根 URL，默认 `http://127.0.0.1:8065`，末尾 `/` 会去掉 | 沿用 |
| `MATTERMOST_BOT_TOKEN` | Bearer token（bot 账号或个人访问令牌） | **PoC 必须用独立 token**，不复用生产 `super-agent` |
| `MATTERMOST_BOT_USERNAME` | 默认 `super-agent`；`connect_identity()` 后以 `/users/me` 返回的 `username` 覆盖 | 沿用，身份以 `/users/me` 为准 |
| `MATTERMOST_CHANNEL_ID` | 逗号分隔频道白名单；空 = 不限制 | 沿用，PoC 填测试频道 ID |
| `DEPT_KB_DIR` 等 | 知识库/LLM/工具配置 | 属于 DSH 侧，不在 Mattermost adapter |

- 运行形态：WS 读取循环所在线程同步执行 `handle_post()`（长回答期间不再读 WS），仅 `TypingIndicator` 另起一个 daemon 线程（`1430-1466`）。没有消息队列、线程池、无事件 ack。

## 2. WebSocket 事件接收

**代码**：`superagent_bot.py:1955-2003` `run()`；连接前先 `connect_identity()`（`1530-1534`，`GET /api/v4/users/me`）。

**连接形状**：

```text
ws_url = re.sub(r"^http", "ws", MATTERMOST_URL, count=1) + "/api/v4/websocket"
websocket.create_connection(
    ws_url,
    header={"Authorization": "Bearer " + token},
    timeout=90,
    suppress_origin=True,
)
```

**事件循环行为**：

- `ws.recv()` 返回文本帧，`json.loads(raw)`；解析失败静默跳过（`1979-1982`）。
- 只处理两种 `event`（`1983-1994`）：
  - `posted`：`event["data"]["post"]` 是**JSON 字符串**，需二次 `json.loads` 得到 post 对象，再 `handle_post(post)`。
  - `user_added`：交给 `handle_user_added(event)`（`1575-1614`）。
- 其余事件类型直接忽略。
- `ws.recv()` 超时（90s）时调用 `ws.ping()`，ping 失败则 `break` 重连；收到空帧也 `break`（`1970-1978`）。
- 外层 `while True` 捕获任意异常，`LOG.exception` 后 `time.sleep(5)` 重连（`1995-1997`），`finally` 里 `ws.close()`（`1998-2003`）。

**Mattermost 事件形状（posted）**：

```json
{
  "event": "posted",
  "data": {
    "post": "{\"id\":\"...\",\"channel_id\":\"...\",\"user_id\":\"...\",\"root_id\":\"\",\"message\":\"@super-agent ...\",\"file_ids\":[\"f1\"],\"props\":{\"from_bot\":\"false\"}}"
  },
  "broadcast": {"channel_id": "...", "team_id": "..."},
  "seq": 12
}
```

(post 字符串里的字段为 Mattermost post 对象；`root_id` 为空串表示主时间线帖子。)

**缺口（DSH adapter 必须处理）**：

1. **同步阻塞**：`handle_post()` 在 WS 循环内同步跑完整问答，期间不收任何事件，其他用户消息、typing 刷新、`user_added` 全部排队/超时。DSH adapter 必须把事件交给异步/并发处理（按会话串行、跨会话并行即可）。
2. **无断线补偿**：WS 重连后不补拉离线期间的消息；`seen_posts` 重启即失。PoC 可接受“离线丢消息”，但应在文档中声明；若要求会话恢复，应恢复的是 DSH session 映射而不是消息流。
3. **无 `seq`/ACK 使用**：Mattermost WS 支持经 `seq` 的 `seq_reply` ack，现有实现未用。不影响 PoC。
4. **无限重连无退避**：固定 5s sleep，异常时日志刷屏；adapter 建议加指数退避（PoC 可保持简单）。
5. **事件归一化**：adapter 需要把 `posted` 归一化为内部入站事件（post id、channel id、thread key、user id、message、file_ids、props），后续的 mention 规则、会话路由、附件读取都基于此事件对象。

## 3. mention 识别、过滤与去重

**代码**：`MattermostBot.is_allowed()`（`1536-1547`）、`handle_post()`（`1549-1573`）、`seen_posts`（`1484, 1553-1555`）。

**识别规则**：

```python
re.search(r"(?<![A-Za-z0-9_-])@" + re.escape(self.username) + r"\b", message, re.I)
```

- 前缀负向断言避免匹配 `foo@super-agent` 这类邮箱/账号；不区分大小写。
- 过滤条件：`allowed_channels` 非空时 `post.channel_id` 必须在白名单；忽略 `post.user_id == self.user_id`；忽略 `post.props.from_bot == "true"`（字符串比较，小写化）。
- 提取问题：把 mention 正则替换为空后 `.strip()`（`1558-1563`）；为空则静默返回。
- `handle_post` 内先查 `post_id in self.seen_posts`。

**去重**：

```python
self.seen_posts.add(post_id)
if len(self.seen_posts) > 2000:
    self.seen_posts.clear()
```

- 进程内 `set`，非线程安全；超过 2000 时**整体清空**，随后同一批旧事件若再次到达会被重复处理。
- 重启后为空：Mattermost 不会重放事件，但若适配器并行/重连策略引入重投，需持久去重。

**复用判断**：

- mention 正则、`from_bot`/自身过滤、频道白名单逻辑可直接搬进 adapter 的入站过滤（建议抽成纯函数，便于单测）。
- 去重必须重写为 adapter 自己的去重器（至少 `OrderedDict`/LRU + 上限；PoC 若只跑单进程且依赖 Mattermost 不重放，可先用带 TTL/上限的内存 LRU）。

## 4. 线程回复与 typing 语义

**代码**：`build_reply_payload()`（`1399-1408`）、`build_typing_payload()`（`1411-1415`）、`TypingIndicator`（`1430-1466`）。

```python
def build_reply_payload(post, answer):
    payload = {"channel_id": post.get("channel_id"), "message": answer}
    if post.get("root_id"):
        payload["root_id"] = post["root_id"]
    return payload

def build_typing_payload(post):
    payload = {"channel_id": post.get("channel_id")}
    if post.get("root_id"):
        payload["parent_id"] = post["root_id"]
    return payload
```

- 主时间线 @：`root_id` 缺省 → POST `/api/v4/posts` 生成主时间线新帖。
- 线程内 @：`root_id = post.root_id`（**线程根**，不是被回复的那条 post.id）→ 回复留在同一线程。
- typing：`POST /api/v4/users/{self.user_id}/typing`，body `{"channel_id": ...}` 或加 `"parent_id": root_id`；每 2s 刷新一次，`finally` 中停止。
- 测试证据：`tests/test_isolation.py:128-138`（主时间线/线程两种 payload）、`tests/test_streaming.py:258-272`（typing payload 与线程内进度帖）。

**对 DSH adapter 的注意点（必须重写会话 key）**：

1. 现有 Bot 不维护任何会话：每条 @ 都是独立一次问答，线程只是“回复位置”，不是会话边界。DSH 要求“单群/线程 = 会话”，必须在 adapter 定义 thread key：
   - 建议 `thread_key = post.root_id or post.id`：主时间线帖子自成线程根（回复时用 `root_id=post.id` 可在线程内延续会话）；线程内消息归一到 `root_id`。
   - 若想保持“主时间线 @ 直接回主时间线”，则主时间线消息无法延续线程会话，和“线程会话”目标冲突——需以设计文档为准。
2. 回复一条线程根帖（`root_id` 为空但该帖已有回复）时，现有实现仍回主时间线；adapter 用 `root_id or post.id` 建线程即可避免。
3. DSH 会话恢复需要持久化 `thread_key -> dsh_session_id`（建议放在 DSH 侧存储，adapter 只负责传 `thread_key`/`channel_id`）。
4. typing 为 best-effort，所有异常仅 debug 日志（`1445-1450`）；不阻断回答。

## 5. 消息编辑与进度流

**代码**：`_answer_with_progress()`（`1798-1953`）、`PROGRESS_SEARCHING_TEXT`（`67`）、`STREAM_UPDATE_INTERVAL_SECONDS = 0.6`（`65`）。

**流程与 API 形状**：

1. 收到 @ 后 `POST /api/v4/posts`，body 为 `build_reply_payload(post, PROGRESS_SEARCHING_TEXT)`，取返回 id 作为占位帖 `status_id`（`1801-1809`）。
2. 检索完成/流式生成/工具调用时编辑占位帖：`PUT /api/v4/posts/{status_id}/patch`，body `{"message": text}`（`1825-1829`）；节流 0.6s（`1822-1823`），相同文本跳过，最终答案 `force=True` 必写。
3. 最终回复：
   - 无图片且占位帖可编辑：patch 成最终答案（`1943`）。
   - 占位帖创建失败或 patch 失败：`POST /api/v4/posts` 新发最终答案（`1936-1949`）。
4. 有图片：优先 `PUT /api/v4/posts/{status_id}/patch`，body `{"message": answer, "file_ids": ["file-1", ...]}`（`1912-1917`）；失败则 `POST /api/v4/posts`（带 `file_ids` 与 `root_id`），再尽力 `DELETE /api/v4/posts/{status_id}` 清理占位帖（`1920-1931`）；再失败则退回纯文本。
5. 进度文本内容：检索中、`📚 检索到 N 条候选资料：` 标题列表、`🛠 正在查代码/运行代码：...`、流式文本、最终答案（带来源）。

**Mattermost API 形状（已验证可在 patch 中带 `file_ids`；测试 `tests/test_image_reply.py:60-72`）**：

```http
PUT /api/v4/posts/{post_id}/patch
Authorization: Bearer <token>
Content-Type: application/json

{"message": "最终回答", "file_ids": ["f1"]}
```

**复用判断**：

- 出站原语 `create_post(payload)`、`patch_post(post_id, message, file_ids=None)`、`delete_post(post_id)` 的形状和节流策略可直接复用。
- 占位帖/流式编排属于 bot 交互策略，DSH adapter 只需提供 `send` / `update` 能力，由 DSH IM runtime 决定是否发占位帖/如何映射流式事件（以设计为准）。
- Mattermost `POST /posts` 返回完整 post 对象（至少含 `id`）；`PUT .../patch` 返回更新后的 post。
- 注意：占位帖是普通帖子，失败或异常时可能残留（`_answer_with_progress` 只在带图 fallback 时删除）；DSH adapter 若保留占位帖，需在异常路径兜底编辑为错误文案。

## 6. 文件上传与图片回复

**代码**：`_upload_images()`（`1503-1528`）、`_answer_with_progress()` 中挂载逻辑（`1897-1953`）、生成文件来自 `bot/code_runner.py`（`GeneratedImage`，约束 `MAX_IMAGE_COUNT=6`、`MAX_IMAGE_BYTES=20MB`、后缀白名单 png/jpg/jpeg/webp/gif）。

**上传形状**：

```http
POST /api/v4/files
Authorization: Bearer <token>
Content-Type: multipart/form-data

channel_id=<channel_id>
files=@diagram.png;type=image/png
```

- 代码用 `requests.post(url + "/api/v4/files", headers=headers, data={"channel_id": channel_id}, files={"files": (name, handle, mime_type)}, timeout=90)`（`1510-1516`）。
- 响应：`{"file_infos": [{"id": "...", "name": "...", "channel_id": "...", ...}]}`；取 `file_infos[0]["id"]`（`1518-1521`）。
- 挂载：把 `file_ids` 放进 `POST /api/v4/posts` 或 `PUT /api/v4/posts/{id}/patch` 的 body。
- 失败策略：单张图片上传异常只记录日志并 `continue`（该图丢弃），其余照发；全部失败则纯文本回答（`1523-1525`, `1903-1905`）。
- 上传后源文件由 `cleanup_artifacts()` 清理临时工作目录（`1952-1953`）。

**复用判断**：

- multipart 上传 + 返回 `file_infos[0].id` + `file_ids` 挂载的形状可直接封装为 adapter 的 `upload_file(channel_id, path, filename, mime)` 原语。
- DSH adapter 需要支持“回复里带图片/文件”：入站如果是 DSH 生成的图片/文件路径，adapter 负责上传并挂到对应 post；建议保留单文件大小/数量上限（现有 6 张/20MB 是代码沙箱约束，不是 API 约束；Mattermost 实例 `MaxFileSize=100MiB`，见 `docker-compose.yml`）。
- 建议把“上传失败静默丢弃”改成返回明确错误或至少让调用方可见（PoC 可在日志 + 回复中提示）。

## 7. 附件读取与解析

**代码**：`_download_file()`（`1627-1644`）、`collect_chat_attachments()`（`1646-1796`）、`chat_files.py`（`ChatAttachment`、`extract_text()`、`prepare_image_data_url()`）。

**读取流程与 API 形状**：

1. `GET /api/v4/channels/{channel_id}/posts?per_page=100`：拿频道最近 100 条帖子，放进 `posts` 字典（`1656-1662`，异常只记日志）。
2. 当前帖 `post` 也放入；若 `post.root_id` 非空，再 `GET /api/v4/posts/{root_id}/thread` 拿整条线程帖子（`1667-1673`）。
3. 遍历帖子，跳过 `delete_at` 非零的帖子；对每个 `file_ids`：
   - `GET /api/v4/files/{file_id}/info`：响应含 `id/channel_id/name/extension/size/mime_type/user_id/post_id/create_at/delete_at` 等。
   - 过滤：`info.delete_at` 非空跳过；`info.channel_id != 收帖 channel_id` 跳过（`1698-1701`）；同一 file_id 只取一次。
4. 候选打分/排序：当前帖附件优先级 2、线程内附件 1、其余 0；再按文件名/主干/上传者是否出现在问题文本中的匹配分；再按 `create_at` 倒序；最多取 `MAX_CHAT_ATTACHMENTS = 4`（`69`, `1702-1735`）。**注意**：这一“自动把频道/线程里近期附件都当上下文”的策略是 bot 特有能力，不是 DSH adapter 应有行为；adapter 应只暴露“按 file_id 取附件”的原语，由 DSH 侧决定用哪些。
5. 下载：`GET /api/v4/files/{file_id}`，Bearer header，`requests.get(..., stream=True, timeout=90)`；流式累计，超过 `MAX_CHAT_ATTACHMENT_BYTES = 50 * 1024 * 1024`（`70`, `1627-1644`）抛 `ValueError`；`info.size` 超限在下载前就拒绝。
6. 解析（`chat_files.py`）：
   - 图片（`mime_type` 以 `image/` 开头或后缀 png/jpg/jpeg/webp/gif/bmp）：`prepare_image_data_url()` 用 Pillow 转 RGB、最长边缩到 1600px、存 JPEG quality 90、返回 `data:image/jpeg;base64,...`（`172-187`）。
   - 文本类后缀（`TEXT_EXTENSIONS`，含 md/txt/csv/json/yaml/py/go/js/ts/sh/sql/html 等）：按 `utf-8-sig → utf-8 → gb18030` 解码，截断到 12000 字符（`chat_files.py:17` `MAX_TEXT_CHARS`、`133-140`）。
   - 文档：`pptx`（python-pptx，逐页文本/表格）、`pdf`（pypdf，逐页文本）、`docx`（python-docx，段落+表格）、`xlsx`（openpyxl，逐 sheet 行）；解析失败返回 `("", note)` 不抛异常（`143-169`）。
   - `ChatAttachment` dataclass 字段：`file_id/name/extension/mime_type/size/uploader_id/uploader/post_id/channel_id/create_at/text/note/image_data_url`（`45-59`）。
7. 缓存：`attachment_cache` 按 `file_id` 缓存，最多 40 条，满了**整体清空**（`1788-1790`）；缓存项含解析后的文本/图片 data URL。

**权限边界现状（重要）**：

- 现有唯一访问控制是：bot 账号 token 能看到的频道（Mattermost 侧成员身份）+ `MATTERMOST_CHANNEL_ID` 白名单 + `info.channel_id == 收帖 channel_id`。**没有**检查“提问用户是否是该文件/频道成员”，也没有检查 file_id 是否属于当前线程/频道之外的来源；附件挑选会主动扫描频道最近 100 条帖子里的附件。
- 文件下载不带任何用户上下文（都用 bot 自己的 token），因此在 bot 有权限的频道内，任意 @ 都可能触发读取该频道近期附件。
- 对 DSH adapter 的建议：入站事件只携带当前帖的 `file_ids`（以及可选的线程附件）作为显式附件引用；adapter 在下载前校验 `file_info.channel_id == event.channel_id`，并（若 DSH 侧有用户/频道权限模型）由 DSH 权限层授权；PoC 至少保持“仅白名单频道 + 仅事件所属频道文件”。

**复用判断**：

- `chat_files.py` 的 `extract_text()`、`prepare_image_data_url()`、`ChatAttachment` 是纯函数/数据类，几乎可原样复用（或复制到 adapter 包内作为附件解码工具），不依赖 Mattermost。
- `_download_file()`、`GET /files/{id}/info`、`GET /files/{id}`、`/posts/{root_id}/thread` 形状可直接复用为 adapter 的 `fetch_attachment(file_id)` / `fetch_thread(root_id)`。
- 候选附件挑选、跨帖扫描、缓存策略必须重写（DSH 应按事件携带的 file_ids 处理）。

## 8. 用户查询与身份

**代码**：`connect_identity()`（`1530-1534`）、`handle_user_added()` 中的 `GET /users/{id}`、`GET /channels/{id}`（`1588-1593`）、`_user_name()`（`1616-1625`）、`roster_admin.py` 的 `_mattermost_json()` / `_lookup_mattermost_user()`（`98-133`）。

**API 形状**：

- `GET /api/v4/users/me` → `{"id": "bot-user-id", "username": "super-agent", ...}`；启动时调用，`user_id` 用于过滤自身、typing 接口路径。
- `GET /api/v4/users/{user_id}` → 用户对象，取 `username`；`_user_name()` 用 `user_cache` 缓存，失败回退为 `user_id`（不抛异常）。
- `GET /api/v4/users/username/{username}`（URL-encoded）→ 用户对象；仅 `roster_admin.py` 用（把 Mattermost 用户名映射到 `user_id` 写入名册）。
- 管理侧（与 adapter 无关）：`POST /api/v4/users/login` 管理员登录拿 token，`PUT /api/v4/users/{id}/patch` 改 `position`，`POST /api/v4/users/logout` 登出。
- 身份锚点：`identity.py` 的 `IdentityDirectory`/`identity_context_for()` 以 Mattermost `user_id` 为准查 `people/roster.json`；问题文本里自称角色不作授权依据（`bot/README.md:186-201`）。写权限另见 `SUPERAGENT_WRITE_USERS`（`device_access.py:913-917`），与传输层无关。
- 自定义状态/标签：现有 bot 没有给用户写 Mattermost 自定义状态的传输调用（`roster_admin` 只写 `position`）。

**复用判断**：

- `GET /users/me` 启动确认身份、`GET /users/{id}` + 缓存取显示名可直接复用。
- 用户/频道权限判定不在现有传输层，需要 adapter/DSH 侧补；不要把 `roster` 的 kb_role 当 Mattermost 权限（现有文档已明确）。

## 9. 其他传输行为

- **typing**：`POST /api/v4/users/{self.user_id}/typing`，线程内加 `parent_id`；`TypingIndicator` 每 2s 重发，异常只 `LOG.debug`。
- **新成员欢迎**：`user_added` 事件（`event.data.user_id` + `event.broadcast.channel_id`），用 `GET /users/{id}`、`GET /channels/{id}` 取信息，再 `POST /posts` 发欢迎语；bot 账号忽略；每个进程内 `greeted_users` 只欢迎一次。PoC 不需要。
- **错误处理**：`_api()`（`1496-1501`）统一 `requests.request(method, url+path, headers, timeout=30, **kwargs)`，`response.raise_for_status()`，有内容才 `json()`；无重试、无 429 退避、不区分 4xx/5xx。WS 侧异常 5s 重连（见 §2）。
- **测试现状**：`tests/test_streaming.py` 用 `FakeMattermostBot` + `patch.object(answer_question)` 验证进度帖/patch/typing/线程 payload；`tests/test_isolation.py:128-138` 验证 reply payload；`tests/test_image_reply.py` 验证图片附到最终 patch。运行：`python3 -m unittest discover -s tests -v`。这些测试是 bot 内部编排队测试，不能直接当 DSH adapter 契约测试，但可作为行为基线。

## 10. DSH Mattermost adapter 的最小原语建议（待 design 确认命名）

下表是盘点后的建议拆分；接口名以 `docs/dsh-mattermost-poc-design.md` 为准。

### 10.1 入站（Mattermost → DSH）

- **事件源**：WS `/api/v4/websocket`，Bearer header。
  - 可直接复用：连接 URL 规则、`posted` 事件 `data.post` 二次 JSON 解析、90s ping 保活、异常重连。
  - 必须重写：把 `handle_post` 从读循环剥离（每事件异步/线程池派发）；按会话串行。
- **入站归一化**（建议字段）：`platform=mattermost`、`post_id`、`channel_id`、`thread_key = root_id or post.id`、`user_id`、`username`（按需查）、`message`、`file_ids`、`root_id`、`is_bot`/`props.from_bot`、`create_at`。
  - mention 识别：复用现有正则与 `from_bot`/self 过滤；是否要求 @ 才触发由配置决定（DSH 群聊语义可能不同）。
  - 去重：重写（建议 adapter 内 LRU/TTL；避免 `clear()`）。
  - 频道白名单：复用 `MATTERMOST_CHANNEL_ID` 语义。
- **附件**：adapter 提供 `fetch_attachment(file_id) -> {name, mime_type, size, bytes}`；权限校验 `file_info.channel_id == event.channel_id`（PoC）；文本/图片解码可复用 `chat_files.py`。不要复刻“扫描频道最近 100 帖自动带附件”。

### 10.2 出站（DSH → Mattermost）

- `send_message(channel_id, text, *, thread_key=None, file_ids=None)` → `POST /api/v4/posts`；线程回复时传 `root_id=thread_key`（若 thread_key 是消息自身，需按设计决定是否用 root_id=post.id 创建线程）。
- `update_message(post_id, text, *, file_ids=None)` → `PUT /api/v4/posts/{post_id}/patch`；可沿用 0.6s 节流（由 DSH 或 adapter 做）。
- `delete_message(post_id)` → `DELETE /api/v4/posts/{post_id}`（清理占位帖/错误回滚）。
- `upload_file(channel_id, path, filename, mime_type)` → `POST /api/v4/files` multipart，返回 `file_id`；多文件逐个上传后合并 `file_ids`。
- `set_typing(channel_id, thread_key=None)` → `POST /api/v4/users/{bot_user_id}/typing`（可选）。
- 所有 outbound 调用复用现有 `_api()` 的超时/错误形状即可，但建议把异常上抛给 DSH 侧处理（不要像 `_upload_images` 那样静默丢弃）。

### 10.3 会话与恢复

- adapter 只负责生成稳定的 `thread_key`（`root_id or post.id`）与 channel 信息；`thread_key -> DSH session` 的映射、去重持久化、恢复策略放在 DSH 侧（符合“Mattermost 侧薄适配层”）。
- 现有 bot 没有会话状态，恢复能力需要新设计：若 DSH session 可持久化，重启后按同一 `thread_key` 找回会话即可；Mattermost 侧不需要保存历史消息（如需上下文可用 `GET /posts/{root_id}/thread`）。

### 10.4 权限与安全边界（PoC 必须有）

- 独立 bot 账号/token；只加入测试频道；`MATTERMOST_CHANNEL_ID` 仅测试频道 ID。
- 入站必须校验：频道白名单、非 bot 自身、非 `from_bot`、附件 `channel_id` 一致；不要把 bot token、LLM key 写入日志/消息。
- 对 DSH 只读工具/KB 的限制由 DSH 侧工具集决定（PoC 只暴露只读工具与 KB 查询）；Mattermost adapter 不直接暴露任意 shell/写接口。
- 文件上传/附件大小上限沿用 50MB（附件读取）与 Mattermost 100MiB `MaxFileSize`；图片生成数量上限可沿用 6。

## 11. 待 design 回答的问题

1. DSH 平台适配器的精确接口/契约（入站事件字段、`reply`/`edit`/`upload` 方法签名、生命周期/启动注册方式）——本文档按“最小原语”给出建议，命名以设计文档为准。
2. 线程会话 key 语义：是否接受 `thread_key = root_id or post.id`，主时间线 @ 是否在线程内回复以建立会话，还是主时间线也作为频道级会话？
3. 会话恢复：`thread_key -> session_id` 存在 DSH 哪一层、是否需要 adapter 持久化。
4. 进度/流式：DSH runtime 是否提供流式文本事件？adapter 是否需要发占位帖并 patch（或只发最终消息）。
5. 权限模型：PoC 是否只需频道白名单 + 事件帖的附件；是否要从 Mattermost 频道成员关系反查用户权限（现有 bot 未做）。
6. 附件读取范围：只取触发帖的 `file_ids`，还是也取线程内历史附件（现有 bot 会跨帖扫描；建议 PoC 只取触发帖 + 可选线程根帖，避免越权读取）。

## 附录 A：现有端点清单

| 方法 | 路径 | 用途 | 代码位置 |
| --- | --- | --- | --- |
| GET | `/api/v4/users/me` | bot 身份 | `1531` |
| GET | `/api/v4/users/{id}` | 取用户名/显示名 | `1588,1620` |
| GET | `/api/v4/users/username/{name}` | 名册 CLI 查用户 | `roster_admin.py:125-129` |
| POST | `/api/v4/users/{id}/typing` | typing 指示 | `1445-1447` |
| GET | `/api/v4/channels/{id}` | 欢迎语取频道名 | `1593` |
| GET | `/api/v4/channels/{id}/posts?per_page=100` | 近期帖（附件扫描） | `1656-1660` |
| GET | `/api/v4/posts/{root_id}/thread` | 线程帖（附件扫描） | `1669-1671` |
| POST | `/api/v4/posts` | 发占位/回复/欢迎帖 | `1599,1802,1924,1938,1946` |
| PUT | `/api/v4/posts/{id}/patch` | 编辑进度/最终消息、挂 `file_ids` | `1826,1913` |
| DELETE | `/api/v4/posts/{id}` | 清理占位帖 | `1927` |
| POST | `/api/v4/files` | 上传图片/文件 | `1511` |
| GET | `/api/v4/files/{id}/info` | 附件元数据 | `1694` |
| GET | `/api/v4/files/{id}` | 下载附件 | `1631` |
| POST | `/api/v4/users/login` / `logout` | 管理员 sync-profile（与 adapter 无关） | `roster_admin.py:354,375` |
| PUT | `/api/v4/users/{id}/patch` | 管理员写 position（与 adapter 无关） | `roster_admin.py:368-372` |
| WS | `/api/v4/websocket` | 事件接收 | `1957-1967` |

## 附录 B：直接复用 / 改写 / 重写清单

**可直接复用（复制或抽纯函数，基本不改）**

- `chat_files.extract_text()`、`extract_*`、`prepare_image_data_url()`、`ChatAttachment`（`chat_files.py:45-187`）。
- `build_reply_payload()` / `build_typing_payload()` / `build_welcome_message()`（`1399-1427`，后两者按需）。
- mention 正则与过滤规则（`is_allowed` 逻辑，`1536-1547`）。
- Mattermost REST 端点与 payload 形状（全文附录 A）。
- 进度编辑节流策略（`0.6s`、相同文本跳过、最终强制写）。

**需改写后复用**

- WebSocket 连接与重连（保留 URL/header/`data.post` 解析/ping，改为异步事件源 + 退避）。
- 文件上传（抽成单文件原语，返回 id，错误上抛而非 `continue` 丢弃）。
- 附件下载（保留流式+大小限制，按事件 `file_ids` 调用，去掉频道扫描）。
- 用户名查询（保留缓存，考虑 TTL/上限）。
- typing（按需，保留 best-effort 语义）。

**必须重写 / 新增**

- 事件循环与并发模型（不阻塞 WS 读取；按会话串行）。
- 幂等去重（LRU/TTL，不 `clear()`；可选持久化）。
- 会话 key 与 `thread_key -> DSH session` 映射、恢复。
- 权限边界（用户/频道/附件；现有仅 `channel_id` 相等校验）。
- 配置与生命周期（独立 bot token、启动/关闭、关闭时清理占位帖）。
- 测试：针对 adapter 的入站归一化、过滤、线程 key、附件校验、上传/编辑 payload 的契约测试（现有 bot 测试不能直接替代）。

## 附录 C：测试基线

- 现有测试命令：`cd /home/industai/workspace/dept-platform && python3 -m unittest discover -s tests -v`。
- 与传输行为直接相关的测试：
  - `tests/test_isolation.py:128-138`：主时间线/线程回复 payload。
  - `tests/test_streaming.py:167-272`：占位帖 → patch 流式 → 最终答案；typing payload；线程内进度/答案。
  - `tests/test_image_reply.py:44-73`：图片上传（mock）与 `file_ids` patch 到最终消息。
- 这些测试 mock `_api` 与 `answer_question`，不访问真实 Mattermost；DSH adapter 实现时应新增对应契约测试，并可用这些用例作为行为对照。
