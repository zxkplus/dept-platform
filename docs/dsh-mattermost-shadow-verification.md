# DSH Mattermost 硬化与 production shadow 方案 — 独立验证记录（t20）

- **状态**: **完成 — 通过（含 F5 修复后复测）**。t18 硬化与 t19 shadow/runbook/deploy 模板在隔离环境独立验证通过；F5（runbook 恢复步骤缺失 node_modules 重建）已由 t22（commit `35b1e31`）修复并复测通过。未触碰生产服务/bot/profile。
- **验证者**: verifier（独立于实现者；不修改实现代码/运行生产服务）
- **被验证对象**: `dept-platform` 分支 `feat/dsh-mattermost`，最终 HEAD `35b1e31`（t18 `3e13cab` 硬化、t19 `7908673` runbook/deploy 模板、t22 `35b1e31` F5 修复，均未 push）
- **时间**: 2026-12-21 21:38–21:53 CST（t20 执行，含 F5 复测）
- **范围**: L2 steer 歧义、L1 DSH_HOME 防护、L3 runtime lock 可复现性；t19 shadow/runbook/deploy 模板在隔离环境的可行性与安全边界（不安装/启动生产 service、不创建生产 bot、不切流、不写生产模型）。
- **凭证纪律**: 测试中仅用哨兵值 `T20-SENTINEL-…` 验证 env-check 不打印密钥；未读取/写入真实模型 key；未创建 Mattermost bot；未执行任何设备写/删除请求。

> 本文件不包含任何 token、API key、密码、SSH key 内容。

## 0. 总览

| 项 | 内容 | 结果 |
|---|---|---|
| T1 | Node 单测 / Python bridge / 旧模块测试 | **通过** 77/77、13/13、9/7/5 |
| L1 | `tools/dsh` 生产 `DSH_HOME` realpath 防护 | **通过**（多形态 exit 2；--version 允许；隔离 home 不误拒；env 覆盖无效） |
| L2 | 同会话同 turn A/B claim（steer）fail-closed、followup 正常 | **通过**（独立 harness + 仓库 13/13 定向测试） |
| L3 | runtime lock / 校验 / 干净 root 重装 | **通过**（14 关键包、845 包 lock、负例 exit 1、干净 root 安装并启动） |
| S1 | `prepare-profile.sh` 隔离 home + profile 组合 + audit-exporter 挂载 | **通过**（exit 0，stderr 0，dump 1564 行） |
| S2 | `env-check.sh` 正/负例，不泄漏密钥值 | **通过**（exit 0；sentinel 0 命中；mode 644/生产 home 拒绝） |
| S3 | `audit-exporter.mjs` 过滤/权限/失败语义 | **通过**（仅审计前缀落盘；file 600 / dir 700；无关+含 secret 行被忽略） |
| S4 | 隔离启动 + `healthcheck.sh` | **通过**（3197 启动、HTTP 401 ok；错误端口/未安装 unit 返回非 0） |
| S5 | `backup.sh` 归档/校验/权限/排除 node_modules | **通过**（tar 600 + sha 600 + 校验成功；生产 home 拒绝 exit 2） |
| S6 | 恢复流程（§8.2 / restore.sh）与恢复后启动 | **首次失败（F5）→ 修复后通过**：runbook 补 `tools/dsh plugin --profile mattermost-prod install` + 严格校验；restore.sh 普通/--offline 均 OK；恢复 home 启动+healthcheck ok；prepare-profile 重建路径通过 |
| S7 | systemd / logrotate 模板、未安装服务 | **通过**（systemd-analyze --user exit 0；未安装任何 unit；无 PrivateTmp；logrotate -d exit 0） |
| S8 | L4 trial 工程 / L6 审计 / 密钥与生产边界 | **通过**（3 个 trial 仍在；审计 exporter 已验证；密钥扫描 0；生产服务 active、生产目录未建） |

**结论**：t18 硬化与 t19 shadow/runbook/deploy 模板在隔离环境均可用，未触碰生产；F5（中）已修复并复测通过。剩余为已知风险/待办（§7），无阻塞项。

## 1. 基线（HEAD 7908673）

