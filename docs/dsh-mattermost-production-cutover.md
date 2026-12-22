# DSH Mattermost 生产切流记录（2026-12-22）

> 范围：按 [生产 runbook](dsh-mattermost-production-runbook.md) §6.4，在用户明确批准后执行。未修改生产模型，未执行 deploy_1 写操作。

## 0. 结论

- 生产 `@super-agent` 已切到 DSH Mattermost runtime。
- 旧 `dept-superagent.service` 已停止并 disabled，保留 unit 与旧 `.bot.env` / `.llm.env` 供回滚。
- 新 `dsh-mattermost.service` 已启用并 active；健康检查 timer 已启用。
- 用现有 Mattermost bot 账号 `super-agent`（user id `wuduh85xebgm8n3rks6ujtwenc`）创建了 DSH Connector 记录，未更换 bot 账号或 token。
- 生产频道新线程真实回复成功；没有旧 bot 重复回复；只执行了只读工具和线程续聊；重启服务后同线程恢复成功。

## 1. 切流前

- 分支：`feat/dsh-mattermost`，HEAD `799a9cb`。
- 运行时：官方 `tools/dsh` 0.3.0-rc.4 / Node v24.22.3。
- 生产路由：`qwen-token-plan-cn / deepseek-v4.1-flash-1214`（旧 bot Aliyun endpoint；`QWEN_TOKEN_PLAN_CN_API_KEY` 仅 600 `runtime.env`）。
- 旧 bot 配置与 unit 备份：
  - `/home/industai/.local/share/dsh-mattermost/backups/pre-cutover-old-bot-20261222-094043.tar.gz`（600）
  - sha256 `9298814735cc8a187ef172986cc0ed93f113e5e5082380dcf8cb4bbd56d9a05e`
- 切流后生产 DSH home 备份：
  - `/home/industai/.local/share/dsh-mattermost/backups/dsh-mattermost-home-20261222-094648.tar.gz`（600）
  - sha256 `e38dc391438725dabaa193c9f2f3a049ab4fe1a6ce3ebc20f50e1a071742da1b`
- 生产 bot 身份核对：`GET /api/v4/users/me` 返回 id `wuduh85xebgm8n3rks6ujtwenc`、username `super-agent`、`is_bot=true`。
- 生产频道：`oxkwhafuaj8ytyqesxbnqog47y`。
- 切流前确认：生产 DSH home/config 不存在；Docker 沙箱镜像、KB/代码/设备路径、SSH key、runtime lock 均可用；`env-check.sh --network` 全部通过。

## 2. 准备生产 DSH

- `prepare-profile.sh` 创建：
  - `DSH_HOME=/home/industai/.local/share/dsh-mattermost/home`（700，独立于 `~/.dsh`）
  - `mattermost-prod` profile（bundles：base、web-app、IM bundle、`@local/dsh-mattermost`）
  - qwen provider + audit-exporter patch
  - workspace/outbox/logs/tmp/backups 与 `~/.config/dsh-mattermost`（700）
- `runtime.env` 以 600 安装到 `~/.config/dsh-mattermost/runtime.env`：
  - qwen 路由、600 模型 key、`SUPERAGENT_WRITE_USERS=psmbxjt9ppyejbcpczz7hmpt7r`
  - 只读 KB/代码/设备路径、Docker 沙箱配置、生产 workspace/outbox/audit 路径
  - Mattermost bot token 不写入该文件
- 使用临时 `/tmp` 的一次性 fixture 调 `ctx.imConnector.create` 创建 bot 记录：
  - 记录 id `bot-ed2e5754d357`
  - label `super-agent`，appId `wuduh85xebgm8n3rks6ujtwenc`
  - options `{ serverUrl: "http://127.0.0.1:8065" }`
  - access `{ chats: ["oxkwhafuaj8ytyqesxbnqog47y"], users: [], writable: true }`，dispatch 留空
  - 记录创建于旧 `dept-superagent.service` 停止之后；fixture 随后从 profile 移除，已确认 `--dump-config` 不含 fixture、stderr 为空、含 qwen/audit 行。
  - 临时 fixture 与一次性 web access token 日志已删除；bot secret 只落在 DSH credential store（`DSH_HOME/.credentials.yaml`，600）。
- 安装并启用：
  - `~/.config/systemd/user/dsh-mattermost.service`（600，enabled）
  - `dsh-mattermost-healthcheck.service` / `.timer`（600，timer enabled）

## 3. 冻结旧 bot

- `systemctl --user stop dept-superagent.service`
- `systemctl --user disable dept-superagent.service`（unit 文件保留用于回滚）
- 结果：`dept-superagent.service` inactive/disabled，旧 Python 进程不存在。

## 4. 生产验证（真实 Mattermost）

测试账号为生产 Owner 账号（用户 id `psmbxjt9ppyejbcpczz7hmpt7r`，username `zengxinke`），消息与回复均在频道 `oxkwhafuaj8ytyqesxbnqog47y`。

