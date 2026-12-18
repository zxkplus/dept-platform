# Super-agent bot

`superagent_bot.py` connects to Mattermost as the bot account `super-agent`,
searches the local `dept-kb` Markdown knowledge base, and answers mentions with
source citations.

Required environment (kept outside Git):

- `MATTERMOST_URL`
- `MATTERMOST_BOT_USERNAME`
- `MATTERMOST_BOT_TOKEN`
- `MATTERMOST_CHANNEL_ID` (optional comma-separated allowlist)
- `DEPT_KB_DIR`
- `KB_WEB_BASE_URL` (optional; used to build links to knowledge articles)
- `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY` (optional; without them the bot
  falls back to an extractive answer)

Run:

```bash
python3 bot/superagent_bot.py
```

Test a query without connecting:

```bash
python3 bot/superagent_bot.py --query "这个平台怎么用"
```