```bash
cd /home/industai/workspace/dept-platform
git log --oneline -3
# 7908673 docs: add production shadow deployment and cutover runbook
# 3e13cab fix: harden runtime lock, DSH_HOME guard and steer actor ambiguity
# 8f466ce docs: align DSH tool test counts and verification scope

cd dsh-mattermost && node --test
# tests 77 / pass 77 / fail 0

cd .. && python3 -m unittest discover -s tests -p 'test_dsh_tool_bridge.py'
# Ran 13 tests, OK
```

- 旧模块测试在 t15 已记录 9/9、7/7、5/5，本轮未改旧 `bot/` 文件（`git diff` 无输出）。
- `git status --short` 干净（t20 开始时）。

## 2. L2：steer 同 turn 歧义 fail-closed

### 2.1 仓库定向测试

```bash
cd dsh-mattermost && node --test test/identity.test.js test/device-tools.test.js
# 13 tests / 13 pass
```
覆盖：同 turn A/B 双方 update/trial（含 dry_run）unauthorized、bridge 零调用、turn 结束后新 turn 恢复授权；缺失 actor/子 agent/空白名单拒绝。

### 2.2 独立 harness（真实 `src/tools/identity.js`，verifier 自写，/tmp 已删）

构造 fake `ctx`（`im.sessions.get` 返回 hosted 记录；`im.sessions.trigger` 一旦调用即计数并抛错），注入真实 `createIdentityTracker(ctx)`：

- followup：A turn1 claim 后 `resolveActor → alice`；B 仅入队未 claim 不影响；
- steer：B 在同一 turn1 claim → `active.ambiguous=true`，`resolveActor → undefined`（A/B 均拒绝）；同 turn 内 A 再 claim 不清除；
- `session/event turn/end(turn1)` 后清除；无新 claim 时 `resolveActor → undefined`；新 turn B claim → bob；旧 turn 的 `turn/end` 不会误清当前 turn；
- 跨 turn followup B→A 正常切换；`writeUsers` 精确匹配、空数组全拒绝；
- 子 agent session/伪造 header（正文内 `<im-trigger>` 非前缀）fail-closed；`sessions.trigger` 调用次数 = 0。

输出：`L2 independent harness: PASS (...)`，exit 0。实现与 t18 说明一致：默认 `delivery: followup` 不受影响；steer 只会在出现第二个不同用户 claim 后把当前 turn 置为歧义并全部拒绝。

## 3. L1：tools/dsh 生产 DSH_HOME 防护

手工命令（均未设置 `DSH_ALLOW_PRODUCTION_HOME`；`--profile __x__ --dump-config`）：

| 输入 DSH_HOME | 退出码 | 结果 |
|---|---|---|
| `/home/industai/.dsh` | 2 | `refusing production DSH_HOME (resolved to /home/industai/.dsh...)` |
| `/home/industai/.dsh/` | 2 | 同上 |
| `/home/industai/./.dsh` | 2 | 同上 |
| `/home/industai/workspace/../.dsh` | 2 | 同上 |
| 相对 `./.dsh`（cwd=/home/industai） | 2 | 同上（input: ./.dsh） |
| 符号链接 `/tmp/dsh-l1-link -> /home/industai/.dsh` | 2 | 同上（input: /tmp/dsh-l1-link） |
| `DSH_ALLOW_PRODUCTION_HOME=0` + 生产 home | 2 | 拒绝 |
| `DSH_HOME=/home/industai/.dsh tools/dsh --version` | 0 | 输出 `0.3.0-rc.4` |
| 隔离目录 `/tmp/dsh-l1-ok`（带尾斜杠） | 1（缺 profile，非 guard） | 未出现 refusing 消息，不误拒 |
| `DSH_NODE_VERSION=20.0.0 DSH_CLI_VERSION=9.9.9 tools/dsh --version` | 0 | 仍输出 `0.3.0-rc.4`（忽略覆盖） |

- `DSH_NODE_VERSION=20.0.0 tools/setup-dsh-runtime.sh` → exit 1，`version overrides are disabled...`。
- 临时符号链接 `/tmp/dsh-l1-link`、`/tmp/dsh-l1-ok` 已清理。

## 4. L3：runtime lock 与可复现安装

