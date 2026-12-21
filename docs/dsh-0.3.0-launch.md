# DSH 0.3.0-rc.2 实际启动/装载路径（t6，历史文档）

> **历史文档说明（t11 导入 + t12 更新）**：本文记录 PoC 阶段（DSH 0.3.0-rc.2，桌面 AppImage 挂载 + 历史包装器 `$DSH030`）的启动路径。包装器 `dsh030` 位于原 PoC 工作区，**不在 dept-platform 仓库**；本文以 `DSH030=/path/to/legacy-dsh030` 表示它。**当前验收运行时已切换为官方 `@deepseek-ai/dsh@0.3.0-rc.4` + 固定 Node.js v24.22.3，见 [`dsh-runtime-rc4.md`](dsh-runtime-rc4.md)；本分支 `package.json` 的 peerDependencies 已更新为 rc.4。** 生产和新分支不要依赖 AppImage 挂载点或 `/tmp` 运行时。

> 结论先行：**不需要安装 npm 版 0.3.0-rc.2 CLI，也不需要改动 desktop profile**。桌面 AppImage（当前挂载于 `/tmp/.mount_DSH-NEpCoMOg`）内的 `dsh-desktop-next` 支持 Electron Node 模式；以 `ELECTRON_RUN_AS_NODE=1` 调用 `app.asar/lib/desktop-cli.js` 即可运行打包的 **DSH 0.3.0-rc.2 CLI**（与桌面自带 `dsh` 终端 shim 走同一入口）。配合独立 `DSH_HOME`，已验证 `dsh-base` + `dsh-web-app` + `dsh-im-bundle` 组合、`--dump-config`、本地 bundle 装载和 Web 启动。

---

## 1. 可复制命令（推荐包装脚本）

已验证的包装脚本（历史）：`$DSH030`（即 PoC 工作区的 `dsh030`，不覆盖调用方 `DSH_HOME`，默认使用 `/tmp/dsh-mm-poc/home`，可用 `DSH030_HOME` 指定）。

```bash
# 版本必须是 0.3.0-rc.2
"$DSH030" --version
# => 0.3.0-rc.2

# 使用独立 DSH_HOME 的 profile 检查组合（不会改 /home/industai/.dsh）
DSH030_HOME=/tmp/dsh-mm-poc/home \
  "$DSH030" --profile mattermost-poc --dump-config \
  | grep -nE "id: (im-http|im-core|im-markdown|im$|im-session-commands|im-connector)$"
```

脚本内容等价于：

```bash
APPDIR="${DSH030_APPDIR:-/tmp/.mount_DSH-NEpCoMOg}"
DSH_HOME="${DSH030_HOME:-/tmp/dsh-mm-poc/home}"
ELECTRON_RUN_AS_NODE=1 DSH_HOME="$DSH_HOME" \
  "$APPDIR/dsh-desktop-next" --expose-internals \
  "$APPDIR/resources/app.asar/lib/desktop-cli.js" "$@"
```

注意：

- 必须设置 `ELECTRON_RUN_AS_NODE=1` 并以 `desktop-cli.js` 为入口；直接执行 `dsh-desktop-next dsh ...` 会走 Electron 主进程的 data-directory/profile 选择逻辑，可能使用生产 `~/.dsh`。`$DSH030` 已规避这一点。
- 不需要 `--no-sandbox`（Node 模式不启动 Chromium）。如果继承了 `DSH_DESKTOP_DEFAULT_PROFILE`，脚本已 `unset`；建议也不要从生产 webserver 环境继承 `DSH_HOME`（脚本强制以 `DSH030_HOME` 为准）。
- 若 AppImage 挂载点变化，设置 `DSH030_APPDIR=/新挂载路径`；`resources/app.asar` 必须存在（`desktop-cli.js` 通过 Electron 的 asar 支持读取）。
- `--version` 实测输出 `0.3.0-rc.2`。PATH 中的 `~/.npm-global/bin/dsh` 仍是 0.1.5-rc.1，**PoC 不要使用它**。

---

## 2. 独立 profile 与组合配置

当前已建好的最小 profile：

```
/tmp/dsh-mm-poc/home/
  profiles/mattermost-poc/
    package.json
    cordis.patch.yml
    cordis.yml           # 由初始化生成（[]）
  .anonymous-user-id
  .credentials.yaml
  storages/
```

`package.json`：

```json
{
  "name": "dsh-profile-mattermost-poc",
  "private": true,
  "dependencies": {},
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "@deepseek-ai/dsh-im-bundle"
      ]
    }
  }
}
```

说明：`dsh-base`、`dsh-web-app`、`dsh-im-bundle` 都随桌面安装的 `app.asar` 内置，**无需在 profile 的 `node_modules` 里安装**；CLI 的 bundle 解析规则是“先 dsh 安装目录，再 profile 的 node_modules”。`@local/dsh-mattermost` 这类本地 bundle 放 profile 的 `node_modules`（或通过 `dsh plugin add link:`）即可。