1. 新顶层线程：`@super-agent 请只回复 DSH_ROUTE_OK；这是切流冒烟消息，不要调用工具。`
   - 触发帖：`pefekcqzrbdg3gsxc7k8de6see`
   - DSH 回复：`6nucuzx7t78nmmikx4f9734fde`，`root_id` 等于触发帖，内容 `DSH\_ROUTE\_OK`
   - 回复来自 bot `wuduh85xebgm8n3rks6ujtwenc`；该线程只有 1 条 bot 回复，无旧 bot 重复回复。
2. 新顶层线程工具冒烟：`@super-agent 请只读查询 deploy_1 的系统状态并简要回复；不要修改任何内容。`
   - 触发帖：`4imwfgmm73fd5k5ymnrtxt9aoe`
   - DSH 回复：`wxhucg64miy5pxca45n1xhwz9w`，调用 `deploy1_system_status`，回复含 `fetched_at`、服务/数据库/相机状态，明确未做修改。
   - 该线程只有 1 条 bot 回复。
3. 同线程续聊：`@super-agent 刚才查询到的系统状态关键结论是什么？请一句话复述。`
   - 回复：`yewcpq98h7bfjpdmfst43qp3aa`，沿用同一线程与上下文，事实与上一轮一致。
4. 受控重启：`systemctl --user restart dsh-mattermost.service` 后：
   - 服务 active，healthcheck `ok (port=3090 http=401)`。
   - 在同一线程（root `4imwfgmm73fd5k5ymnrtxt9aoe`）再发续聊，回复 `te5y9ke3s78yjkaybjto5ejkwo` 与重启前结论一致，证明生产线程 session 恢复。
   - 重启后没有旧 bot 回复；旧服务始终 inactive/disabled。
5. 日志检查：切流与重启后的 `journalctl --user -u dsh-mattermost.service` 未出现 `error` / `402` / `QUOTA` / `MISSING_CREDENTIAL` / `UNKNOWN_MODEL` 匹配；队列/WebSocket 无报错。
6. 只读工具验证未调用任何写/试算工具，因此未产生 deploy_1 写审计行；`audit.jsonl` 目录已创建但当前为空。审计 sink 的 live 写场景验证仍属于生产后续观察项（见 runbook §9）。

## 5. 切流后状态

| 项 | 状态 |
|---|---|
| `dept-superagent.service` | inactive / disabled（保留可回滚） |
| `dsh-mattermost.service` | active / enabled |
| `dsh-mattermost-healthcheck.timer` | active / enabled |
| 旧 Python 进程 | 不存在 |
| DSH 进程 | 1 个：`@deepseek-ai/dsh@0.3.0-rc.4 --profile mattermost-prod --port 3090` |
| 3090 监听 | `127.0.0.1:3090` |
| 生产 bot 身份 | `super-agent` / `wuduh85xebgm8n3rks6ujtwenc`，同一账号 |
| 生产 DSH home | `/home/industai/.local/share/dsh-mattermost/home` |
| 模型写操作 | 未执行 |
| 生产模型 | 未改动（切流验证仅只读工具） |

## 6. 回滚

按 runbook §6.5：

1. `systemctl --user stop dsh-mattermost.service && systemctl --user disable dsh-mattermost.service`
2. `systemctl --user enable --now dept-superagent.service`
3. 用旧 `.bot.env` / `.llm.env` 验证旧 bot 回复；保留 DSH home 取证，不删除。
4. 旧配置备份路径与 sha 见 §1；旧 unit 文件未被修改。

## 7. 后续观察

- 继续观察 30–60 分钟：服务 active、health timer 正常、生产频道无旧 bot 回复、journald 无模型/凭据错误。
- 下一次真实 deploy_1 写/试算后确认 `audit.jsonl` 600 且出现审计行（L6）。
- 观察期结束前不要清理旧 `.bot.env` / `.llm.env` / `dept-superagent.service`；它们用于回滚。
- 既有 DSH 线程的 session composition 创建时固定；后续换 provider 只影响新线程。

## 8. 增补：2026-12-22 模型路由切换

- 生产 super-agent 默认路由切到公司内网 `company-qwen4-35b / qwen`
  （`http://172.20.60.18:12345/v1`）；`qwen-token-plan-cn / deepseek-v4.1-flash-1214`
  保留为回退。改动点：生产 home patch 增加 provider 行、`runtime.env` 的
  `DSH_MATTERMOST_PROVIDER/MODEL` 与 `COMPANY_QWEN_API_KEY`（占位值）。
- headless profile（知识库治理 `kb-governance.sh`、每日整理 `dept-kb-daily.sh`）
  默认模型同步切到 `company-qwen4-35b / qwen`。
- 验证：headless 冒烟回复成功且 session 日志为 `company-qwen4-35b/qwen`；
  生产新顶层线程冒烟回复 `ROUTE_OK` 且 session 日志为 `company-qwen4-35b/qwen`；
  服务 active、healthcheck ok。
- 回滚：恢复 `cordis.patch.yml.bak-20261222-qwen4-35b` 与 `runtime.env.bak-20261222-qwen4-35b`
  后重启服务；既有线程不受影响（composition 创建时固定）。
