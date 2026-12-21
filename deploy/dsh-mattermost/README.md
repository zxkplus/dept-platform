# DSH Mattermost production deployment templates (t19)

This directory contains **templates only** for the future production deployment of the
`@local/dsh-mattermost` stack. **Nothing here was installed or started as part of the PoC.**
The authoritative procedure, decisions, shadow/cutover/rollback steps, L4/L6 records and
verification checklist are in:

- [`docs/dsh-mattermost-production-runbook.md`](../../docs/dsh-mattermost-production-runbook.md)

## Contents

| Path | Purpose |
|---|---|
| `runtime.env.example` | Curated non-secret/secret env template to install as `~/.config/dsh-mattermost/runtime.env` (600) |
| `profile/` | `mattermost-prod` profile template (`package.json`, `cordis.yml`, `cordis.patch.yml` with the audit sink row) |
| `systemd/dsh-mattermost.service` | User systemd unit template (fixed runtime, persistent DSH_HOME, journald, restart policy) |
| `systemd/dsh-mattermost-healthcheck.{service,timer}` | Optional periodic health-check units |
| `logrotate/dsh-mattermost-audit` | Audit JSONL rotation (90 days, copytruncate) |
| `logrotate/dsh-mattermost-filelog` | Optional file-log rotation if not using journald |
| `audit/audit-exporter.mjs` | Standalone Cordis logger exporter template for persistent deploy_1 write audit JSONL (L6); existing dir/file tightened to 700/600 on apply/first write |
| `scripts/prepare-profile.sh` | Create the persistent DSH_HOME/profile, link runtime, validate `--dump-config`; no secrets/bot/service. Custom `--home` derives config/workspace/logs inside that home; `--config-dir` overrides config; temp stderr uses `mktemp` + trap |
| `scripts/env-check.sh` | Validate env file perms/required names/paths/runtime without printing secrets |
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
- L4: no device API exists to delete/archive the three trial projects; do not use the model
  delete endpoint. See runbook §7.
- **F5 restore warning**: backups exclude `profiles/*/node_modules`. After extracting a backup,
  run `tools/dsh plugin --profile mattermost-prod install` before starting anything; then require
  `--dump-config` stderr to be empty and Mattermost rows present. Exit 0 alone is not sufficient
  because a missing local bundle is skipped with a warning. `restore.sh` performs both checks;
  see runbook §8.2/§11.5.
