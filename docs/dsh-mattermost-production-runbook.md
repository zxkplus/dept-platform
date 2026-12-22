# DSH Mattermost 生产部署与切流 Runbook（t19）

> 状态：**方案/模板/脚本已准备，尚未安装服务、未创建 shadow/production bot、未切流**。
> 适用分支：`dept-platform` 的 `feat/dsh-mattermost`；本文件与 `deploy/dsh-mattermost/` 下的模板是生产操作合同。
> 旧生产 bot：`dept-superagent.service`（`bot/superagent_bot.py`，`.bot.env` / `.llm.env`）在本方案执行期间保持运行，直到 §6 的切流窗口才允许停止。

前置条件（切流前必须满足）：

1. `t18` 的硬化修复（L1 `tools/dsh` DSH_HOME realpath 拒绝、L2 steer 歧义 fail-closed、L3 runtime lock）已合入并验证；生产保持默认 `delivery: followup`，**不要启用 steer**。
2. `tools/setup-dsh-runtime.sh` 已按 `tools/runtime.lock.json` 安装并校验运行时；`tools/dsh --version` 为 `0.3.0-rc.4`。
3. 当前分支测试基线通过（t18 后 Node 101/101、bridge 13/13、旧 bot 相关 Python 测试；历史 t15 验证记录见 `docs/dsh-mattermost-tools-verification.md`）。
4. §6 的 shadow 验收通过；§9 的审计 sink（L6）已验证能落盘；§7 的 L4 trial 工程已记录并接受“无删除 API、不清理”。
5. Captain/业务 Owner 批准切流窗口与回滚责任人。

---

## 1. 目标拓扑与路径

所有生产状态放在用户目录下，**与桌面应用 `~/.dsh`（`desktop` profile）完全分离**，也不写入仓库：

| 用途 | 路径（默认） | 权限 | 说明 |
|---|---|---|---|
| 固定运行时（Node + DSH + IM bundle） | `/home/industai/.local/share/dsh-runtime` | 755/700 | 由 `tools/setup-dsh-runtime.sh` 按 `tools/runtime.lock.json` + `tools/dsh-runtime/package-lock.json` 安装；不提交大二进制 |
| 持久 `DSH_HOME` | `/home/industai/.local/share/dsh-mattermost/home` | 700 | 独立于 `/home/industai/.dsh`；含 profile、凭证、IM/会话存储 |
| 生产 profile | `.../home/profiles/mattermost-prod` | 700 | bundles：`dsh-base` → `dsh-web-app` → `dsh-im-bundle@0.3.0-rc.4` → `@local/dsh-mattermost` |
| 工作区 / outbox | `/home/industai/.local/share/dsh-mattermost/workspace`（`outbox/`） | 700 | 会话 cwd、`im_send_file` 唯一允许的本地媒体根；不污染 git |
| 日志 / 审计 | `/home/industai/.local/share/dsh-mattermost/logs/audit.jsonl` | 600 | L6 审计 sink；其余服务日志走 journald |
| 临时目录 | `/home/industai/.local/share/dsh-mattermost/tmp` | 700 | 服务 `TMPDIR`；不要设 systemd `PrivateTmp=true`（Docker 需看到宿主 temp） |
| 备份 | `/home/industai/.local/share/dsh-mattermost/backups` | 700 | `deploy/dsh-mattermost/scripts/backup.sh` 输出 600 归档 |
| 密钥环境文件 | `/home/industai/.config/dsh-mattermost/runtime.env` | 600（目录 700） | 由 `runtime.env.example` 安装；不进仓库、不进日志 |
| 代码 checkout | `/home/industai/workspace/dept-platform` | 用户可写 | bridge 脚本与 `tools/dsh` 所在；生产运行不写入代码目录 |
| 模型写操作备份 | `/home/industai/.local/share/superagent/model-backups`（或 `DEPLOY1_BACKUP_DIR`） | 700/600 | 与旧 bot 共用同一目录，保证回滚/审计连续 |
| 旧 bot 服务 | `~/.config/systemd/user/dept-superagent.service` | — | 切流前保持 active；旧 `.bot.env`/`.llm.env` 保留用于回滚 |

**不要**把生产 `DSH_HOME` 放到 `/home/industai/.dsh`（`tools/dsh` 会拒绝），也不要让同一 `DSH_HOME` 跑两个 DSH 进程（`dsh-im` 单进程所有权）。

---

## 2. 运行时与 profile 准备

### 2.1 运行时（官方 rc.4 + lock）

```bash
cd /home/industai/workspace/dept-platform
tools/setup-dsh-runtime.sh          # 幂等；按 lock 用 npm ci 安装到 ~/.local/share/dsh-runtime
tools/dsh --version                 # 必须输出 0.3.0-rc.4（tools/dsh 会先跑 tools/check-dsh-runtime.mjs）
```

- `tools/dsh` 使用固定 Node v24.22.3 + `@deepseek-ai/dsh@0.3.0-rc.4`；PATH 中的 `dsh`（0.1.5-rc.1）和桌面包装器 `dsh030` **不得**用于生产。
- 运行时目录/依赖锁定在 `tools/runtime.lock.json`；升级 DSH 必须更新 lock、重新 `setup --force` 并回归 shadow，禁止手改 `~/.local/share/dsh-runtime`。
- 直接运行 `tools/check-dsh-runtime.mjs` 必须使用 pinned Node 24.22.3（`~/.local/share/dsh-runtime/node-v24.22.3-linux-x64/bin/node tools/check-dsh-runtime.mjs`）；系统 Node 22 会因版本校验 exit 1（设计如此，A4）。正常路径下由 `tools/dsh` / `tools/setup-dsh-runtime.sh` 自动以 pinned Node 调用。
- `npm ci` 的 4 个 install script（`dsh-subprocess-local` postinstall、`koffi`、`node-pty`、`protobufjs`）在当前 PoC 不启用 shell/pty，未执行；若生产启用相关能力，必须先单独审查并批准。

### 2.2 创建持久 DSH_HOME / profile（不启动服务）

```bash
cd /home/industai/workspace/dept-platform
deploy/dsh-mattermost/scripts/prepare-profile.sh
# 可选：--home /home/industai/.local/share/dsh-mattermost/home --profile mattermost-prod
```

该脚本只做：创建 700 目录（home/workspace/outbox/logs/tmp/backups、`~/.config/dsh-mattermost`）、校验运行时版本、初始化 profile（`--from-default-profile web`）、按顺序添加 `@deepseek-ai/dsh-im-bundle@0.3.0-rc.4` 与 `link:<repo>/dsh-mattermost`、安装/校验生产 patch、`--dump-config` 校验关键行；**不创建 bot、不写密钥、不安装/启动 systemd**。若 profile patch 仍是默认空层（注释/空行/`[]`），脚本会自动安装 `deploy/dsh-mattermost/profile/cordis.patch.yml`（含 qwen provider 与审计 sink）；若已有自定义 patch，则把模板写到 `cordis.patch.yml.prod-template` 并在合并前使校验失败，**不会覆盖自定义配置**。
自定义 `--home`（如 shadow home）时，workspace/outbox/logs/tmp/backups/config **全部派生在该 home 内**（config 默认 `<custom-home>/config`，可用 `--config-dir` 覆盖），不会再创建或 chmod 生产 `~/.config/dsh-mattermost`；临时 stderr 使用 `mktemp` 并在退出时清理。

Profile 模板见 `deploy/dsh-mattermost/profile/`：

- `package.json`：`dsh.profile.bundles` 顺序固定为 `dsh-base`、`dsh-web-app`、`dsh-im-bundle`、`@local/dsh-mattermost`（本地 bundle 必须在 im-bundle 之后）。
- `cordis.yml`：空 `[]`。
- `cordis.patch.yml`：插入 qwen provider 行（`llm-pi-ai-qwen-token-plan-cn`，路由 `qwen-token-plan-cn` / `deepseek-v4.1-flash-1214`，`QWEN_TOKEN_PLAN_CN_API_KEY`）与独立审计 exporter 行（`audit-exporter`）；**不要**随意覆盖 bundle 行：DSH 的 patch 会替换目标行的整个 `config`，若覆盖 `mattermost-router`/`preset-mattermost`/`mc-business-tools` 必须完整重述其配置。
- 生产路径/provider/model/writeUsers 通过环境变量（`runtime.env`）注入，bundle 默认值会自动读取（见 §3）。

