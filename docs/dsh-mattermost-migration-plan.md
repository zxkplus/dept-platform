# Super-agent → DSH IM runtime 迁移方案

> 基线：`docs/dsh-mattermost-poc-design.md`、`docs/dsh-mattermost-poc-verification.md` 与 `/home/industai/workspace/dept-platform/dsh-mattermost`。
> 状态：PoC 已通过独立验证与复核（t10 pass），并已导入 `dept-platform` 分支 `feat/dsh-mattermost`（t11）；t12 已把验收运行时切到官方 DSH 0.3.0-rc.4 + Node 24.22.3（见 [`dsh-runtime-rc4.md`](dsh-runtime-rc4.md)）并产出工具迁移设计（[`dsh-tool-migration.md`](dsh-tool-migration.md)）。**生产部署、持久 DSH_HOME/profile、密钥注入、shadow/pilot、切流/回滚、备份恢复与 L4/L6 记录以 t19 的 [`dsh-mattermost-production-runbook.md`](dsh-mattermost-production-runbook.md) 与 `deploy/dsh-mattermost/` 模板为准**；本文保留迁移阶段拆分与权限模型。生产 `dept-platform` 的 Super-agent 尚未切流。

## 1. 当前基线

已有能力（PoC，未进生产）：

- 官方 DSH 0.3.0-rc.4（Node 24.22.3）运行时下的 Mattermost Satori adapter / connector / thread router
- 单群、线程根到 DSH 会话的确定性映射，重启后 session 恢复
- 只读 `kb_search` / `kb_read`、入站图片与文本附件读取（`im_read_image` / `im_read_file` → `read_inbound_file`）
- 出站 `im_send` / `im_reply` / `im_send_file`，outbox 媒体守卫，文件/图片上传
- 独立 profile、隔离 `DSH_HOME`、测试验证记录

PoC 尚未具备：

- 生产 profile、生产 bot 与生产频道绑定；真实模型凭据配置
- 现有 Super-agent 工具（源码、设备、试算、Python 绘图、附件解析、身份）迁移
- 按 Mattermost 用户分配写权限（`SUPERAGENT_WRITE_USERS` 等价物）
- 进度占位/流式/typing、线程级 `/new`、历史/断线 backfill
- （t12 已完成）不依赖 Desktop app.asar 挂载点的官方 npm 运行时；生产仍需固定 `$DSH_RUNTIME_ROOT` 与升级流程

## 2. 目标架构

```text
Mattermost channel/thread
        │  WebSocket + REST
        ▼
DSH IM host (dsh-im)
  ├─ Mattermost adapter/connector
  ├─ router: thread → DSH session
  ├─ session log / compaction / restart recovery
  └─ tools: kb_*, code_*, deploy1_*, execute_python, ...
        │
        ▼
DSH session (one per thread / per-user policy where writes require)
```

原则：

1. **DSH 负责 agent loop、session、compaction、工具执行与审计**；Mattermost 侧只保留 adapter。
2. **读共享、写按人**：同一线程的只读问答可以共用一个会话；任何会改变设备/模型的操作必须验证当前触发用户。
3. **不把通用 fs/shell 暴露给群聊模型**；所有业务工具用白名单、只读默认、写操作单独审批。
4. **可回滚**：旧 Python bot 在切流窗口内保持运行，按频道白名单渐进切换。
5. **凭据不进仓库**；生产与测试使用不同 bot、不同 DSH_HOME。

## 3. 生产前必须做的决策

| 决策 | 选项 | 建议 |
|---|---|---|
| 代码归属 | `dept-platform` 新分支、新建仓库、或长期独立仓库 | 已选择 `dept-platform` 的新分支 `feat/dsh-mattermost`（t11 导入）；生产切流另评 |
| 稳定运行时 | 等待官方 DSH 0.3.x CLI/npm 包，或继续桌面 AppImage 包装器 | 生产用可升级、可校验的 CLI/发行包；PoC 历史包装器 `dsh030` 仅作历史复现（t12 切换官方 0.3.0-rc.4 运行时） |
| 写权限主体 | 按线程共享会话 + 当前触发用户授权；或写操作走独立 per-user 会话 | 推荐前者做第一版，写工具显式检查 Mattermost user id |
| 群共享记忆 | 仅群频道上下文，或额外检索个人/项目资料 | 默认只共享频道与 dept-kb；个人资料不应自动进入群会话 |
| 进程/存储 | 单 DSH 进程 + 持久 `$DSH_HOME`；或按租户拆分 | 单进程、单写入者；保留足够的 session/im 存储磁盘与备份 |