- pinned Node 24.22.3 下：`node tools/check-dsh-runtime.mjs` →
  `runtime check: ok — Node v24.22.3, DSH 0.3.0-rc.4, 14 key packages match tools/runtime.lock.json`，npm lock sha256 `f247b98955be80d2ef5d4298cda6301fd37bc02b6ea406b4e7b801faa42dfc78`，exit 0。
- 手工核对：`tools/dsh-runtime/package-lock.json` sha256 与 `runtime.lock.json` 一致；`keyPackages=14`；npm lock 共 845 个 packages；`tools/dsh-runtime/package.json` 顶层依赖为 `@deepseek-ai/dsh`/`@deepseek-ai/dsh-im-bundle` 0.3.0-rc.4。
- 负例：把临时 lock 中 `@deepseek-ai/dsh` 的 integrity 改为 `sha512-AAAA` 后 `node tools/check-dsh-runtime.mjs --lock /tmp/bad-runtime.lock.json` → exit 1，`runtime lock integrity mismatch for @deepseek-ai/dsh`。
- 既有 root：`tools/setup-dsh-runtime.sh` 幂等成功（`already installed and lock-verified`）。
- 干净 root：`DSH_RUNTIME_ROOT=/tmp/dsh-runtime-clean tools/setup-dsh-runtime.sh`（复用 `downloads` 缓存 tarball 与 `npm-cache`）→ exit 0，从 `npm ci` 安装完整树并生成 `runtime.json`；`DSH_RUNTIME_ROOT=/tmp/dsh-runtime-clean DSH_HOME=/tmp/dsh-clean-home tools/dsh --version` → `0.3.0-rc.4`；临时 root/home 已删除。
- 观察项（非阻塞）：`npm ci` 输出 install-scripts 未批准警告（`protobufjs`、`koffi`、`node-pty`）；`node-pty` 的 linux-x64 prebuild 存在；runbook §2.1 已记录当前 PoC 不使用 shell/pty，若生产启用需单独审查。

## 5. Shadow 方案隔离验证（t19 模板）

> 全部在 `/tmp/dsh-mm-t20` 隔离 home 与仓库脚本上执行；**未**安装/启动 systemd unit、**未**创建 Mattermost bot、**未**停止/修改生产 `dept-superagent.service`、**未**写模型。  
> `prepare-profile.sh` 使用真实 `HOME` 运行（它按设计会创建 `~/.config/dsh-mattermost` 700 目录；本次验证前该目录不存在，验证结束后已清理为空的目录）。注：若把 `HOME` 改到临时目录，DSH `plugin add` 会因 corepack/pnpm 缓存缺失失败（环境适配问题，不是脚本逻辑问题）。

### 5.1 `prepare-profile.sh`（隔离 home）

```bash
DSH_RUNTIME_ROOT=~/.local/share/dsh-runtime \
  deploy/dsh-mattermost/scripts/prepare-profile.sh --home /tmp/dsh-mm-t20/home
# exit 0；stderr 0 字节
```
- 创建（mode 700）：`/tmp/dsh-mm-t20/home`、`workspace`、`workspace/outbox`、`logs`、`tmp`、`backups`、`~/.config/dsh-mattermost`。
- profile `mattermost-prod`：bundles 顺序 `dsh-base` → `dsh-web-app` → `dsh-im-bundle` → `@local/dsh-mattermost`（package.json 核对）；`--dump-config` 通过；脚本提示把 `profile/cordis.patch.yml` 模板合并到实际 patch（模板写入 `cordis.patch.yml.prod-template`）。
- 未安装/启动任何 service、未创建 bot、未写密钥。

### 5.2 合并审计 patch 与组合校验

```bash
cp deploy/dsh-mattermost/profile/cordis.patch.yml /tmp/dsh-mm-t20/home/profiles/mattermost-prod/cordis.patch.yml
# 载入 /tmp/dsh-mm-t20/config/runtime.env（600；SUPERAGENT_WRITE_USERS 为空；含哨兵 DEEPSEEK_API_KEY）
DSH_HOME=/tmp/dsh-mm-t20/home tools/dsh --profile mattermost-prod --dump-config
```
- exit 0；**1564 行**；stderr 0；含 `im-http/im-core/im/im-connector/im-connector-mattermost/mattermost-router/preset-mattermost/mc-business-tools/audit-exporter`。
- `audit-exporter` 行解析为 `name: file:///home/industai/workspace/dept-platform/deploy/dsh-mattermost/audit/audit-exporter.mjs`，`file: !!js process.env.DSH_MATTERMOST_AUDIT_LOG ?? ...`；路径指向临时 logs。
- 未覆盖 bundle 行（outboxDir 仍读 `DSH_MATTERMOST_OUTBOX`）。