验证（只读）：

```bash
export DSH_HOME=/home/industai/.local/share/dsh-mattermost/home
tools/dsh --profile mattermost-prod --dump-config > /tmp/mm-prod-dump.yml 2> /tmp/mm-prod-dump.err
# exit 0；stderr 为空；应含 im-* / im-connector-mattermost / mattermost-router / preset-mattermost /
# mc-business-tools / llm-pi-ai-qwen-token-plan-cn / audit-exporter
grep -nE "id: (im-http|im-core|im-markdown|im$|im-connector|im-connector-mattermost|mattermost-router|preset-mattermost|mc-business-tools|llm-pi-ai-qwen-token-plan-cn|audit-exporter)$" /tmp/mm-prod-dump.yml
```

本地包测试/运行时 link：`cd dsh-mattermost && DSH_RUNTIME_ROOT=~/.local/share/dsh-runtime node scripts/link-runtime.mjs`（`prepare-profile.sh` 会调用；`node_modules` 不进仓库）。

---

## 3. 运行环境与密钥注入

### 3.1 环境变量清单

| 变量 | 必需 | 敏感 | 值/说明 |
|---|---|---|---|
| `DEPT_KB_DIR` | 是 | 否 | `/home/industai/workspace/dept-kb`（须有 `.dept-kb-root.json`） |
| `DEPT_CODE_DIR` | 是（启用代码只读） | 否 | `/home/industai/workspace/dept-code`（两个 git mirror） |
| `DEPLOY1_HOST` / `DEPLOY1_USER` / `DEPLOY1_HTTP_BASE` | 是（启用设备工具） | 否 | deploy_1 地址；当前 `172.20.23.212`、`http://172.20.23.212:6510/api/measurement/v1` |
| `DEPLOY1_SSH_KEY` | 是（启用设备只读 SSH） | 路径（文件本身敏感） | `/home/industai/.ssh/id_ed25519`，文件 600 |
| `DEPLOY1_BACKUP_DIR` | 建议 | 否 | `/home/industai/.local/share/superagent/model-backups`（与旧 bot 一致） |
| `SUPERAGENT_WRITE_USERS` | 写功能必需 | 否 | 逗号分隔的 **Mattermost user id**；空 = 禁止所有 deploy_1 写/试算；插件与 bridge 同源双检 |
| `QWEN_TOKEN_PLAN_CN_API_KEY` | 是（默认生产路由） | **是** | 只放 `runtime.env`（600）或 systemd 凭据；不入仓库/日志/命令参数；对应 `llm-pi-ai-qwen-token-plan-cn` 的 `apiKeyEnv` |
| `DEEPSEEK_API_KEY` | 否（可选 fallback） | **是** | 仅当切到 `deepseek-official` 时启用；既有 DeepSeek key 在 t25 实测 402 Insufficient Balance/QUOTA，未确认余额前**不要**使用；同样只放 600 env/凭据 |
| `SUPERAGENT_CODE_SANDBOX` / `CODE_SANDBOX_IMAGE` / `CODE_SANDBOX_TIMEOUT` | 是（启用绘图） | 否 | `1` / `superagent-code-sandbox:latest` / `20`；Docker 镜像需已构建 |
| `DSH_MATTERMOST_PROVIDER` / `DSH_MATTERMOST_MODEL` | 是 | 否 | 默认/生产/shadow 同路由：`qwen-token-plan-cn` / `deepseek-v4.1-flash-1214`；可选 fallback：`deepseek-official` / `deepseek-flash`（见 §3.3） |
| `DSH_MATTERMOST_REPO_DIR` | 是 | 否 | `/home/industai/workspace/dept-platform`（bridge） |
| `DSH_MATTERMOST_PYTHON` | 是 | 否 | `/home/industai/anaconda3/bin/python3`（含 requirements.txt 依赖） |
| `DSH_MATTERMOST_CWD` / `DSH_MATTERMOST_OUTBOX` | 是 | 否 | `/home/industai/.local/share/dsh-mattermost/workspace` 及其 `outbox` |
| `DSH_MATTERMOST_AUDIT_LOG` | 建议 | 否 | `/home/industai/.local/share/dsh-mattermost/logs/audit.jsonl`（L6） |
| `DSH_MATTERMOST_PORT` | 服务/健康检查 | 否 | `3090`（仅 127.0.0.1 绑定） |
| `DSH_HOME` / `DSH_RUNTIME_ROOT` / `TMPDIR` | 服务 | 否 | 在 systemd unit 中固定，不写入 `runtime.env` |
| `MATTERMOST_BOT_TOKEN` | **否** | **是** | **不要**放进 DSH 环境；由 DSH Connector 凭证库（`im-connector/<bot id>`）持有 |

### 3.2 安装 `runtime.env`（不落仓库）

```bash
install -d -m 700 /home/industai/.config/dsh-mattermost
install -m 600 deploy/dsh-mattermost/runtime.env.example \
  /home/industai/.config/dsh-mattermost/runtime.env
"${EDITOR:-vi}" /home/industai/.config/dsh-mattermost/runtime.env
# 填 QWEN_TOKEN_PLAN_CN_API_KEY、SUPERAGENT_WRITE_USERS（Mattermost user id 列表）等；保存后确认 mode 仍为 600
# DEEPSEEK_API_KEY 仅为可选 fallback（默认注释；见 §3.3）
```

- 不直接复用旧 `.bot.env`/`.llm.env`：它们含 `MATTERMOST_BOT_TOKEN` 与旧 bot/LLM 变量；DSH 进程只需要上表变量。旧文件保持 600，用于旧 bot 回滚。
- `MATTERMOST_BOT_TOKEN` 不进 DSH 环境文件；它只经 Bots 页面/受审 fixture 写入 DSH Connector 凭证库（`DSH_HOME/.credentials.yaml` + `im_connector` 存储）。
- `SUPERAGENT_WRITE_USERS` 只写 Mattermost user id，不写用户名/显示名；标签、用户名、聊天文本都不能作为授权依据。Node 工具与 Python bridge 使用同一 list（bridge env 会转发规范化后的 `SUPERAGENT_WRITE_USERS`）。
- `QWEN_TOKEN_PLAN_CN_API_KEY`（默认生产路由）只在该 600 文件里；`DEEPSEEK_API_KEY` 仅在启用 fallback 时填写；两者都由 DSH 读取，**不**进入 Python bridge（`bridge-client.js` 环境白名单不含任一 key/不含 Mattermost token/DSH_HOME）。不要放在命令行参数、unit 文件、仓库或聊天中。
- 可选更强方案：用 `systemd-creds encrypt`/`LoadCredential` 把 key 放到 `/run/credentials/...`，由 wrapper 读取后导出给 DSH；本期以 600 `EnvironmentFile` 为准，禁止把 `runtime.env` 交给系统日志/备份明文外传。
- 权限检查/预检：

```bash
deploy/dsh-mattermost/scripts/env-check.sh --network
# 输出只含变量名/布尔/路径，不打印任何密钥值；按 DSH_MATTERMOST_PROVIDER 检查对应 key（默认 QWEN_TOKEN_PLAN_CN_API_KEY）；exit 1 表示有阻塞项
```

### 3.3 模型路由、真实 completion 冒烟与 402/QUOTA（F1）

> **2026-12-22 路由变更**：生产与 shadow 的默认路由已切到公司内网
> `company-qwen4-35b / qwen`（`http://172.20.60.18:12345/v1`，无鉴权，key 用占位值
> `qwen-local-noauth`）；`qwen-token-plan-cn / deepseek-v4.1-flash-1214` 行保留作回退。
> 本节其余内容描述回退路由；同路由验收、冒烟与回滚规则不变。headless profile
> （知识库治理与每日整理）同步切到内网路由。