## 4. 现有工具迁移清单

PoC 的 preset allow-list 目前只有 `im_*`、`kb_*`、`read_inbound_file`。以下工具按优先级迁移：

| 现有实现 | 目标工具 | 读写/权限 | 迁移方式 |
|---|---|---|---|
| `bot/code_access.py`：`repo_info`、`search`、`read_file`、`list_files` | `repo_info`、`search_code`、`read_code`、`list_code_files` | 只读；仓库白名单；无 shell | 优先在 Node/TS 重写 git 读取；或包装成 MCP 工具 |
| `bot/device_access.py` 只读：`system_status`、`list_models`、`list_runs`、`get_run`、`get_model_summary`、`read_model_path`、`docker_ps`/`docker_logs`/`disk`/`uptime` | `deploy1_*` 只读工具 | 只读设备/API；部署机白名单 | Node HTTP/SSH 客户端；或 MCP bridge |
| `deploy1_update_model` / `deploy1_trial_model` | `deploy1_update_model`、`deploy1_trial_model` | **写**；必须按用户授权；写入前备份/版本校验；试算不自动保存 | 保持现有 HTTP/JSON Pointer 语义与备份目录；加用户身份门 |
| `bot/code_runner.py` | `execute_python` 或 DSH 已有 bash/sandbox 工具 | 沙箱执行；生成图片；outbox 守卫 | 复用 Docker 沙箱；若使用 DSH 自带工具，必须确认磁盘/网络/资源限制 |
| `bot/chat_files.py`：PPTX/PDF/DOCX/XLSX 文本抽取、图片缩放 | `read_attachment` / 扩展 `read_inbound_file` | 只读；大小/类型限制 | 先作为独立工具，不自动扫描线程/频道历史 |
| `bot/identity.py`（`people/` 职业标签、同事推荐、提问者上下文） | `identity_context` / prompt 段落 | 只读；私有、仅用于表达重点 | 作为 DSH 插件路由到 session 上下文；不能作为授权依据 |
| `SUPERAGENT_WRITE_USERS` | `mattermost-policy` 用户/角色门 | 写权限 | 从当前触发消息的 Mattermost user id 解析，不在 prompt 里信任自称身份 |

不建议迁入群聊模型：

- 通用 shell、任意 `read`/`glob`/`grep`、任意 URL fetch
- 不受限的 Python 沙箱或主机文件访问
- 自动扫描频道/线程全部附件
- 在 prompt 中暴露写权限凭据

## 5. 用户权限模型

PoC 的 `access` 是 bot/chat/user 白名单，不等于按人工具权限。生产迁移建议：

1. **只读会话**：每线程一个共享 DSH session，允许 `im_*`、`kb_*`、只读代码/设备工具。
2. **写操作**：`deploy1_update_model`、`deploy1_trial_model` 等工具在执行时解析当前触发的 Mattermost `user_id`（来自该轮 `ImMessage`/session trigger），仅白名单用户可调用；非授权用户返回明确拒绝，不修改任何数据。
3. **写会话隔离（如实现成本低）**：对 Owner 的写请求使用 per-user/per-thread 独立 session，避免和普通群会话共用上下文与工具集。
4. **审计**：记录 user_id、channel、thread、工具名、参数摘要、结果、备份路径；不记录 token/密钥。
5. **权限测试**：非 Owner 在同线程请求写操作必须被拒；普通群成员不能通过 prompt 注入获得 Owner 权限；DM 与非白名单频道不能触发。

## 6. 运行与部署

具体命令/模板/验收清单见 [`dsh-mattermost-production-runbook.md`](dsh-mattermost-production-runbook.md) 与 `deploy/dsh-mattermost/`（t19，仅准备、未安装/未切流）。概要：