### 5.3 `env-check.sh`（不泄漏密钥）

- 正例（env 600/目录 700；临时 runtime.env 含 `DEEPSEEK_API_KEY=<测试哨兵值>`）：
  - `env-check.sh --env-file ... --home /tmp/dsh-mm-t20/home` → **exit 0**，全部 `[ok]`，`SUPERAGENT_WRITE_USERS` 空 → `[warn] ... all deploy_1 write/trial tools will be denied`（shadow 预期）。
  - 输出/错误中 `T20-SENTINEL` 命中 **0**；仅打印 `DEEPSEEK_API_KEY is set (redacted)`；未打印 token/SSH key/token 值。
  - `--network` → exit 0，`deploy_1 HTTP base is reachable`（只读 GET）。
- 负例：env 文件 mode 644 → exit 1（`has mode 644; expected 600`）；`--home /home/industai/.dsh` → exit 1（`resolves to the production desktop home`）；负例输出仍无 sentinel。
- `bash -n` 全部 deploy/tools shell 脚本通过（`shellcheck` 未安装）。

### 5.4 `audit-exporter.mjs`（L6）

独立 harness 直接加载 `deploy/dsh-mattermost/audit/audit-exporter.mjs` 的 `apply(ctx,{file})`，喂入 7 条日志（普通行、含 `MATTERMOST_BOT_TOKEN=SUPER-SECRET-TOKEN` 的非审计行、审计前缀出现在中间的行、3 条 `[business-tools] deploy_1 write ...`、普通行）：

- 仅 3 条审计前缀行落盘；JSONL 每行含 `{ts,type,logger,line}`，`logger=business-tools`；无关/含 secret 行被忽略。
- 文件 mode **600**，目录 mode **700**（由 exporter 创建）。
- 写失败（父路径是普通文件）不抛异常，只写 stderr（`cannot create log directory` / `write failed`），不影响调用方。
- 说明：真实的 `[business-tools] deploy_1 write` 生成在 t15 已用仅验证 logger exporter 验证过（user id/outcome/dry_run/changed/reason）；本轮在隔离环境不创建 bot，未产生新的真实写审计事件；exporter 模板本身已验证通过。runbook §9 明确切流前需挂载并做一次 shadow/拒绝审计落盘实测。

### 5.5 隔离启动 + healthcheck

```bash
# 载入 runtime.env；DSH_HOME=/tmp/dsh-mm-t20/home；DSH_RUNTIME_ROOT=~/.local/share/dsh-runtime；TMPDIR=/tmp/dsh-mm-t20/tmp
tools/dsh --profile mattermost-prod --no-open --host 127.0.0.1 --port 3197
# stdout: dsh web: http://127.0.0.1:3197/?token=<redacted>；stderr 为空（日志仅 1 行 web URL）
DSH_MATTERMOST_SKIP_SYSTEMD=1 deploy/dsh-mattermost/scripts/healthcheck.sh --port 3197
# healthcheck: ok (unit=dsh-mattermost.service port=3197 http=401)   exit 0
healthcheck.sh --port 3198        # exit 1（FAILED http=000）
healthcheck.sh --port 3197        # 未安装 unit → exit 1（unit is not active，符合预期）
ss -ltnp | grep 3197              # LISTEN 127.0.0.1:3197
```
- 日志中无 `T20-SENTINEL`；未创建 bot 记录（无 Mattermost 连接，符合 shadow 未配置 bot 的状态）。
- audit.jsonl 在无审计事件时不会预先创建（exporter 仅在匹配行写入时创建）；符合实现。

### 5.6 备份与恢复