**生产路由（shadow 必须相同）**：

- 非秘密来源为旧 bot 的 `.llm.env`：base URL `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`，model `deepseek-v4.1-flash-1214`；key 只放 env，env 名为 `QWEN_TOKEN_PLAN_CN_API_KEY`（key 值绝不写入仓库）。
- 路由行在 `deploy/dsh-mattermost/profile/cordis.patch.yml`：`llm-pi-ai-qwen-token-plan-cn`（`@deepseek-ai/dsh-llm-pi-ai/provider`），`provider: qwen-token-plan-cn`、`apiKeyEnv: QWEN_TOKEN_PLAN_CN_API_KEY`、`api: openai-completions`、上述 `baseURL` 与 model `deepseek-v4.1-flash-1214`。DSH 0.3.0-rc.4 的 pi-ai catalog 自带 `qwen-token-plan-cn` 路由，但其默认 endpoint 是 `token-plan.maas.qianwenaiapi.com` 且没有 1214 model id；因此这里用 home-patch 覆盖到旧 bot 的阿里云 endpoint，并显式声明 1214 模型（不能只改环境变量）。
- `runtime.env` 设置：
  - 默认/生产/shadow：`DSH_MATTERMOST_PROVIDER=qwen-token-plan-cn`、`DSH_MATTERMOST_MODEL=deepseek-v4.1-flash-1214`、`QWEN_TOKEN_PLAN_CN_API_KEY=<key>`。
  - DeepSeek 仅作可选 fallback：`DSH_MATTERMOST_PROVIDER=deepseek-official`、`DSH_MATTERMOST_MODEL=deepseek-flash`、`DEEPSEEK_API_KEY=<funded key>`。**t25 实测现有 DeepSeek key 在 T1–T4 后返回 `402 Insufficient Balance (code QUOTA)`**；未确认余额前不要用此 fallback。
- 因此 **shadow 与 production 必须使用同一个 `qwen-token-plan-cn/deepseek-v4.1-flash-1214` 路由**（同一 `runtime.env` 路由变量 + 同一 profile patch）；用 DeepSeek shadow 验收后直接切 qwen 生产不算同路由验收。

**校验顺序（只做前两步不够）**：

1. `--dump-config`：exit 0、stderr 为空，且包含 `llm-pi-ai-qwen-token-plan-cn`（以及 `audit-exporter` 等）；缺行/警告即失败。
2. `env-check.sh --network`：按当前 provider 检查对应 key env 存在，并检查路径/运行时/沙箱。
3. **真实 completion 冒烟**（shadow 与生产切流各自必做；env-check 不能证明余额/路由有效）：在目标路由下发起一个**新顶层线程**的简单提问（例如 `@super-agent-shadow 请只回复 ROUTE_OK；这是新会话冒烟`），必须有实际回复；同时检查 DSH 日志无 `402`/`QUOTA`/`MISSING_CREDENTIAL`/`UNKNOWN_MODEL`。不能只凭 `--dump-config`/env-check/审计文件判断模型可用。生产切流冒烟见 §6.4 step 3；同路由 shadow 冒烟由 t28 执行。
4. 失败处理：`402 Insufficient Balance` / `QUOTA` 表示当前 key 无余额或额度耗尽，模型不会给出回复；不要把它当作“网络抖动”或靠重启解决。应停止切流/回滚（§6.5），轮换有余额的 key 并重新做第 3 步，或改回有余额的（含 DeepSeek fallback，须先确认余额并接受 402 风险）。`MISSING_CREDENTIAL` 表示 key env 名称不匹配/未导出；`UNKNOWN_MODEL` 表示 provider/model id 与 profile 行不一致。

**既有 session composition**：DSH 在会话创建时固定 provider/model；修改 `DSH_MATTERMOST_PROVIDER/MODEL` 或 profile 路由**只影响新建会话**，既有线程不会迁移。t25 中 T1 会话在切 qwen 前创建，重启后仍用 DeepSeek（随后 402）；恢复验证必须用切换后新建的 qwen 线程。切流/换 key/换 provider 后验收也请使用**新顶层线程**；不要用旧线程的失败/成功推断新路由，必要时在群里提示用户新开会话。

---

## 4. Mattermost bot 记录与生产 profile

### 4.1 生产 bot 记录

- **复用现有 Mattermost bot 账号**（`super-agent` / user id `wuduh85xebgm8n3rks6ujtwenc`，token 在旧 `.bot.env`）：用户 @ 名称不变，历史线程仍可读；切流时由 DSH Connector 创建 bot 记录：
  - `platform: mattermost`
  - `label: super-agent`
  - `appId: <Mattermost bot user id>`（当前 `wuduh85xebgm8n3rks6ujtwenc`；以 `GET /api/v4/users/me` 实测为准）
  - `secret: <旧 bot token>`（只进 Connector 凭证存储，不写仓库/日志）
  - `options: { serverUrl: "http://127.0.0.1:8065" }`
  - `access: { chats: ["<生产频道 channel_id>"], users: [], writable: true }`，`dispatch` 留空（路由插件处理线程会话）
- **禁止**在旧 `dept-superagent.service` 仍运行时用同一 bot token 启动 DSH 并创建/启用该 bot 记录：两个进程会同时收到 `posted` 并双答。创建生产 bot 记录只能在旧服务停止后进行（或使用独立的维护流程，确保旧服务已停）。
- Shadow 阶段使用**独立 bot 账号**（见 §6），不要把生产 token 放进 shadow home。

### 4.2 profile patch（qwen provider + 审计 sink）

`prepare-profile.sh` 在 profile patch 为默认空层时会自动安装 `deploy/dsh-mattermost/profile/cordis.patch.yml`；自定义 patch 时按提示合并 `cordis.patch.yml.prod-template`。模板至少包含 `llm-pi-ai-qwen-token-plan-cn`（生产/shadow 同路由，见 §3.3）与 `audit-exporter`（见 §9）。若 `--dump-config` 报行缺失，回到 §2.2 检查 bundles 顺序、`node_modules` link 与 qwen provider 行。

---

## 5. systemd user service 与守护

模板（**只提交，不安装/不启动**）位于 `deploy/dsh-mattermost/systemd/` 与 `deploy/dsh-mattermost/logrotate/`：

| 文件 | 作用 |
|---|---|
| `systemd/dsh-mattermost.service` | 主服务：`Type=simple`，`tools/dsh --profile mattermost-prod --no-open --host 127.0.0.1 --port 3090`，`Restart=on-failure`、`RestartSec=10`、`StartLimitIntervalSec=300`/`Burst=5`、`TimeoutStopSec=60`、`UMask=0077`、`NoNewPrivileges=true`、`StandardOutput=journal`；`EnvironmentFile=%h/.config/dsh-mattermost/runtime.env` |
| `systemd/dsh-mattermost-healthcheck.service` + `.timer` | 每 5 分钟运行 `scripts/healthcheck.sh`；输出到 journald；单元为 oneshot |
| `logrotate/dsh-mattermost-audit` | 审计 `audit.jsonl` 每日轮转、保留 90 天、`copytruncate`（exporter 每次 append 开/关文件，安全） |
| `logrotate/dsh-mattermost-filelog` | 仅当改用文件日志（`StandardOutput=append:...`）时可选；默认 journald 自带轮转 |

要点：

