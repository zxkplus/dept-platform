# 协作平台（中心验证版）

当前阶段用 Mattermost Team Edition 快速验证中心协作：
群聊、线程回复、文件/图片上传、搜索、@ 成员和通知由 Mattermost 提供。
Super-agent bot 已在 `bot/` 中实现；部门知识库和设备端诊断作为独立组件接入。

## 当前验证实例

- 已在内部网络部署验证实例；访问地址不在此公开仓库中记录
- 容器：`dept-mm`（Mattermost）、`dept-mm-pg`（PostgreSQL）
- 网络：`dept-mm-net`
- 数据卷：`dept-mm-pgdata`、`dept-mm-data`、`dept-mm-config`、`dept-mm-logs`

管理员凭据保存在本地 `ADMIN_CREDENTIALS.txt`，不纳入 Git。

## 部署文件

- `.env.example`：环境变量模板；复制为 `.env` 后填写真实值
- `docker-compose.yml`：可复现的 Mattermost + PostgreSQL 部署定义
- 当前实际运行的容器是用 `docker run` 启动的；若改用 Compose，请先停止现有容器

## 与知识库的关系

知识库在独立仓库中维护，不随本仓库分发。
平台目前只承载聊天和附件；把聊天、上传文件、图片接入知识库是下一步工作。
本仓库不得提交知识库正文、管理员凭据或任何密钥。

## 下一步

1. 把聊天和附件收进知识库的 `raw/`，经 Owner 确认后编译到 `wiki/`
2. 增加设备端 Adapter：设备只读日志/图片/配置，连接中心服务
3. 增加审批、任务卡和运行监控

## Super-agent bot

`bot/superagent_bot.py` 以 Mattermost bot 身份连接平台，监听 `@super-agent`
提及，检索独立知识库 `dept-kb`，并通过 OpenAI-compatible LLM 生成带来源的回答
（未配置 LLM 时退化为摘录式回答）。在频道主时间线提问时，回复直接发回频道
主时间线；在已有线程里提问时，回复留在该线程。

收到问题后，bot 会先发一条占位消息并原地更新：`已收到，正在检索…` →
`检索到 N 条候选资料：<标题列表>` → 流式生成中的回答；完成后同一消息替换为
带来源引用的最终回答。这样成员不用干等，也能看到检索依据。只展示检索结果与
最终答案文本，**不展示模型的内部 reasoning_content**。进度消息约每 0.6 秒
最多编辑一次，完成时强制写最终文本。

另外，处理期间会调用 Mattermost 原生 typing 接口
`POST /api/v4/users/{self.user_id}/typing`，频道底部显示 **super-agent 正在输入…**；
每 2 秒续一次，答案结束后停止。在频道主时间线提问时提示作用于整个频道；在线程
里提问时带 `parent_id`，提示出现在对应线程。

注意：Mattermost 12.2.1 的响应式样式在 `≤768 CSS px` 的窄窗口/移动视图下会把
原生 `.msg-typing` 隐藏（`display: none`）。因此进度消息正文里也带了
`super-agent 正在输入…`，这条提示是普通消息文本，不受该 CSS 影响。

### 只读代码访问

设置 `DEPT_CODE_DIR`（例如 `/home/industai/workspace/dept-code`）后，
`@super-agent` 可以用 OpenAI-compatible tool calling 调用 4 个**只读**工具：
`search_code`、`read_code`、`list_code_files`、`repo_info`，查看
`srv-profilometer-measurement` 和 `measure_project` 两个源码仓库的 HEAD 快照。
回答中会带 `repo/path:line` 和 commit；进度消息会显示 `🛠 正在查代码：…`。

代码镜像放在知识库之外；`bot/code_access.py` 只实现读操作：仓库名必须命中
白名单，`search_code` 使用固定参数的 `git grep -F`，`read_code` 通过
`git show HEAD:<path>` 读取已提交文件，路径不能越出仓库，也不暴露任意 shell。
`.env*`、`.pem`、`.key`、`id_rsa` 等敏感文件名会被拒读。该能力不授予编辑、
提交、运行命令或写配置的权限。