### 2.1 从 shipped 模板初始化（已验证）

```bash
mkdir -p /tmp/dsh-mm-poc/home
DSH030_HOME=/tmp/dsh-mm-poc/home \
  "$DSH030" \
  --profile mattermost-poc2 --from-default-profile web --dump-config >/dev/null
```

会生成 `profiles/mattermost-poc2/{package.json,cordis.patch.yml,cordis.yml,pnpm-workspace.yaml}`，其中 bundles 为 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`；之后手动把 `@deepseek-ai/dsh-im-bundle` 加入 `dsh.profile.bundles`，或用下一节命令安装。

### 2.2 安装 IM bundle 与本地 PoC bundle（已验证）

```bash
# 1) 从 registry 添加 dsh-im-bundle@0.3.0-rc.2（实测可用，pnpm 走桌面内置版本）
DSH030_HOME=/tmp/dsh-mm-poc/home \
  "$DSH030" \
  plugin --profile mattermost-poc2 add @deepseek-ai/dsh-im-bundle@0.3.0-rc.2

# 2) 添加本地 PoC bundle（等 mattermost-engineer 产出目录后）
DSH030_HOME=/tmp/dsh-mm-poc/home \
  "$DSH030" \
  plugin --profile mattermost-poc2 add link:/home/industai/workspace/dept-platform/dsh-mattermost
```

- `dsh plugin add` 会同时写入 `package.json` 的 `dependencies` 和 `dsh.profile.bundles`（实测把 `@deepseek-ai/dsh-im-bundle` 追加到 bundles 末尾）。
- **顺序**：`dsh-im-bundle` 必须在本地 Mattermost bundle 之前（本地 bundle patch 若覆盖/依赖 im 行，需要后应用）。用 `dsh plugin add` 时先加 im-bundle，再加本地 bundle；或直接编辑 `package.json` 的 `bundles` 顺序为：
  ```json
  ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@deepseek-ai/dsh-im-bundle", "@local/dsh-mattermost"]
  ```
- 若不希望走 pnpm/网络：本地 bundle 也可以直接把目录（或 symlink）放到 `profiles/<name>/node_modules/@local/dsh-mattermost`，再把 `@local/dsh-mattermost` 写进 `dsh.profile.bundles`（已实测 symlink + dump-config 可解析）。

### 2.3 组合验证（已验证的实际输出）

```bash
DSH030_HOME=/tmp/dsh-mm-poc/home \
  "$DSH030" --profile mattermost-poc --dump-config \
  > /tmp/dsh-mm-poc/dump-config.out 2> /tmp/dsh-mm-poc/dump-config.err
echo $?                                  # 0
wc -l /tmp/dsh-mm-poc/dump-config.out    # 1452
wc -c /tmp/dsh-mm-poc/dump-config.err    # 0（无 stderr 警告）
grep -nE "id: (im-http|im-core|im-markdown|im$|im-session-commands|im-connector|im-connector-ui|im-connector-lark|im-connector-qq)" \
  /tmp/dsh-mm-poc/dump-config.out
```

实际输出包含（行号为当时结果）：

```
1421:- id: im-http
1427:- id: im-core
1431:- id: im-markdown
1433:- id: im
1437:- id: im-session-commands
1439:- id: im-connector
1443:- id: im-connector-ui
1445:- id: im-connector-lark
1449:- id: im-connector-qq
```

本地 bundle（测试用 `@local/dsh-mattermost`，含一个 probe 行）加入后 `--dump-config` 退出码 0，输出出现 `local-bundle-probe`，stderr 0 行，证明本地 bundle patch 已被加载。

### 2.4 实际启动 Web（已验证）

```bash
DSH030_HOME=/tmp/dsh-mm-poc/home \
  "$DSH030" \
  --profile mattermost-poc --no-open --port 0
```

实测 stdout：

```
dsh web: http://127.0.0.1:35203/?token=...
```

进程保持运行（测试用 `timeout` 在 25s 后终止）；stderr 为空。使用独立 `DSH_HOME` 与 `--port 0` 不会影响桌面 Web UI（127.0.0.1:46705）和生产 profile。

---

## 3. 建议的 PoC 启动步骤（给 engineer/verifier）

1. 选择独立 HOME，例如 `/tmp/dsh-mm-poc/home`（或 verifier 自己的 `/tmp/dsh-mm-verify/dsh-home`），**不要**使用 `/home/industai/.dsh`。
2. 初始化 profile（二选一）：
   - 用 `$DSH030 --profile mattermost-poc --from-default-profile web --dump-config` 创建；
   - 或手动建 `profiles/mattermost-poc/package.json` + `cordis.patch.yml: []`。
3. 在 `dsh.profile.bundles` 里加入 `@deepseek-ai/dsh-im-bundle` 和 `@local/dsh-mattermost`（顺序：im-bundle 在前）；也可用 `$DSH030 plugin --profile mattermost-poc add ...`。
4. `$DSH030 --profile mattermost-poc --dump-config` 确认 `im-http`/`im-core`/`im-markdown`/`im`/`im-session-commands`/`im-connector` 行存在且无 skipped bundle 警告。
5. 按设计文档在 profile 的 `cordis.patch.yml` 覆盖 `mattermost-router` 的 provider/model/cwd/outbox 等；启动：
   ```bash
   DSH030_HOME=/tmp/dsh-mm-poc/home $DSH030 --profile mattermost-poc --no-open --port 0
   ```
   启动后从 stdout 的 `dsh web: http://127.0.0.1:<port>/?token=...` 打开 Bots 页面创建 Mattermost bot，或由测试 fixture 通过 `ctx.imConnector.create` 创建。