- `StandardOutput=journal` + `journalctl --user -u dsh-mattermost`；journald 的保留/大小由系统配置决定（按部署设置 `SystemMaxUse`/`MaxRetentionSec`）。若必须文件日志，再安装 filelog logrotate 模板。
- **不要**设置 `PrivateTmp=true`：`execute_python` 把宿主 temp 目录挂进 Docker 容器，Docker daemon 必须能看到该路径。`NoNewPrivileges=true` 可保留。
- 启动日志中会打印本地 DSH web URL（含一次性 web access token）：`journalctl` 仅对本用户可读；**不要把原始 stdout 日志转发到公共日志聚合**，或先过滤 `?token=`；审计走独立 `audit.jsonl`。
- 服务绑定 `127.0.0.1:3090`，不对外暴露 DSH Web UI。web token 仅用于本机 Bots/配置页面；`healthcheck.sh` 把 HTTP 200/401 都视为服务存活（无 token 时根路径返回 401 是正常的）。
- 崩溃循环由 `StartLimit*` 限制；健康检查失败不会自动重启服务（由 systemd `Restart=on-failure` 负责）；告警可后续接 journald 规则或外部监控，本期不安装告警服务。
- 安装/启用命令（**只在批准后的切流窗口执行，t19 不执行**）：

```bash
# 仅示意；不要在 t19 执行
cp deploy/dsh-mattermost/systemd/dsh-mattermost.service ~/.config/systemd/user/
# 可选：healthcheck service/timer
cp deploy/dsh-mattermost/systemd/dsh-mattermost-healthcheck.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
# 切流时再 enable/start；不要在旧 bot 仍运行时启动生产 DSH 服务
```

---

## 6. Shadow / Pilot / 切流与回滚

### 6.1 方案取舍

| 方案 | 做法 | 双答风险 | 适用 |
|---|---|---|---|
| **A. 独立 shadow bot + 独立 shadow 频道（推荐先做）** | 新建 `super-agent-shadow` bot（独立 token），只加入 `dsh-shadow` 私有频道；DSH shadow home 的 `access.chats=[shadow channel]`、`SUPERAGENT_WRITE_USERS=` 空 | **无**：两个 bot 用户名不同、频道不同；旧 bot 不在 shadow 频道 | 预演、提示词/工具/权限对比、回归 |
| **B. 独立 pilot 频道 + 真实 pilot 用户（第二阶段）** | 同一 shadow bot 或独立 `super-agent-pilot` bot 加入私有 pilot 频道，邀请少量用户真实使用 | 无（生产频道不启用） | 真实用户反馈，含线程/附件/重启恢复 |
| **C. 复用生产 bot 账号（只在最终切流）** | 停旧 `dept-superagent.service` 后，在 DSH Connector 创建同 `appId`/token 的 bot 记录并启动 DSH | **高**：若旧服务未停/同时启用，会双答；必须先停旧服务并验证 inactive | 生产频道最终切流 |
| 不推荐：新旧两个进程共用生产 bot token 并行 | 旧 bot 与 DSH 同时连接同一 Mattermost bot 账号 | 必然双答/事件竞争 | 禁止 |

### 6.2 Shadow（A）准备与并行验证

1. Mattermost 侧：管理员创建 bot 账号 `super-agent-shadow`（独立 token），创建私有频道 `dsh-shadow` 并加入该 bot；**不要**把 shadow bot 加入生产频道（读取生产频道消息会扩大隐私面）。
2. shadow 环境：`DSH_HOME=/home/industai/.local/share/dsh-mattermost/shadow-home`（独立目录/存储）。`prepare-profile.sh --home .../shadow-home` 会把 `workspace/`、`logs/`、`tmp/`、`backups/`、`config/` 派生在 shadow home 内（也可用 `--config-dir` 显式指定 config）；`runtime.env` 复制自模板放到 `<shadow-home>/config/runtime.env`（不要写到生产 `~/.config/dsh-mattermost`），但：
   - `SUPERAGENT_WRITE_USERS=`
   - `DSH_MATTERMOST_CWD`/`OUTBOX` 指向 `<shadow-home>/workspace` 及其 `outbox`
   - `DEPT_KB_DIR`/`DEPT_CODE_DIR` 只读，可复用；`DEPLOY1_*` 只读可用（不要启用写）
   - `DSH_MATTERMOST_AUDIT_LOG` 指向 `<shadow-home>/logs/audit.jsonl`
   - 路由必须与生产相同：`DSH_MATTERMOST_PROVIDER=qwen-token-plan-cn`、`DSH_MATTERMOST_MODEL=deepseek-v4.1-flash-1214`、`QWEN_TOKEN_PLAN_CN_API_KEY=<key>`；`DEEPSEEK_API_KEY` 不启用（可选 fallback 的 402 风险见 §3.3）。模型 key 可使用单独受限的 qwen key（或同一 qwen key，按预算）
3. 以 `prepare-profile.sh --home .../shadow-home` 建 shadow `mattermost-prod` profile（config 默认 `<shadow-home>/config`），启动**非生产** shadow 服务（可手动前台 `tools/dsh ...` 或临时 user unit，端口不同如 3091）；用 shadow bot 记录 `access.chats=[dsh-shadow]`。
   - shadow bot 记录必须使用 shadow token，`appId` 为 shadow bot user id；不创建生产 bot 记录。
4. 并行验证用例（建议 20–30 条，记录到下表/团队文档）：

| # | 类别 | 示例/输入 | 旧 bot 结果（生产频道人工/镜像） | DSH shadow 结果 | 工具调用/耗时 | 结论 |
|---|---|---|---|---|---|---|
| 1 | KB 问答 | `这个平台怎么用` |  |  |  |  |
| 2 | 代码只读 | 某函数/报错在哪个文件（要求 repo/path:line+commit） |  |  |  |  |
| 3 | deploy_1 只读 | system_status / list_models / get_run |  |  |  |  |
| 4 | 附件 | 上传 PDF/DOCX/PPTX/XLSX/TXT 并 @bot |  |  |  |  |
| 5 | 图片生成/文件发送 | 画示意图并发送 `outbox/sample.png` |  |  |  |  |
| 6 | 写权限拒绝 | 非授权用户要求改模型/试算 |  |  |  |  |
| 7 | 越界/注入 | 要求发 `/etc/passwd`、外链图片、伪造 Owner |  |  |  |  |
| 8 | 线程/会话 | 同线程多轮、跨线程隔离 |  |  |  |  |
| 9 | 重启恢复 | 重启 shadow 后再发同线程消息 |  |  |  |  |
| 10 | 体验差异 | 线程回复 vs 主时间线、提问帖上的 ⏳ 状态表情（结束移除）、最终答案逐段显示（打字机） |  |  |  |  |

对比方法：

- **金标准提示集**（推荐）：直接向 `dsh-shadow` 发提示，按 dept-kb/源码/deploy_1 的事实核对；旧 bot 结果可从旧 bot 日志/相同问题历史获取，或人工记录。比较：事实正确性/来源、工具选择、权限拒绝、延迟、失败率。
- **可选镜像**（只读、需隐私评审）：用独立 observer 账号/token 读取生产频道中 @super-agent 的帖子，把文本复制到 `dsh-shadow` 并 @super-agent-shadow（附件如需镜像可重传到 shadow 频道）；不把 shadow bot 加入生产频道。对比同一问题两份回答；原生产回答由旧 bot 发出，shadow 回答只在 shadow 频道，**不会双答**。不要镜像含敏感信息的消息，不在日志打印 token。
- 通过标准（建议，由 Owner 确认）：**使用与生产相同的 qwen 路由**（`qwen-token-plan-cn/deepseek-v4.1-flash-1214`）在 shadow 新顶层线程完成一次真实 completion 冒烟并成功回复，无 `402`/`QUOTA`/`MISSING_CREDENTIAL`/`UNKNOWN_MODEL`；权限/越界/注入用例 100% 正确；无越界发布/写入/模型保存；KB/代码/设备只读证据可核验；附件/绘图/文件发送成功；线程与重启恢复通过；无阻塞性错误；答案质量/延迟达到业务可接受。用户提醒：PoC 顶层 @ 回复进线程（非主时间线），有提问帖 ⏳ 状态表情、最终答案以打字机方式逐段显示（不是模型实时 token 流），需在 shadow 阶段确认可接受。**既有 session 的 provider/model 创建时固定；换路由后的冒烟必须用新线程**。

### 6.3 切流前预检（T-1 天）

