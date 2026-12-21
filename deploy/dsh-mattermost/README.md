# DSH Mattermost production deployment templates (t19)

This directory contains **templates only** for the future production deployment of the
`@local/dsh-mattermost` stack. **Nothing here was installed or started as part of the PoC.**
The authoritative procedure, decisions, shadow/cutover/rollback steps, L4/L6 records and
verification checklist are in:

- [`docs/dsh-mattermost-production-runbook.md`](../../docs/dsh-mattermost-production-runbook.md)

## Contents

| Path | Purpose |
|---|---|
| `runtime.env.example` | Curated non-secret/secret env template to install as `~/.config/dsh-mattermost/runtime.env` (600); defaults to `qwen-token-plan-cn/deepseek-v4.1-flash-1214` with `QWEN_TOKEN_PLAN_CN_API_KEY`, DeepSeek is an optional 402-risk fallback |
| `profile/` | `mattermost-prod` profile template (`package.json`, `cordis.yml`, `cordis.patch.yml` with the qwen provider row and audit sink row) |
| `systemd/dsh-mattermost.service` | User systemd unit template (fixed runtime, persistent DSH_HOME, journald, restart policy) |
| `systemd/dsh-mattermost-healthcheck.{service,timer}` | Optional periodic health-check units |
| `logrotate/dsh-mattermost-audit` | Audit JSONL rotation (90 days, copytruncate) |
| `logrotate/dsh-mattermost-filelog` | Optional file-log rotation if not using journald |
| `audit/audit-exporter.mjs` | Standalone Cordis logger exporter template for persistent deploy_1 write audit JSONL (L6); existing dir/file tightened to 700/600 on apply/first write |
| `scripts/prepare-profile.sh` | Create the persistent DSH_HOME/profile, link runtime, install the production patch when the profile patch is still empty, validate `--dump-config`; no secrets/bot/service. Custom `--home` derives config/workspace/logs inside that home; `--config-dir` overrides config; temp stderr uses `mktemp` + trap |
| `scripts/env-check.sh` | Validate env file perms/required names/paths/runtime without printing secrets; checks the key env for the selected provider (default `QWEN_TOKEN_PLAN_CN_API_KEY`) |
| `scripts/healthcheck.sh` | Check systemd unit + local DSH web listener (200/401 alive) |
| `scripts/backup.sh` | Tar DSH_HOME state (excluding reproducible node_modules) to a 600 archive + sha256 |
| `scripts/restore.sh` | Restore a backup into a new/empty target, rebuild profile node_modules, and strictly validate `--dump-config` (stderr empty + key rows; F5) |

## Safety boundaries

- Never commit filled `runtime.env`, `.credentials.yaml`, bot tokens, API keys or SSH keys.
- `DSH_HOME` must stay isolated from `/home/industai/.dsh` (the production desktop profile).
- The Mattermost bot token belongs in the DSH Connector credential store, **not** in env files.
- Do not run the old `dept-superagent.service` and the DSH service with the same Mattermost bot
  token at the same time (double replies). Shadow uses a separate bot + channel; production
  cutover stops the old service first.
- `execute_python` uses the host Docker daemon; do not set `PrivateTmp=true` in the unit.
- The audit sink is required before cutover (L6): mount `audit/audit-exporter.mjs` via the
  profile patch and verify a line appears in `audit.jsonl`.
- **F1 model route**: production and shadow both use `qwen-token-plan-cn / deepseek-v4.1-flash-1214`
  through the old bot's Aliyun Token Plan endpoint (`profile/cordis.patch.yml` provider row; key env
  `QWEN_TOKEN_PLAN_CN_API_KEY`). DeepSeek (`deepseek-official/deepseek-flash`) is optional fallback
  only; the existing DeepSeek key returned 402 Insufficient Balance/QUOTA in t25. `--dump-config`
  and env-check do not prove the route works: run a real completion smoke in a **new thread** with
  the same route in shadow and production. Changing provider/model only affects new sessions;
  existing sessions keep their creation-time composition. See runbook §3.3/§6.3/§11.1.
- L4: no device API exists to delete/archive the three trial projects; do not use the model
  delete endpoint. See runbook §7.
- **F5 restore warning**: backups exclude `profiles/*/node_modules`. After extracting a backup,
  run `tools/dsh plugin --profile mattermost-prod install` before starting anything; then require
  `--dump-config` stderr to be empty and Mattermost rows present. Exit 0 alone is not sufficient
  because a missing local bundle is skipped with a warning. `restore.sh` performs both checks;
  see runbook §8.2/§11.5.
- **F3 evidence note**: the t25 T3 `search_code "def main"` result `count=12` is the default
  `max_results=12` truncation; the repository has 32 matching lines. The tool behaved as designed;
  do not read 12 as the total match count.
