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
# simulate an asker found in the private dept-kb people roster
python3 bot/superagent_bot.py --query "光路怎么标定" --as <mattermost-username>
```

## Identity tags (private data lives in dept-kb)

`identity.py` reads `DEPT_KB_DIR/people/tags.json` and
`DEPT_KB_DIR/people/roster.json`, maintained in the private `dept-kb`
repository. No personal roster data belongs in this public repository.

- Tags only personalize answer focus and suggest colleagues. They are **never**
  an authorization mechanism.
- The asker is resolved by the authenticated Mattermost `user_id`; text in the
  question claiming a role is ignored.
- Only the asker's tag labels and guidance are sent to the LLM. Colleague
  suggestions are filtered locally from active roster entries (never generated
  by the model) and contain no `@` mentions.
- Missing, malformed, or untagged roster data falls back to a generic answer.
- `people/` is not loaded as knowledge documents, so it cannot be cited as a
  source.

### Roster admin CLI (server-side only)

This is a local operator command; it is not exposed as a chat command. It reads
the same `.env` / `.bot.env` as the bot and writes `dept-kb/people/roster.json`.

```bash
python3 bot/roster_admin.py list
python3 bot/roster_admin.py set-tags zengxinke --primary 软 --additional 算,电
python3 bot/roster_admin.py clear-tags zengxinke
python3 bot/roster_admin.py set-role zengxinke owner      # owner | editor | member
python3 bot/roster_admin.py deactivate zengxinke            # stop recommending them
python3 bot/roster_admin.py activate zengxinke
python3 bot/roster_admin.py sync-profile zengxinke         # mirror labels to Mattermost position
```

`kb_role` is the knowledge-base content role (`owner` / `editor` / `member`),
not a Mattermost system role. The initial owner is `zengxinke`; the only
Mattermost `system_admin` is also `zengxinke`. Do not put the roster in Git
inside this public repository, and never put bot tokens, LLM keys, or admin
credentials in `tags.json` / `roster.json`.

Run unit tests (stdlib only; network dependencies are not needed):

```bash
python3 -m unittest discover -s tests -v
```