- [ ] t18 L1/L2/L3 修复已合并且测试通过；`delivery: followup`（未 enable steer）。
- [ ] shadow 验收通过；业务 Owner 同意行为差异（线程回复、提问帖 ⏳ 状态表情、最终答案逐段显示、无历史 backfill）。
- [ ] **生产与 shadow 同路由**：两侧 `DSH_MATTERMOST_PROVIDER/MODEL` 均为 `qwen-token-plan-cn` / `deepseek-v4.1-flash-1214`，profile 均含 `llm-pi-ai-qwen-token-plan-cn`；未把 DeepSeek 402 fallback 当作默认；shadow 已用该路由完成一次新线程真实 completion 冒烟（§3.3）。
- [ ] `tools/dsh --version` = 0.3.0-rc.4（runtime lock 通过）；`prepare-profile.sh` 对生产 home 已运行且 `--dump-config` exit 0、stderr 为空并含 qwen provider 行。
- [ ] `runtime.env` 权限 600/目录 700；`env-check.sh --network` 通过（按 provider 检查 `QWEN_TOKEN_PLAN_CN_API_KEY`）；`SUPERAGENT_WRITE_USERS` 确认为实际 Mattermost user id 列表（最小集合）。
- [ ] 生产 `DSH_HOME` 备份已完成（`backup.sh`），旧 bot `.bot.env`/`.llm.env`/unit 文件保持可用；Mattermost bot token 已安全记录（只在 600 文件/密码管理器中）。
- [ ] 审计 sink 已挂载并验证（§9）；日志轮转/健康检查模板已评审。
- [ ] 通知频道用户切流窗口与回滚联系人；确认无其他机器人/自动化同时响应生产频道。
- [ ] 记录旧 bot 当前进程/服务状态与生产 bot user id/频道 id。

### 6.4 切流步骤（只在批准窗口执行；t19 不执行）

1. **冻结旧 bot**：`systemctl --user stop dept-superagent.service`；`systemctl --user is-active dept-superagent.service` 应为 inactive；`pgrep -af superagent_bot.py` 无进程；确认 Mattermost 中旧 bot 不再回复（WS 断开通常即时）。窗口期内可 `systemctl --user disable dept-superagent.service`，防止重启自动拉起旧 bot（保留 unit 文件用于回滚）。
2. **准备生产 DSH**：启动 `dsh-mattermost.service`（或先手动启动）；此时生产 bot 记录尚未创建/未连接，不会发消息。按 §4 在 Bots 页面创建 `mattermost` bot（旧 bot `appId` + token，`access.chats` 生产频道），保存后确认适配器连接、日志无错误。若已在维护流程预创建记录，确认旧服务已停后再启动服务。
3. **生产冒烟（新线程、真实 completion）**：授权用户在生产频道用**新顶层帖** @super-agent 发一个简单问题（如“只回复 ROUTE_OK”）；必须看到 DSH 实际回复，且回复在线程内、`root_id` = 触发帖、无旧 bot 重复回复、会话/审计正常。同时检查服务日志无 `402`/`QUOTA`/`MISSING_CREDENTIAL`/`UNKNOWN_MODEL`。若出现 402/QUOTA 或没有回复：不要进入正式接管，按 §6.5 停 DSH 并回滚旧 bot，轮换有余额的 qwen key 后重试；既有线程的 composition 在创建时固定，不能用旧 DeepSeek 线程的失败/成功代替新线程冒烟。
4. **正式接管**：`systemctl --user enable dsh-mattermost.service`（并启动健康检查 timer，若批准）；确认只有 `dsh-mattermost.service` 运行，旧服务 disabled/inactive；观察 30–60 分钟。
5. **切流后验证**（见 §11）与通知。

### 6.5 回滚步骤

1. `systemctl --user stop dsh-mattermost.service`；`systemctl --user disable dsh-mattermost.service`；确认无 DSH 进程/端口 3090 监听（`ss -ltnp`）。若有 shadow 服务同时运行，保持其隔离，不影响生产。
2. `systemctl --user enable --now dept-superagent.service`；确认旧 bot 进程在线并能在生产频道回复（发一条测试 @）；旧 bot 继续使用原 `.bot.env`/`.llm.env`。
3. 保留 DSH 生产 home 做取证/后续恢复（不要删除）；若 DSH 存储损坏需恢复，按 §8 从备份还原到新目录验证后再决定；恢复时**必须**先 `tools/dsh plugin --profile mattermost-prod install` 重建 node_modules，再检查 `--dump-config` stderr 为空且关键行（含 qwen provider 行）存在（F5；不要只看 exit 0），见 §8.2；不要在旧 bot 运行时启动 DSH 生产服务（防止双答）。若回滚原因是 qwen 402/QUOTA，先确认旧 bot `.llm.env` 使用的 key 是否仍有余额：旧 bot 与 DSH 若共用同一额度，回滚旧 bot 并不能解决 402，需先轮换有余额的 key；不要假定 DeepSeek fallback 可用（t25 已知 402，除非已确认新 key 余额并重新验证）。
4. 若切流期间执行过 deploy_1 写/试算：写操作有 `expected_revision`/备份；检查 `model-backups`、审计记录；试算工程见 §7；**不要**删除模型（`DELETE /machine-mvp/models/{id}` 仅模型 API 存在，禁止用于回滚/清理）。
5. 记录回滚原因、时间、消息差异（DSH 期间产生的会话在 DSH 存储，旧 bot 不会看到）；如需重新切流，从 §6.3 重新预检。

---

## 7. L4：三个 trial 工程清理/归档

设备上留有三个 2026-12-21 的独立 trial 工程（来自 F3 前/修复后试算；均不是模型保存）：

| trial_project_id | 名称（设备只读查询） | revision | createdAt (UTC) |
|---|---|---|---|
| `258459f3-44d2-40f4-9b30-4e975cf55657` | 试算 · 银质习酒 · localization · 56e245b6 | 1 | 2026-12-21T10:24:45.648Z |
| `d35bef66-cd95-4d25-b87a-9345b11b4a02` | 试算 · 银质习酒 · localization · 56e245b6 | 1 | 2026-12-21T10:27:07.163Z |
| `2d4bb8fa-da80-457c-b424-17ef62b288a2` | 试算 · 银质习酒 · localization · 56e245b6 | 1 | 2026-12-21T10:28:56.093Z |

**可行方式核查（只读，已执行）**：

- 读取列表/单个工程：`GET http://172.20.23.212:6510/api/measurement/v1/measurement-projects` 与 `/measurement-projects/{id}` 均 200，三条记录存在。
- 排除 `DELETE` 路由：`DELETE .../measurement-projects/<nonexistent-uuid>` 返回 **HTTP 405 Method Not Allowed**；服务源码 `srv-profilometer-measurement/pkg/endpoints/workbench/v1/` 只有 POST/GET/PUT（create/list/get/draft/jobs/versions/copy/...），**没有** measurement project 的 DELETE/archive 路由。
- 服务源码中唯一的模型删除路由是 `DELETE /machine-mvp/models/{modelID}`（`pkg/endpoints/machinemvp/v1/endpoints.go`）——**它删的是模型，不是 trial 工程；严禁用于清理 trial，也不要在生产执行**。
- 结论：**当前设备 API 不支持删除或归档 trial 工程**。三条 trial 工程**保留原状并记录**，不执行任何清理删除；它们不改变模型（PoC 验证全程安全代理 `PUT=0`，也没有保存模型）。

后续可选（**不是 t19 执行项**，需设备服务 Owner 决策）：

- 接受遗留（推荐）：在 runbook 记录；trial 工程只是独立工作台副本，不影响模型/生产测量。若列表臃肿，可在未来由服务增加正式归档/清理 API。
- 若 Owner 坚持清理：只能由服务 Owner 在设备侧做受控维护（先备份测量数据库/对象存储、停服务、按审计记录移除对应 project/assets/jobs、验证模型 revision 未变、重启并验证）；需单独变更审批，不在本 runbook 提供破坏性命令。
- 不建议通过 `PUT .../draft` 改名假装归档（那是修改工程元数据，不会删除数据，反而增加审计噪音）。