**备份（通过）**：DSH 停止后执行
```bash
deploy/dsh-mattermost/scripts/backup.sh --home /tmp/dsh-mm-t20/home --backup-dir /tmp/dsh-mm-t20/backup-test
# -> dsh-mattermost-home-20261221-214559.tar.gz (14932 B, mode 600) + .sha256 (mode 600)
(cd /tmp/dsh-mm-t20/backup-test && sha256sum -c dsh-mattermost-home-*.tar.gz.sha256)  # 成功
```
- 归档包含 `./.credentials.yaml`、`profiles/mattermost-prod/{package.json,cordis.yml,cordis.patch.yml,pnpm-lock.yaml,...}`、`storages/`、`.anonymous-user-id`；**不包含**任何 `node_modules`（0 条）。
- 对生产 `--home /home/industai/.dsh` 执行 backup → **exit 2** 拒绝。

**恢复（F5，首次失败）**：按 runbook §8.2 步骤 2–4 还原到新 home 后，直接
```bash
DSH_HOME=/tmp/dsh-mm-t20/home tools/dsh --profile mattermost-prod --dump-config
# exit 0，但 stderr: dsh: skipping profile bundle "@local/dsh-mattermost": ...
#    only 1468 lines; mattermost-router/preset-mattermost/mattermost-* rows missing
```
→ 因备份有意排除 `profiles/*/node_modules`，文档的恢复步骤没有重建依赖，会静默失去 Mattermost 插件（仅依赖 exit code 会误判成功）。

**已验证修复命令**：
```bash
DSH_HOME=/tmp/dsh-mm-t20/home tools/dsh plugin --profile mattermost-prod install
# exit 0 (1.4s)；从 pnpm-lock 重建 node_modules
DSH_HOME=/tmp/dsh-mm-t20/home tools/dsh --profile mattermost-prod --dump-config
# exit 0；1564 行；stderr 0；含 mattermost-router
```
- 恢复 home 随后在 `127.0.0.1:3198` 启动成功（web URL 打印），`healthcheck.sh --port 3198` → `ok (http=401)`；已停止。
- 已在 F5 中请 dsh-architect 更新 runbook §8.2 步骤 4（补 `tools/dsh plugin --profile mattermost-prod install`，并要求检查 stderr 与关键行，不只看 exit 0）。

**F5 修复后复测（t22 / commit 35b1e31，通过）**：
- runbook §8.2 已补 `tools/dsh plugin --profile mattermost-prod install` + 严格校验（exit 0 + stderr 为空 + 5 个关键行）；§11.5 新增恢复/回滚前清单，§6.5 回滚步骤同步；`backup.sh` 输出恢复提示；`prepare-profile.sh` 在 profile 缺 node_modules 时自动 install 且把 dump stderr 视为失败。
- 新增 `deploy/dsh-mattermost/scripts/restore.sh`（隔离 staging：校验 `.sha256`→解压到空目标→`plugin install`→严格 dump 校验；拒绝非空目标与生产 desktop home；不启停服务）。
- **restore.sh**：`--backup <旧备份> --target /tmp/dsh-mm-t20/restore-new --offline` → exit 0（pnpm `install --offline`，1.4s，复用 119 包），`dump rows=245`，stderr 空；不带 `--offline` 同样 exit 0（`restore-plain`）。
- **负例**：目标非空 → exit 2（`target must be absent or empty`）；目标 `/home/industai/.dsh` → exit 2（`refusing to restore into the production desktop DSH_HOME`）；备份不存在 → exit 1。
- **恢复后启动**：`DSH_HOME=/tmp/dsh-mm-t20/restore-new ... --port 3199` 启动成功、stderr 空；`healthcheck.sh --port 3199` → `ok (http=401)`；已停止。
- **prepare-profile 重建路径**：对“已有 profile 但缺 node_modules”的同深度 home 跑 `prepare-profile.sh --home ...` → 自动 `installing from pnpm-lock.yaml...`，随后 `profile=mattermost-prod verified (--dump-config ok)`，exit 0，node_modules 重建（`@local/dsh-mattermost` symlink 解析正确）。
- `backup.sh` 复跑输出恢复提示（`profiles/*/node_modules is NOT in this archive...`）。
- 最终 HEAD 单测再跑：`node --test` 77/77 pass；`bash -n restore.sh` 通过。