### 代码绘图与图片回复

设置 `SUPERAGENT_CODE_SANDBOX=1` 并构建
`docker build -t superagent-code-sandbox:latest bot/sandbox` 后，
`@super-agent` 可使用 `execute_python` 工具运行受限的 Python 代码，生成
示意图、图表等图片。沙箱容器无网络、根文件系统只读，只挂载一个临时目录，
并限制内存、CPU、进程数和执行时间；可用 numpy、matplotlib、Pillow，已配置
中文字体。本次调用生成的 PNG/JPG/WebP 会自动附到该次回答，不需要用户再
手动上传。它仍然没有通用 shell；只读代码访问与代码执行是两条独立路径。

bot 还会读取私有 `dept-kb/people/` 中登记的职业标签，按提问者方向调整回答重点，
并从名册中推荐可咨询的同事。**职业标签只用于个性化推荐，不是权限**；权限角色
（知识库 `owner` / `editor` / `member`）与 Mattermost 原生管理员角色分开设计。
名册属于内网私有数据，不进入本仓库。

```bash
python3 bot/superagent_bot.py
```

配置项与本地测试方法见 [bot/README.md](bot/README.md)。Bot token、LLM key
等敏感值只放在被 Git 忽略的本地 env 文件中，不进入本仓库。

### 与个人知识库隔离

部门 bot 只允许读取带 `.dept-kb-root.json` 标记的部门知识库根；若
`DEPT_KB_DIR` 指向个人库 `~/workspace/kb`、缺少/损坏标记，或文档通过符号链接
逃出部门根，会被 `bot/isolation.py` 拒绝或跳过，**不会回退到个人库**。个人库
仍是私有 GitHub 仓，部门库只推内网 GitLab；两边的 raw/wiki、DSH 会话、技能、
凭据和定时任务都不共用。详见 [bot/README.md](bot/README.md)。

### 部门知识库巡检

`tools/dept_lint.py` 只对部门库运行（只读），检查根标记、符号链接逃逸、个人库
路径引用、`raw/` 只增不改、文章元数据、Raw 链接与 index 一致性：

```bash
python3 tools/dept_lint.py
python3 tools/dept_lint.py --kb-dir ~/workspace/dept-kb --json
```

部门版流程（收料 → 分诊 → `drafts/` 起草 → Owner/editor 审核 → `wiki/` +
index/log → lint）见部门库 `AGENTS.md`，该库的 `drafts/` 不进索引、不被 bot
检索。Super-agent 的问答入口仍只读，不写入任何知识库。

### 团队知识库每日整理

`tools/dept_kb_daily.sh` 是一条独立的每日整理任务（cron 建议 21:30），调用
`dsh --profile headless` 对 `dept-kb` 做只读巡检，并只允许写：

- `wiki/治理日志.md`：追加当天的整理记录；
- `wiki/index.md` / `spaces/*/wiki/index.md`：必要时补齐已发布文章缺失的索引条目。

它不修改 `raw/`、已发布文章正文、`drafts/` 或 `people/`，不发布草稿，也不读
Mattermost 聊天或自动收料。外层脚本会核对变更路径；发现清单之外的文件就拒绝
提交。通过后才提交并只推内网 GitLab。试用时可设置
`DEPT_KB_DAILY_NO_PUSH=1`（仍提交本地）或 `DEPT_KB_DAILY_OFFLINE=1`（不拉取、
不推送）。

手动执行：

```bash
~/.local/bin/dept-kb-daily.sh
```

每日整理任务不是问答入口；Super-agent 回答问题仍然只读。
同一天重复运行只更新已有的每日条目，不追加第二个同日标题；外层脚本也会检查
治理日志中不能出现多个同日“每日整理”标题。