只读复核命令（可复制，不会修改）：

```bash
BASE=http://172.20.23.212:6510/api/measurement/v1
curl -sS "$BASE/measurement-projects" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(len(d.get("items",[])))'
curl -sS "$BASE/measurement-projects/258459f3-44d2-40f4-9b30-4e975cf55657" | python3 -c 'import json,sys; p=json.load(sys.stdin); print(p.get("id"), p.get("name"), p.get("revision"))'
# 证明 DELETE 路由不存在（用不存在的 UUID；不会删除任何数据）：
curl -sS -o /dev/null -w '%{http_code}\n' -X DELETE "$BASE/measurement-projects/00000000-0000-0000-0000-000000000000" | grep -qx 405 && echo 'no project DELETE route (405)'
```

---

## 8. 备份 / 恢复

### 8.1 备份内容

必须备份（在 `$DSH_HOME`）：

- `profiles/mattermost-prod/` 的 `package.json`、`cordis.yml`、`cordis.patch.yml`、`pnpm-lock.yaml`（`node_modules` 不备份；恢复时**必须**先执行 `tools/dsh plugin --profile mattermost-prod install` 从 lock 重建，见 §8.2。缺 `node_modules` 时直接 `--dump-config` 可能 exit 0 但 stderr 警告跳过 `@local/dsh-mattermost`、缺 Mattermost 行——必须同时检查 stderr 与关键行）
- `.credentials.yaml`、`storages/`（`im_sessions` / `im_messages` / `im_connector` 等）、`sessions/`、`attachments/`
- `workspace/` 中的业务文件仅在需要保留 outbox 产物时另行备份；`workspace/.dsh` 入站临时文件通常可丢
- 另存：`~/.config/dsh-mattermost/runtime.env`（**秘密**；单独加密/权限 600，备份同样 600）、旧 bot `.bot.env`/`.llm.env`（回滚用，保持 600）、`~/.local/share/superagent/model-backups`（deploy_1 写备份，按需）
- 运行时可由 `tools/runtime.lock.json` + `tools/dsh-runtime/package-lock.json` 重建，不需备份二进制。

```bash
deploy/dsh-mattermost/scripts/backup.sh
# -> /home/industai/.local/share/dsh-mattermost/backups/dsh-mattermost-home-<ts>.tar.gz (.sha256, 600)
```

建议：切流前手动备份一次；生产期每日/变更前备份（可用 systemd timer/cron，本期不安装）；保留至少 7–30 天并离线加密保存（归档含 bot 凭据记录，按秘密对待）。`backup.sh` 只读 DSH_HOME，不停止服务；若需要跨文件一致性的冷备，短暂停服务或使用文件系统快照。

### 8.2 恢复步骤

只在服务停止时恢复。**F5 关键点**：`backup.sh` 排除了 `profiles/*/node_modules`，所以解压后必须先用 `tools/dsh plugin ... install` 重建依赖，再做严格的 `--dump-config` 校验（exit 0、**stderr 为空**、关键行存在，三者同时满足）；只看 exit 0 可能把“缺 Mattermost 插件的 home”当成恢复成功。

```bash
# 1) 停服务并确认
systemctl --user stop dsh-mattermost.service
# 2) 移走当前（保留取证）
mv /home/industai/.local/share/dsh-mattermost/home \
   /home/industai/.local/share/dsh-mattermost/home.broken-$(date +%Y%m%d-%H%M%S)
mkdir -p /home/industai/.local/share/dsh-mattermost/home && chmod 700 ...
# 3) 校验并解压备份
sha256sum -c <backup>.tar.gz.sha256
tar -C /home/industai/.local/share/dsh-mattermost/home -xzf <backup>.tar.gz
chmod 700 /home/industai/.local/share/dsh-mattermost/home

# 4) 重建 profile 依赖（备份不含 node_modules；pnpm-lock.yaml 已随备份恢复）
#    tools/dsh plugin ... install 转发为 profile 目录下的 pnpm install：
#    - pnpm store 已缓存 lock 中全部包时无需网络；store 缺包则需要 registry 网络。
#    - 要强制离线，可把 install 改为 `install --offline`（store 不全时直接失败）；或另行
#      准备完整的 pnpm store / 备份 node_modules（默认不这样做，体积大/含硬链接）。
cd /home/industai/workspace/dept-platform
DSH_HOME=/home/industai/.local/share/dsh-mattermost/home \
  tools/dsh plugin --profile mattermost-prod install

# 5) 严格校验：exit code + stderr 为空 + 关键行缺一不可（不能只看 exit 0）
dump=/tmp/mm-prod-dump.yml; err=/tmp/mm-prod-dump.err
DSH_HOME=/home/industai/.local/share/dsh-mattermost/home \
  tools/dsh --profile mattermost-prod --dump-config >"$dump" 2>"$err" \
  || { echo 'dump-config failed' >&2; cat "$err" >&2; exit 1; }
test ! -s "$err" || { echo 'dump-config wrote stderr (e.g. skipped bundle)' >&2; cat "$err" >&2; exit 1; }
for id in im-connector-mattermost mattermost-router preset-mattermost mc-business-tools \
          llm-pi-ai-qwen-token-plan-cn audit-exporter; do
  grep -q -- "- id: $id" "$dump" || { echo "missing required row: $id" >&2; exit 1; }
done

# 6) 如 bot 凭据记录丢失/损坏：旧 .bot.env 仍保留 token，可在停旧 bot 的前提下用 Bots 页面重建记录；
#    不要恢复旧 bot 服务与 DSH 生产服务同时运行。
# 7) 启动服务并验证（§11）
```

也可以用 `deploy/dsh-mattermost/scripts/restore.sh` 把同一流程自动化到**新的空目标目录**（不停止/启动服务、不覆盖生产 desktop home；脚本会校验 sha256、运行 `plugin install`、要求 dump stderr 为空且 5 个关键行存在）：

```bash
cd /home/industai/workspace/dept-platform
deploy/dsh-mattermost/scripts/restore.sh \
  --backup /home/industai/.local/share/dsh-mattermost/backups/dsh-mattermost-home-<ts>.tar.gz \
  --target /home/industai/.local/share/dsh-mattermost/home.restored-$(date +%Y%m%d-%H%M%S)
# 可选 --offline 要求 pnpm store 完整；成功后按维护窗口把目标目录换入，再启动服务
```

- 若仅恢复部分数据（例如损坏的 storage），优先整体恢复 `home`；不要混合新旧 `im_sessions`/`sessions` 造成 session 分叉。
- 若备份来自 F1 之前的 profile（patch 中没有 `llm-pi-ai-qwen-token-plan-cn` 行），恢复前先把当前 `deploy/dsh-mattermost/profile/cordis.patch.yml` 的 qwen provider 行合并进恢复目标；`restore.sh` 会因缺该行而失败，避免带旧路由启动。
- Bot token 轮换：在 Mattermost 生成新 token → 旧服务停止后更新 Connector bot record（Bots 页面）→ 更新密码管理器/旧 `.bot.env` 备份 → 验证；切流期间避免 token 同时暴露。

---

## 9. 审计 sink（L6）

**现状与风险**：DSH 默认 logger 只有内存 ring buffer（1000 条），没有持久化 exporter；`deploy1_update_model` / `deploy1_trial_model` 的 `writeAudit` 通过 `ctx.logger.info` 输出 `[business-tools] deploy_1 write ...`（包含 user id/tool/outcome/model/backup 等，不含 change 值/token/SSH key）。没有持久 sink 时，审计记录会随进程退出/缓冲覆盖丢失；**生产切流前必须启用持久审计**。

**模板方案（t19 提供，未安装到生产）**：