### 5.7 systemd / logrotate / 未安装服务

- `systemd-analyze --user verify deploy/dsh-mattermost/systemd/dsh-mattermost.service dsh-mattermost-healthcheck.service dsh-mattermost-healthcheck.timer` → **exit 0**。
- 主 unit 含 `EnvironmentFile=%h/.config/dsh-mattermost/runtime.env`、`ExecStart=%h/workspace/dept-platform/tools/dsh --profile mattermost-prod --no-open --host 127.0.0.1 --port 3090`、`Restart=on-failure`、`TimeoutStopSec=60`、`UMask=0077`、`NoNewPrivileges=true`、`StandardOutput=journal`；**无** `PrivateTmp=true`（仅注释说明）。ExecutionStart 无密钥/令牌字面值。
- `~/.config/systemd/user/` 中无 `dsh-mattermost*` unit（**未安装**）；`dept-superagent.service` 在所有操作前后均 `active`（未停止/修改）。
- `logrotate -d`（复制模板并把路径替换到临时日志）exit 0；解析出 `after 1 days (90 rotations)` / copytruncate 配置（state file `/var/lib/logrotate/status` 权限警告属非 root 运行预期）。
- 生产状态目录 `/home/industai/.local/share/dsh-mattermost` 不存在；`~/.dsh`/desktop profile 未改；验证结束已删除本次 prepare-profile 创建的空 `~/.config/dsh-mattermost` 目录。

### 5.8 L4 trial 工程与 L6 审计结论

- 只读 GET `http://172.20.23.212:6510/api/measurement/v1/measurement-projects` → 20 个工程，三个 trial 工程 `258459f3-44d2-40f4-9b30-4e975cf55657`、`d35bef66-cd95-4d25-b87a-9345b11b4a02`、`2d4bb8fa-da80-457c-b424-17ef62b288a2` 均在；本轮未发任何 DELETE/PUT/POST，未删除任何模型/工程。
- 接受 runbook §7 结论：当前设备 API 无 measurement project DELETE/archive 路由（t19 以不存在 UUID 的 DELETE 405 + 源码核对），唯一模型 DELETE 路由禁止使用；三条 trial 工程保留并记录，后续由服务 Owner 决策。
- L6：runbook 明确默认 DSH logger 无持久 sink，生产切流前必须挂载 `audit-exporter` 并实测；本次验证了 exporter 模块过滤/权限/JSONL/失败语义 + profile 中挂载行可加载。真实写审计事件在 t15 已有证据；shadow 环境未创建 bot，未重复产生。

### 5.9 密钥/边界扫描

对 `deploy/`、`docs/`、`tools/`、`dsh-mattermost/`、`bot/`（排除 `.git`/`node_modules`/`__pycache__`）扫描生产 `MATTERMOST_BOT_TOKEN`、`.llm.env` API key、`~/.dsh/.credentials.yaml` refs 值：**0 命中**；`deploy/` 中唯一 env 文件是 `runtime.env.example`（无实际秘密）。仓库内无填好的 runtime.env、无 `.credentials.yaml`、无 bot token 文件。

## 6. 发现（F5，待修订复测）

### F5（中，**已修复并通过复测**）：runbook §8.2 恢复步骤缺少 profile node_modules 重建，恢复后静默丢失 Mattermost 插件

- **现象**：`backup.sh` 排除 `profiles/*/node_modules`；按 runbook §8.2 还原后执行步骤 4 的 `tools/dsh --profile mattermost-prod --dump-config` 返回 **exit 0**，但 stderr 输出 `skipping profile bundle "@local/dsh-mattermost" ... cannot resolve profile bundle`，dump 仅 1468 行，缺少 `mattermost-router`/`preset-mattermost`/`im-connector-mattermost` 等行。恢复后的服务不会加载 Mattermost 插件，且按文档只看 exit 0 时会误判恢复成功。
- **修复（已验证）**：在 §8.2 步骤 4 增加
  `DSH_HOME=... tools/dsh plugin --profile mattermost-prod install`（从备份中的 `pnpm-lock.yaml` 重建 node_modules，exit 0/约 1.4s，需可用的 pnpm store 或网络），随后 `--dump-config` 应检查 **stderr 为空且含关键行**（而不是只看 exit 0）。补后恢复 home 启动 + healthcheck 均通过。