1. 选择并准备代码仓库；固定 DSH 版本；为 adapter 配置 CI（`node --test`、lint、构建）。
2. 生产 profile 使用持久 `$DSH_HOME`，单进程；profile 只引用发布包，不引用 `/tmp` 运行时。
3. 通过 Connector 创建生产 bot；token 存 DSH 凭据库；频道白名单先只开一个测试频道。
4. 配置模型路由与 API key；确认不落日志、不进仓库。
5. 先以 **独立 shadow bot + shadow 频道**并行验证（不是用生产 bot 双进程；同一 bot token 同时连接会双答）；通过后再按 runbook 的切流窗口切换生产频道。
6. 旧 Python bot 保留回滚开关；切换期间旧服务必须停止，禁止与 DSH 同时用同一 bot token 回答同一频道。

## 7. 分阶段

| 阶段 | 内容 | 退出条件 |
|---|---|---|
| P0（完成） | DSH Mattermost PoC、只读 KB、文件/图片回复、会话恢复、独立验证与复核 | t10 pass；50 tests；真实 E2E |
| P1 | 代码归属与生产 profile；稳定 DSH 运行时；真实模型冒烟 | 生产前检查表通过；bot 可重启恢复 |
| P2 | 迁移只读 code_access / device_access / chat_files；补齐工具单测（t13/t14：代码只读、`read_attachment`、`execute_python`、deploy_1 只读与写/试算工具均已接入；t18 后 77 Node + 13 Python 测试通过，t13/t14 时为 70 Node） | 只读工具在 PoC 频道通过，无额外权限 |
| P3 | 写工具（模型保存/试算）、按用户授权、审计与备份；并发/重试/回滚（t14 已落 `<im-trigger>` header + identity tracker + Node/bridge 双检 actor；t18 将同 turn 多用户 claim 标为 ambiguous 并 fail-closed 拒绝写直到 turn 结束，默认仍推荐 `followup`；持久审计文件仍待补） | Owner 写成功；非 Owner 被拒；失败可恢复 |
| P4 | 体验补齐：进度/流式/typing、线程级 `/new`、history backfill、附件抽取 | 与现有 bot 主要场景对等 |
| P5 | 生产切流、shadow 对比、监控与回滚演练 | 生产群验收；旧 bot 可一键回退 |

## 8. 验收矩阵（生产迁移）

- 功能：单群/线程会话、同线程续聊、重启恢复、只读 KB、源码/设备查询、图片/文件回复、写操作与试算
- 权限：非白名单频道、未 @、普通成员写操作、prompt injection、Outbox/文件路径逃逸均为拒绝
- 稳定性：并发线程、WebSocket 断线重连、重复消息、DSH 重启、进程崩溃后的 pending delivery
- 安全：无 token/密钥写入仓库或日志；凭据 600/700；不跨频道/用户泄露
- 兼容：旧 python bot 仍在运行时可回滚；模型路由/压缩/限流参数可配置
- 体验：错误可读、避免“模型已生成但图片未发出”的半成功状态

## 9. 风险与待确认

1. **运行时**：t12 已接入官方 0.3.0-rc.4 + Node 24.22.3（`tools/setup-dsh-runtime.sh`、`tools/dsh`）；生产需把 runtime 安装目录固定到服务账号可读路径并纳入升级/校验流程。
2. **权限**：按线程共享会话中的当前触发用户解析必须在真实 DSH IM API 上验证，不能在 prompt 里相信 `from` 自称。
3. **上游 bug**：F1 的 `ctx.http.get` 小写 method 已在 adapter 侧绕过；升级 DSH 后要回归，避免绕过失效或重复。
4. **附件**：PDF/Office 正文暂不提取；如需支持，应走明确的大小/类型/权限边界。
5. **运行环境**：PoC 的 `node_modules` 仍是指向 `$HOME/.local/share/dsh-runtime/dsh-0.3.0-rc.4/node_modules` 的本地 symlink（`scripts/link-runtime.mjs` 校验版本）；生产需固定 runtime 路径/版本并避免 `/tmp` 临时链接。
6. **仓库归属与发布策略**：PoC 已导入 `dept-platform` 分支 `feat/dsh-mattermost`（t11，未 push）；生产切流与发布策略仍需 Owner 确认。
