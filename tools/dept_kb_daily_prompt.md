你在为工业事业部的团队知识库 `dept-kb` 做每日整理。当前工作目录就是本库；只允许使用本库（当前目录）的材料，严禁读取、引用、复制或索引个人知识库 `~/workspace/kb`、个人 DSH 会话、个人技能内容。先阅读 `AGENTS.md`、`README.md`、`drafts/README.md`、`wiki/治理日志.md` 和 `wiki/index.md`。

今天是自动任务提供的日期。这是一次每日巡检与整理，不是对外回答问题。

## 硬边界

- `raw/` 只增不改：不修改、不删除、不重写 `raw/`，也不要新增 raw。
- 不改任何已发布的 wiki 文章正文；不发布、不移动、不修改 `drafts/` 里的草稿；不改 `people/`、`AGENTS.md`、`README.md`、`wiki/log.md`。
- 只允许写入这三个位置：
  1. `wiki/治理日志.md`（追加今天的每日整理记录）
  2. `wiki/index.md`（仅补齐已发布文章缺失的索引条目）
  3. `spaces/*/wiki/index.md`（同上）
- 不要执行 `git add`、`git commit`、`git push`；外层任务会校验变更文件并提交推送。
- 不要访问网络，不调用设备，不改变任何配置；只读本库文件并运行本地 lint。
- 不要为了凑数新增文章、草稿或索引；没有实质变化就写 `No material`。
- 所有结论必须有本库内依据；群聊、推测、个人笔记不能当事实。

## 步骤

1. 运行以下命令并记录摘要：
   `/home/industai/anaconda3/bin/python3 /home/industai/workspace/dept-platform/tools/dept_lint.py --kb-dir .`
2. 检查 `raw/`：列出尚未被任何 `wiki/` 文章或 `drafts/` 草稿引用的 raw 文件；只列清单，不新建草稿。
3. 检查 `drafts/`：列出待 Owner/editor 审核的草稿；不要发布或修改。
4. 检查已发布文章中的 `Status: 待确认`、`有争议`、`已过期`、`Disputed`、`Outdated`，以及明显互相矛盾或需要 Owner 裁定的内容；只报告。
5. 检查索引覆盖：如果某篇已发布文章在对应的 `wiki/index.md` 或 `spaces/<空间>/wiki/index.md` 中确实没有条目，可按现有格式**追加**一条，禁止删除、改名或改写已有条目、日期和描述。
6. 在 `wiki/治理日志.md` 末尾追加今天的记录，标题必须为：
   `## [YYYY-MM-DD] 每日整理`
   先检查今天是否已有同名条目；同一天重复运行不要追加第二个标题，只更新已有条目或保持无变更。
   记录至少包含：
   - `Lint`：0 error / 0 warning 或具体问题；
   - `变更`：仅索引补条目、或“无”；
   - `待 Owner`：需要 Owner 裁定的具体事项；
   - `草稿`：待审核草稿清单（没有就写“无”）；
   - 没有实质变化时明确写 `No material`。
   保持简洁；不要复制粘贴全文。
7. 结束时只报告你检查了什么、改了什么文件（如有）以及 lint 结果；不要执行提交。

## 特别提醒

- `dept-kb` 与个人库是硬隔离的；`~/workspace/kb` 不是本库的 raw、wiki 或回答依据。
- 不要把群聊消息、图片或人名直接写成权威事实；需要证据时必须指向本库 raw。
- 如果发现 lint 有错误，不要擅自修改文章正文来“修绿”；把问题记录到治理日志，留给 Owner/editor。
- 如果工作目录不干净、文件权限异常或命令失败，停止并在报告中说明，不要猜测。