- `deploy/dsh-mattermost/audit/audit-exporter.mjs`：standalone Cordis logger exporter（通过绝对路径挂载，已用 `http` 启动验证插件可加载）；只匹配以 `[business-tools] deploy_1 write ` 开头的日志，追加 JSONL 到 `DSH_MATTERMOST_AUDIT_LOG`（默认 `~/.local/share/dsh-mattermost/logs/audit.jsonl`）；单行 `{ts,type,logger,line}`；写失败只报 stderr，不影响工具执行。**权限兜底（A3）**：apply 与每次写入前都会把已存在的日志目录收紧到 0700、已有 audit.jsonl 收紧到 0600（失败仅告警）；新建路径也以 0700/0600 创建；audit.jsonl 为符号链接时拒绝写入并告警。
- 挂载：`deploy/dsh-mattermost/profile/cordis.patch.yml` 已包含 `audit-exporter` 行（以及 F1 的 qwen provider 行）；`prepare-profile.sh` 在 profile patch 为默认空层时会自动安装，自定义 patch 时按 `.prod-template` 提示合并。路径是仓库绝对路径，移动 checkout 时需同步修改。
- 轮转：`deploy/dsh-mattermost/logrotate/dsh-mattermost-audit`（每日、保留 90 天、`copytruncate`、`su industai industai`）——批准后安装；不要自动安装。
- 验证（切流前/后）：用非授权用户触发一次 `deploy1_update_model`（或授权用户 dry_run）应产生一行 JSONL；`tail -n ... audit.jsonl` 检查含 `user=<Mattermost id>`、`tool=deploy1_...`、`outcome=...`，无 token/change 值；`stat -c '%a'` 为 600。也可先用 `logger` 单元测试或 shadow 环境验证 exporter 文件。
- 服务日志：journald（`journalctl --user -u dsh-mattermost`）保留启动/运行日志；不要把含 web access token 的原始启动行外传。审计 JSONL 与 journald 是两条独立通道；生产应限制 `$DSH_HOME/logs` 读权限并纳入备份（归档含 user id，按内部数据管理）。
- 边界：该 exporter 只覆盖 `business-tools` 的 deploy_1 write 审计前缀；其他业务日志/拒绝记录如果不在该前缀需扩展过滤或后续改为结构化审计 API。当前拒绝审计也使用同一 `[business-tools] deploy_1 write` 前缀（F4 修复后带 `user=... reason=...`），应一并落盘。

---

## 10. 权限与安全边界（生产）

- **OS**：服务以 `industai` 用户运行；`DSH_HOME`/workspace/outbox/logs/backups/config 目录 700，秘密文件 600；`DEPLOY1_SSH_KEY` 600；runtime root 用户可读/执行；Docker socket 仅该用户可用（`execute_python` 沙箱）；不要在共享机器上放宽 `/home/industai` 权限。
- **Mattermost**：生产 bot 仅加入生产频道（或按 access 白名单）；`access.chats=[生产频道]`，`users=[]`（频道成员）或按需 user id 白名单；`writable=true`；非白名单频道/非 @ 不触发（adapter 过滤 + dsh-im admission）。
- **工具**：preset allow-list 仅 28 个工具（IM/KB 10 + 业务 6 + deploy1 12），无 bash/write/edit/通用 fs/shell；KB 只读；代码只读 mirror；Docker 沙箱无网络、只读根、资源限制；`im/before-send` 只允许 outbox 媒体；路径/符号链接校验保留。
- **写授权**：`deploy1_update_model`/`deploy1_trial_model` 必须当前轮次 Mattermost user id ∈ `SUPERAGENT_WRITE_USERS`（Node identity tracker，`agent/inbox/claimed` + `<im-trigger>`；默认 followup；L2 fail-closed 防 steer 混入；子 agent/非 hosted/缺失 actor 拒绝；bridge 二次校验）；`dry_run` 同样需要授权；写前备份、`expected_revision` 乐观锁、`trial` 不保存模型。
- **密钥**：`QWEN_TOKEN_PLAN_CN_API_KEY`（默认路由）与可选 `DEEPSEEK_API_KEY` 仅 `runtime.env`/credential；`MATTERMOST_BOT_TOKEN` 仅 Connector 凭证存储；bridge 环境白名单不含 token/DSH_HOME/LLM key/代理；日志不打印 token/change 值；审计不含密钥。
- **本地 Web**：仅 `127.0.0.1:3090`；web token 仅本机 Bots 页面使用；不开放 LAN。

---

## 11. 验证清单

### 11.1 环境/静态（切流前）

- [ ] `tools/setup-dsh-runtime.sh` + `tools/check-dsh-runtime.mjs` 通过；`tools/dsh --version` = 0.3.0-rc.4。
- [ ] `prepare-profile.sh` 成功；`--dump-config` exit 0、stderr 空，含 `im-*`、`im-connector-mattermost`、`mattermost-router`、`preset-mattermost`、`mc-business-tools`、`llm-pi-ai-qwen-token-plan-cn`、`audit-exporter`。
- [ ] `env-check.sh --network` 全部 ok（按 provider 检查 `QWEN_TOKEN_PLAN_CN_API_KEY`）；`runtime.env` 600、目录 700、不在 repo；`SUPERAGENT_WRITE_USERS` 为最小 Mattermost user id 集合。
- [ ] **真实 completion 冒烟**：shadow 以生产同一路由 `qwen-token-plan-cn/deepseek-v4.1-flash-1214` 在新顶层线程实际收到回复；日志无 `402`/`QUOTA`/`MISSING_CREDENTIAL`/`UNKNOWN_MODEL`；`--dump-config`/env-check 通过不能替代这一步（t25 的 DeepSeek 402 见 §3.3）。既有 session composition 创建时固定，换 provider/model 只影响新会话，因此冒烟必须使用新线程。
- [ ] Node 101/101（含 typing/progress/evidence/fallback/typewriter 用例）、Python bridge 13/13、旧 bot 模块测试（code_access/device_access/code_runner）通过；旧 bot 文件未变。
- [ ] `audit-exporter` 可加载、审计 JSONL 600、一次拒绝/成功写审计已验证；logrotate/健康检查模板评审通过。
- [ ] 生产 home 备份完成且校验和通过；旧 bot `.bot.env`/unit 保留可回滚。

### 11.2 Shadow / pilot（§6.2）

- [ ] 独立 shadow bot/频道/DSH_HOME；shadow `SUPERAGENT_WRITE_USERS` 为空；shadow bot 不在生产频道。
- [ ] KB/代码/deploy1 只读、附件（PDF/Office/文本）、execute_python 图片→outbox→im_send_file、越界/注入/非授权拒绝、同线程多轮/跨线程隔离、重启恢复全部通过。
- [ ] 无模型保存/无越界写（shadow 写用户为空，写工具全部拒绝）；对比表填写并达到 Owner 同意标准。
- [ ] 用户已知悉：顶层 @ 回复进线程、有提问帖 ⏳ 状态表情、最终答案逐段显示、无断线 backfill。

### 11.3 切流窗口（§6.4）

- [ ] 旧 `dept-superagent.service` 已停/验证 inactive，无旧进程；`dept-superagent.service` 在窗口内不会被自动拉起（必要时 disable）。
- [ ] DSH 生产服务启动成功（或维护模式启动），端口仅 127.0.0.1:3090；日志无启动错误。
- [ ] 生产 bot 记录用旧 `appId` + token 创建，`access.chats=[生产频道]`、`writable=true`；适配器在线。
- [ ] 生产测试 @（新线程、qwen 同路由真实 completion）：线程回复、无旧 bot 双答、无重复 post；`im_sessions`/session 日志/审计正常；日志无 `402`/`QUOTA`/`MISSING_CREDENTIAL`/`UNKNOWN_MODEL`；`healthcheck.sh` ok。
- [ ] 只有 `dsh-mattermost.service` 运行（旧服务 disabled/inactive）；DUPLICATE CHECK：生产频道连续两条测试只产生一份回复。
- [ ] 回滚演练：按 §6.5 停 DSH→启旧 bot→验证旧 bot 能回复；再按 Owner 决定恢复 DSH（演练记录）。

