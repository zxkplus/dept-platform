# DSH 0.3.0-rc.4 官方运行时（t12）

> 结论：PoC 验收运行时已从桌面 AppImage 的 `app.asar`（DSH 0.3.0-rc.2，`tools/dsh030`）切换到**官方 npm 发布包 `@deepseek-ai/dsh@0.3.0-rc.4` + 固定 Node.js v24.22.3**。
> 大二进制安装在仓库外（`$HOME/.local/share/dsh-runtime`），仓库只包含可复现的 setup/启动脚本与 profile 命令。生产 `dept-platform` bot 与生产 profile **未切换**。

## 1. 安装（可复现）

脚本：`tools/setup-dsh-runtime.sh`（默认安装根 `$HOME/.local/share/dsh-runtime`，可用 `DSH_RUNTIME_ROOT` 覆盖）。

```bash
cd /home/industai/workspace/dept-platform
tools/setup-dsh-runtime.sh
```

脚本执行：

1. 下载官方 `https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.xz`，用同目录 `SHASUMS256.txt` 校验 SHA-256（固定值 `4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb`），解压到 `$RUNTIME_ROOT/node-v24.22.3-linux-x64`。
2. 用该 Node 自带的 npm（11.19.1）把 `@deepseek-ai/dsh@0.3.0-rc.4` 和 `@deepseek-ai/dsh-im-bundle@0.3.0-rc.4` 安装到 `$RUNTIME_ROOT/dsh-0.3.0-rc.4`（隔离 `HOME`/npm cache 在 runtime 根下，不污染 `~/.npm`）。
3. 写 `$RUNTIME_ROOT/runtime.json` 记录 node/dsh/im-bundle 版本与路径；重复运行幂等，`--force` 重装。

实际安装结果（本机）：

```json
{
  "node": { "version": "v24.22.3" },
  "dsh": { "version": "0.3.0-rc.4" },
  "imBundle": { "version": "0.3.0-rc.4" },
  "engine": { "node": "^24.22.3 || >=26.13.1" }
}
```

> npm 11 会提示 4 个依赖的 install script 未在 allowScripts 中执行（`dsh-subprocess-local` postinstall、`koffi`、`node-pty`、`protobufjs`）。当前 PoC 不启用 bash/pty，Web 启动与 IM/工具运行正常；如果后续要启用 shell/terminal 工具，需要单独审查并批准这些 install scripts。

## 2. 启动脚本

`tools/dsh` 是固定版官方 CLI 的包装器：

```bash
# 版本（不读取 profile/存储）
tools/dsh --version          # => 0.3.0-rc.4

# 必须使用独立的 DSH_HOME；默认 /tmp/dsh-mm-rc4/home
export DSH_HOME=/tmp/dsh-mm-rc4/home
tools/dsh --profile mattermost-poc --dump-config
```

行为说明：

- 使用 `$DSH_RUNTIME_ROOT/node-v24.22.3-linux-x64/bin/node` 运行 `$DSH_RUNTIME_ROOT/dsh-0.3.0-rc.4/node_modules/@deepseek-ai/dsh/lib/bin.js`。
- `DSH_HOME` 未设置时默认 `/tmp/dsh-mm-rc4/home`；**拒绝** `/home/industai/.dsh`，除非显式 `DSH_ALLOW_PRODUCTION_HOME=1`（防止 PoC 误改生产 profile）。
- PATH 中的 `dsh` 是 0.1.5-rc.1，仍不可用；`tools/dsh030` 是历史 rc.2 wrappers，不再作为验收运行时。

## 3. 独立 profile 与验证记录

```bash
export DSH_HOME=/tmp/dsh-mm-rc4/home
mkdir -p "$DSH_HOME"
cd /home/industai/workspace/dept-platform

# 1) 从 shipped web 模板初始化
tools/dsh --profile mattermost-poc --from-default-profile web --dump-config >/dev/null

# 2) 先加 dsh-im-bundle 0.3.0-rc.4，再加本地 PoC 包（bundle 顺序很重要）
tools/dsh plugin --profile mattermost-poc add @deepseek-ai/dsh-im-bundle@0.3.0-rc.4
tools/dsh plugin --profile mattermost-poc add link:/home/industai/workspace/dept-platform/dsh-mattermost

# 3) 组合检查
tools/dsh --profile mattermost-poc --dump-config > /tmp/dsh-mm-rc4/dump.out 2> /tmp/dsh-mm-rc4/dump.err
grep -nE "id: (im-http|im-core|im-markdown|im$|im-session-commands|im-connector|im-connector-mattermost|mattermost-router|preset-mattermost)$" /tmp/dsh-mm-rc4/dump.out
```

本机实测：

| 项 | 结果 |
|---|---|
| `tools/dsh --version` | `0.3.0-rc.4`，exit 0 |
| profile 依赖 | `@deepseek-ai/dsh-im-bundle` 0.3.0-rc.4；bundles 顺序 `dsh-base`, `dsh-web-app`, `dsh-im-bundle`, `@local/dsh-mattermost` |
| `--dump-config` | exit 0；1516 行；stderr 0 行；包含 `im-http`/`im-core`/`im-markdown`/`im`/`im-session-commands`/`im-connector`/`im-connector-mattermost`/`mattermost-router`/`preset-mattermost` |
| 现有测试（rc.4 包） | `cd dsh-mattermost && node --test`（Node 24.22.3）→ **50 tests / 50 pass / 0 fail** |
| PoC Web 启动 | `DSH_HOME=/tmp/dsh-mm-rc4/home DEPT_KB_DIR=... tools/dsh --profile mattermost-poc --no-open --port 0` → 打印 `dsh web: http://127.0.0.1:37263/?token=...`，stderr 为空；25s 后由 timeout 终止 |
| 运行日志 | 无安装脚本/缺包导致的启动错误 |