6. 模型凭据：独立 `DSH_HOME/.credentials.yaml` 是空的；需要在 Bots/Models 页面或 profile 配置中提供可用 provider/model 路由，或把所需 API key 环境变量注入该进程（注意 `$DSH030` 保留调用方环境变量，只有 `DSH_HOME` 被强制到 `DSH030_HOME`）。

---

## 4. 已验证项与证据

| 项 | 命令/方法 | 实际结果 |
|---|---|---|
| 0.3.0 CLI 可执行 | `$DSH030 --version` | `0.3.0-rc.2`，exit 0 |
| app.asar 内 dsh 包版本 | 读取 `app.asar/node_modules/@deepseek-ai/dsh/package.json` | `0.3.0-rc.2`；`bin: lib/bin.js` |
| 桌面 app 版本 | `app.asar/package.json` | `2.0.28-next` |
| 运行时 node | `resources/runtime/.../runtime.json` | node `24.22.3`、pnpm `11.28.5`；另自带 `dependencies/node/bin/node` |
| 独立 profile 建模板 | `--profile mattermost-poc2 --from-default-profile web --dump-config` | exit 0，生成 4 个文件 |
| 独立 profile 组合 | `--profile mattermost-poc --dump-config` | exit 0，1452 行，含 9 个 im 行，stderr 空 |
| 本地 bundle | profile `node_modules/@local/dsh-mattermost` symlink + bundles 加入 | dump 出现 probe 行，exit 0 |
| 安装 bundle | `plugin --profile mattermost-poc2 add link:...` / `add @deepseek-ai/dsh-im-bundle@0.3.0-rc.2` | exit 0，写入 dependencies 与 bundles |
| Web 启动 | `--profile mattermost-poc --no-open --port 0` | 打印 `dsh web: http://127.0.0.1:35203/?token=...`，无 stderr |

相关临时文件：`/tmp/dsh-mm-poc/`（独立 home、dump 输出、日志；不含生产凭据）。验证/使用后可保留供复现。

---

## 5. 已知阻碍/注意事项

1. **PATH 中的 `dsh` 仍是 0.1.5-rc.1**：直接运行 `dsh` 会得到旧版本/旧 API；必须使用 `$DSH030` 或上面的 Electron Node 模式命令。
2. **AppImage 挂载点依赖**：`/tmp/.mount_DSH-NEpCoMOg` 随桌面应用运行存在。如果重启桌面后挂载路径变化，用 `APPDIR=$(dirname $(readlink -f "$APPIMAGE"))` 或重新确认挂载目录并设置 `DSH030_APPDIR`。打包的 `dsh` 依赖该挂载继续存在（进程运行期间）。
3. **`--dump-config` 只能证明组合/加载补丁，不等于插件运行成功**：真正 `apply()`/schema 错误、bot WS 连接、模型调用需要启动 Web 后验证。`--dump-config-schema` 会导入插件模块，不要对不可信插件使用。
4. **profile 的 `node_modules` 与安装包优先级**：`@deepseek-ai/*` 优先从安装解析；如果 profile 自己安装了不同版本的同名包，可能被安装目录优先覆盖。本地 `@local/*` 包需在 profile `node_modules` 或 `link:` 可解析。
5. **Web 启动需要模型路由/凭据才能回答**：独立 `DSH_HOME` 不继承生产 `.credentials.yaml`。验证模型调用前需配置 provider/model 与 API key，或在启动环境中注入（不写入仓库）。
6. **单进程/单 `DSH_HOME`**：同一 `DSH_HOME` 不要同时跑两个实例；`$DSH030` 默认隔离到 `/tmp/dsh-mm-poc/home`，端口用 `--port 0` 避免与桌面 Web UI 冲突。
7. **`dsh plugin add` 顺序**：追加到 bundles 末尾；如果先加本地 bundle 再加 im-bundle，顺序会颠倒。可手动重排 `dsh.profile.bundles`（或先加 im-bundle）。
8. **没有改动生产 desktop profile**：本任务只读检查 desktop profile 配置，所有启动/dump 均使用 `/tmp/dsh-mm-poc/home`；`$DSH030` 强制 `DSH_HOME`，防止误用 `/home/industai/.dsh`。