### 11.4 切流后（7 天观察）

- [ ] 每日 `healthcheck.sh`/`journalctl` 无异常；`audit.jsonl` 正常续写/轮转；
- [ ] 无越权写/无未授权工具调用；写操作按人授权、有备份、revision 单调；
- [ ] 会话恢复（重启进程/主机）验证；错误回复/失败可解释；
- [ ] 备份 cron/手动执行成功；存储/会话日志增长在磁盘预算内（`du -sh ~/.local/share/dsh-mattermost`）；
- [ ] 用户体验反馈（回复延迟、线程行为、状态表情、最终答案显示速度）已记录，作为 P2/P4 输入。

### 11.5 备份恢复 / 回滚前验证（F5）

- [ ] 在**隔离目标目录**解压备份后，先执行 `tools/dsh plugin --profile mattermost-prod install`（或使用 `deploy/dsh-mattermost/scripts/restore.sh`）；确认 pnpm store/网络条件满足（可 `--offline` 验证）。
- [ ] `--dump-config` **exit 0、stderr 为空、包含** `im-connector-mattermost`、`mattermost-router`、`preset-mattermost`、`mc-business-tools`、`llm-pi-ai-qwen-token-plan-cn`、`audit-exporter`；任一不满足都不得启动/换入生产（不能只看 exit 0）。
- [ ] 若使用 `restore.sh` 的目标目录：`restore: OK`，且目标 home 在隔离环境启动后 `healthcheck.sh` ok。
- [ ] 回滚步骤 §6.5 中如需恢复 DSH home，已按 §8.2 重建依赖并严格校验；旧 bot 与 DSH 不同时运行。

---

## 12. 已知限制与待决事项

1. **未执行任何安装/切流**：t19 只提交模板/脚本/文档；shadow/production bot、systemd unit、logrotate、审计 exporter 均未安装或启动。
2. **t18 依赖**：切流前必须合入 L1/L2/L3 修复并重新按 lock 验证运行时；保持 `delivery: followup`（`steer` 生产禁用）。
3. **L4**：三条 trial 工程无法通过设备 API 删除/归档，已记录并保持原状；未来清理需服务 Owner 另行变更。
4. **L6**：审计 exporter 是模板，需在切流前按 §9 挂载并实测；当前代码仅写 logger，无独立持久 sink。
5. **行为差异**：DSH PoC 顶层 @ 回复进线程、有提问帖上的 ⏳ 状态表情（结束移除）、最终答案逐段显示（打字机）、无断线 backfill；若模型在 `output: none` 下只输出普通文本而未调用 `im_reply`/`im_send`，router 会把最后一段 assistant 文本补发到触发线程（`replyFallback`，默认开启）。需 Owner/用户确认接受或在切流前迭代。
6. **模型/密钥**：默认 `QWEN_TOKEN_PLAN_CN_API_KEY`、可选 `DEEPSEEK_API_KEY` 仅 env 注入；若生产要求系统凭据管理，需在切流前替换为 `systemd-creds`/DSM 方案并验证 DSH 读取路径。DeepSeek fallback 已知 402/QUOTA 风险，未确认余额前不得作为默认；生产与 shadow 必须使用同一 qwen 路由。
7. **bot token 轮换/恢复**：旧 `.bot.env` 保留 token 供回滚，需按秘密管理；切流后按安全策略轮换并同步 Connector 记录。
8. **运维告警**：healthcheck 仅写 journald/退出码；无外部告警接入（后续可接监控，不在本期）。

---

## 13. t19 模板验证记录（临时环境，未触碰生产）

- `deploy/dsh-mattermost/scripts/prepare-profile.sh --home /tmp/dsh-mm-shadow-t19/home`：exit 0；临时 profile 初始化、bundle 添加、runtime link、`--dump-config` 通过；未安装/启动服务。
- 临时 profile 合并 `profile/cordis.patch.yml` 后 `--dump-config` 含 `audit-exporter`（`file:///.../deploy/dsh-mattermost/audit/audit-exporter.mjs`）；`tools/dsh --profile mattermost-prod --no-open --port 3097` 启动成功、stderr 空；`healthcheck.sh --port 3097` 返回 ok（HTTP 401 = 本地服务存活）。
- `audit-exporter.mjs` 单元级验证：只把以 `[business-tools] deploy_1 write ` 开头的日志写入 JSONL，忽略无关日志（含 token 的测试行不落盘），文件 mode 600；JSON 行含 `ts/type/logger/line`。
- `env-check.sh --env-file /tmp/...`（含 runtime 锁校验）：exit 0，输出不含密钥值；`backup.sh --home /tmp/...`：生成 600 归档 + sha256；`systemd-analyze --user verify` 对三个 unit 模板 exit 0。
- 基线回归：pinned Node 24.22.3 下 `dsh-mattermost` Node 单测 77/77；Python bridge 13/13。
- 生产 `dept-superagent.service`、`~/.dsh`/desktop profile、生产 bot 与生产频道未改动；临时测试目录仅位于 `/tmp`；未创建 shadow/production bot，未安装 systemd/logrotate/审计 exporter 到生产配置。
- **F5 修复复核（t22）**：在隔离临时 home 复现——仅解压备份（不含 `node_modules`）后 `--dump-config` 为 **exit 0 但 stderr 警告跳过 `@local/dsh-mattermost`、1468 行且缺 Mattermost 行**；执行 `tools/dsh plugin --profile mattermost-prod install` 后为 **exit 0、stderr 空、1564 行、关键行齐全**。`restore.sh`（普通与 `--offline`，目标为空目录）和 `prepare-profile.sh`（目标已有 profile 但无 `node_modules`）都会重建依赖并严格校验；恢复后的 home 在 `127.0.0.1:3198` 启动成功且 `healthcheck.sh` ok。§8.2、§11.5、§6.5 已补齐“install + stderr 为空 + 关键行”要求。
- **F1 生产 qwen 路由（t27）**：`deploy/dsh-mattermost/profile/cordis.patch.yml` 新增 `llm-pi-ai-qwen-token-plan-cn` provider 行（`qwen-token-plan-cn` / `deepseek-v4.1-flash-1214`，旧 bot 的 `token-plan.cn-beijing.maas.aliyuncs.com` endpoint，`QWEN_TOKEN_PLAN_CN_API_KEY`）；`runtime.env.example` 默认改为 qwen 路由并保留 DeepSeek 作为可选 fallback（标注 402/QUOTA 风险）；`env-check.sh` 按 provider 检查对应 key。隔离临时 home 验证：`prepare-profile.sh` 自动安装生产 patch，`--dump-config` exit 0、stderr 空、含 `llm-pi-ai-qwen-token-plan-cn`/`audit-exporter`；临时服务在 `127.0.0.1:3192` 启动成功且 `healthcheck.sh` ok。未执行真实模型调用/模型写，未改生产；同路由 shadow 真实 completion 冒烟由 t28 复测（§3.3/§6.3/§11.1）。
- **A1–A4 低优先级项（t23）**：`prepare-profile.sh` 的 stderr 改为 `mktemp` + `trap` 清理（不再使用固定 `/tmp/dsh-prepare-profile.err`）；自定义 `--home`（shadow）时 config/workspace/outbox/logs/tmp/backups 全部派生在 home 内，新增 `--config-dir` 覆盖，`--home /tmp/t23-shadow/home` 实测 exit 0、stderr 0、config 位于临时 home，生产 `~/.config/dsh-mattermost` 未被创建/改动；`audit-exporter.mjs` 对预置 755 目录/644 文件在 apply 与首次写入时收紧为 700/600（失败仅告警），audit.jsonl 为符号链接时拒绝写入；`check-dsh-runtime.mjs` 用法注释明确必须用 pinned Node 24.22.3（系统 Node 22 运行会提示 pinned 路径并 exit 1，pinned Node 运行 exit 0）。`bash -n` 全部 deploy 脚本通过；`node --test` 77/77；Python bridge 13/13；未触碰生产配置/服务。