`dsh-mattermost/node_modules` 现在指向官方运行时：

```bash
cd dsh-mattermost
node scripts/link-runtime.mjs   # 校验 rc.4 版本矩阵并 symlink 到 $DSH_RUNTIME_ROOT/dsh-0.3.0-rc.4/node_modules
# 或：npm run runtime:link
```

`package.json` 的 peerDependencies 已更新为 rc.4 依赖矩阵，并声明 `engines.node: ^24.22.3 || >=26.13.1`；`scripts/link-runtime.mjs` 不再解包 `app.asar`。

## 4. rc.4 相对 rc.2 的 API/依赖变化

版本矩阵（app.asar rc.2 → npm rc.4）：

| 包 | rc.2 | rc.4 |
|---|---|---|
| `@deepseek-ai/dsh-im` / `dsh-im-connector` / `dsh-im-session-commands` / `dsh-im-bundle` / `dsh-tools` / `dsh-base` / `dsh-web-app` | 0.3.0-rc.2 | 0.3.0-rc.4 |
| `@deepseek-ai/cordis` | 4.2.0 | 4.2.1 |
| `@deepseek-ai/cordis-plugin-http` | 1.6.1 | 1.6.2 |
| `@deepseek-ai/cordis-plugin-im-core` | 5.0.1 | 5.0.2 |
| `@deepseek-ai/cordis-plugin-im-markdown` | 4.0.1 | 4.0.2 |
| `@deepseek-ai/satori-element` | 4.0.1 | 4.0.2 |
| `@deepseek-ai/schemastery` | 3.20.0 | 3.20.1 |

源码级 diff（rc.2 app.asar vs rc.4 官方包）：

- **本次 PoC 依赖的源码全部一致**：`dsh-im`、`dsh-im-connector`、`dsh-im-session-commands`、`cordis-plugin-im-core`、`cordis-plugin-http`、`cordis-plugin-im-markdown`、`satori-element`、`dsh-tools`、`dsh-base`、`dsh-web-app` 的 `src/` 与 `cordis.patch.yml` 无差异；差异集中在各 `package.json` 的版本与依赖范围。
- 唯一看到源码变化的是 `cordis-plugin-im-adapter-lark` 的 `modes/{card-markdown,card,post,shared}.ts`（rc.4 增加 emphasis/CommonMark 边缘处理），与 Mattermost 适配器无关。
- `im`、`im/message`、`im/before-send`、`ctx.im.sessions`、`ctx.im.sources`、`ctx.im.send`、`im_*` 工具、`ImConnectorPlatform` 等接口签名在 rc.4 与 rc.2 相同；`tools` 的 `defineTool`、`exec.agent`、`output.schema` 接口相同。
- 因此 Mattermost 适配器/router/kb 工具无需因 rc.4 改接口；仅依赖版本与运行时切换。

### F1（`ctx.fetch(file:)` 405）在 rc.4 是否仍存在？

**仍然存在，现有绕过仍适用且仍然必要。** 证据：

- rc.4 `cordis-plugin-http/src/index.ts:204-207`：`Http.prototype.get` 仍以**小写** `method: 'get'` 调用 `this(url, { method, ... })`；`index.ts:255`/`:270` 的 `file:`/`data:` `http/fetch` 处理器仍检查 `init.method !== 'GET'`，不匹配返回 405。
- 独立复现（Node 24.22.3 + 官方 rc.4 包）：

```text
$ node f1-rc4.mjs
HttpError: Method Not Allowed
  at .../@deepseek-ai/cordis-plugin-http/lib/index.js:306:72
  symbol(cordis.http.config): { method: 'get', ... }
```

- `test/upload.integration.test.js` 在 rc.4 下仍 50/50 通过：它挂载真实 rc.4 `cordis-plugin-http`，断言 `uploadResource` 不调用 `ctx.fetch`、直接读取 `file:` 字节并完成 multipart 上传。
- 结论：**不要移除** `src/adapter/upload.js` 的自行读取逻辑（F1 绕过）；等上游修复 `cordis-plugin-http` 的 method 大小写后再评估回退。

## 5. 注意事项

1. `dsh-im-bundle@0.3.0-rc.4` 不在 `@deepseek-ai/dsh` 的依赖树中，但 `tools/setup-dsh-runtime.sh` 已把它装在同一 runtime 前缀；profile 的 `dsh.profile.bundles` 仍需显式加入它。
2. profile 的 `node_modules` 中会安装一份 `dsh-im-bundle`（pnpm），而 `@deepseek-ai/*` 基础包优先从 DSH 安装解析；两处版本应保持 0.3.0-rc.4。
3. 运行 `tools/dsh` 前显式设置隔离 `DSH_HOME`；同一 `DSH_HOME` 只能一个进程。
4. 模型凭据仍不随仓库分发；独立 `DSH_HOME` 需配置 provider/model 路由与 API key，否则只能验证到入库/会话层。
5. 脚本和文档不包含 token；`tools/setup-dsh-runtime.sh` 下载校验和来自 nodejs.org 官方 `SHASUMS256.txt`（安装时动态下载，不硬编码信任）。