- **状态**：t22 已修复并提交 `35b1e31`（runbook + restore.sh + backup/prepare-profile 提示与严格校验）；verifier 已复测通过（见 §5.6 复测段）。

## 7. 剩余风险/观察项

1. ~~F5 文档修订~~ — 已由 `35b1e31` 修复并复测通过。
2. **审计 live E2E**：生产投用前在 shadow/首次切流后按 runbook §9 用一次拒绝/成功写触发真实 `audit.jsonl` 落盘（模板已验证，真实事件在 t15 用测试 exporter 验证过）。
3. **npm install-scripts 警告**：`protobufjs`/`koffi`/`node-pty` 安装脚本未批准（runbook §2.1 记录）；当前 PoC 未使用 shell/pty，若未来启用终端/本地 pty 功能需审查并批准。
4. **prepare-profile 共享配置目录**：即使 `--home` 指向 shadow/temp，也会创建 `$HOME/.config/dsh-mattermost`（700）；若同时准备生产/shadow，operator 需知悉该目录为两者共享路径（当前仅空目录）；建议 runbook 说明或 shadow 使用独立 `HOME`/手工指定 env 文件。
5. **恢复依赖 pnpm store**：重建 profile node_modules 依赖本机 pnpm store 或网络；全新主机恢复需先确保 pnpm 可用（`tools/setup-dsh-runtime.sh` 的 Node 24 自带核心包/现有 pnpm store）。建议 runbook 补充离线/新主机恢复注意。
6. **systemd unit 路径硬编码**：unit 与 profile/cordis.patch.yml 使用 `/home/industai/workspace/dept-platform` 绝对路径（runbook 已注明 checkout 移动需同步修改）；如换目录需重新核对 `systemd-analyze`。
7. **L4**：三条 trial 工程仍留在设备（已接受，无删除 API）；未清任何模型/工程。
8. **未执行**：真实 shadow bot/频道创建与新旧回答对比（t20 范围外；runbook §6.2 已给步骤）；未安装/启动 systemd unit；未切流。

## 8. 结论

**t20 验证通过（最终 HEAD `35b1e31`）。**

- t18 硬化：L2 steer 同 turn A/B 歧义 fail-closed、默认 followup 正常（独立 harness + 13/13 定向测试）；L1 生产 `DSH_HOME` realpath 多形态拒绝、--version/隔离 home 正常；L3 runtime lock 一致、篡改负例拒绝、干净 runtime root 从锁可复现安装并输出 0.3.0-rc.4。
- t19 shadow 模板：`prepare-profile.sh`、profile 组合 + audit-exporter 挂载（dump 1564 行/stderr 0）、`env-check.sh`（正/负例、无密钥泄漏）、`audit-exporter`（过滤/600/700/失败不抛）、隔离启动与 healthcheck、`backup.sh`（600+sha、排除 node_modules、拒绝生产 home）、`systemd-analyze --user verify`、logrotate 解析、L4 只读三项仍在、密钥扫描 0；全程未安装/启动生产服务、未创建 bot、未切流、未写模型。
- F5 修复后：runbook §8.2/§6.5/§11.5 + `restore.sh` + `prepare-profile.sh` 重建路径 + `backup.sh` 提示通过独立复测（restore 普通/--offline、负例、恢复 home 启动与 healthcheck、dump 严格校验）。
- 生产边界：`dept-superagent.service` 全程 active；无 `dsh-mattermost` unit 安装；无生产 `/home/industai/.local/share/dsh-mattermost` 状态目录；验证创建的 `~/.config/dsh-mattermost` 空目录与 `/tmp/dsh-mm-t20` 已清理；`git status` 仅本验证文档未跟踪。
- 待决/非阻塞：真实 shadow bot/频道与新旧回答对比（按 runbook §6.2 执行）；审计 live E2E 切流前做一次；npm install-scripts 警告（已记录）；L4 trial 工程保留（无删除 API）；恢复依赖 pnpm store/网络（runbook 已说明 --offline 约束）。
