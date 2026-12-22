# dept-kb 每日聊天摘要（受控自动化）

每天 22:30（Asia/Shanghai）`tools/dept_kb_chat_digest.sh` 把指定 Mattermost 频道当天的聊天编译成 dept-kb 草稿区的一份摘要草稿（`drafts/chat-digest/<日期>.md`），自动提交并推送内网 GitLab；**不自动入 raw/wiki**，Owner 只裁草稿末尾的升级清单。

## 组件

- `tools/dept_kb_chat_digest.py`：取数与脱敏。登录凭据读仓库外 0600 文件（默认 `dept-platform/ADMIN_CREDENTIALS.txt`，已 gitignore）；拉各频道当天帖子（含线程回复），剔除 bot/系统帖；附件只取 `/files/{id}/info` 的文件名/大小；密钥样串（`sk-…`、`token=`/`password=` 赋值、`Bearer …`、私钥块）替换为 `[已脱敏]`；导出 JSON 写 `~/.dsh/tmp/dept-kb-chat-digest/<日期>/messages.json`（0600）。`selftest` 子命令验证过滤器。
- `tools/dept_kb_chat_digest.sh`：编排。flock 串行、innoai 远端校验、工作树干净校验；跑 `dsh --profile headless`（提示词 `tools/dept_kb_chat_digest_prompt.md`，可用 `DEPT_KB_CHAT_DIGEST_PROMPT` 覆盖）；事后校验只允许新增 `drafts/chat-digest/`、草稿内密钥 grep 命中即删草稿报错；跑 `dept_lint.py`；提交推送。开关：`DIGEST_DRY=1`（只取数）、`DIGEST_SELFTEST=1`、`DEPT_KB_CHAT_DIGEST_OFFLINE=1`、`DEPT_KB_CHAT_DIGEST_NO_PUSH=1`。
- 频道清单：`DEPT_KB_CHAT_DIGEST_CHANNELS="id:显示名,..."`，默认 `oxkwhafuaj8ytyqesxbnqog47y:轮廓仪二代设计开发` 与 `tg3f6gushbfctkotuktppeccfe:通过式白玻检测设备`。
- 运行日志：`~/.dsh/logs/dept-kb-chat-digest-runs.log`；cron 输出 `~/.dsh/logs/dept-kb-chat-digest.log`。

## 边界（与 dept-kb 治理一致）

- 群聊是线索不是证据：草稿每条事实带 `(post id, 作者, 时间)` 指针，未核实标 `待确认`；升级入 raw/wiki 必须 Owner 裁定。
- agent 无网络：只读导出文件；不碰 raw/wiki/index/people；不执行 git。
- 双层脱敏：导出前替换 + 提交前 grep 兜底。

## 验证记录

- `DIGEST_SELFTEST=1` 5/5；`DIGEST_DRY=1` 两频道取数正常（bot 帖已剔除）。
- 越界/密钥注入模拟见提交说明；全量首跑日期见 dept-kb 提交历史。
