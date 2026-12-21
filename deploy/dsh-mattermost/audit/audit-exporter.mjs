/**
 * Standalone Cordis logger exporter template for the DSH Mattermost audit sink (L6).
 *
 * DSH's default logger keeps only an in-memory ring buffer (1000 messages) and writes
 * nothing to disk; the deploy_1 write audit records produced by business-tools are
 * therefore not persistent without an exporter. This template appends the audit lines
 * (`[business-tools] deploy_1 write ...`) as JSONL to a 0600 file.
 *
 * Mount it from the production profile patch (see deploy/dsh-mattermost/profile/cordis.patch.yml):
 *   - insert:
 *       - id: audit-exporter
 *         name: /home/industai/workspace/dept-platform/deploy/dsh-mattermost/audit/audit-exporter.mjs
 *         config:
 *           file: /home/industai/.local/share/dsh-mattermost/logs/audit.jsonl
 *
 * Rotation: appendFileSync opens/closes per line, so logrotate `copytruncate` is safe
 * (see deploy/dsh-mattermost/logrotate/dsh-mattermost-audit). Backup/restrict the file.
 * The exporter never throws into the logger; write failures are reported to stderr.
 */

import fs from 'node:fs'
import path from 'node:path'

export const name = 'audit-exporter'

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx, config = {}) {
  const file = typeof config.file === 'string' && config.file.trim()
    ? config.file.trim()
    : (process.env.DSH_MATTERMOST_AUDIT_LOG || '').trim()
  if (!file) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  } catch (error) {
    try { process.stderr.write(`audit-exporter: cannot create log directory: ${error instanceof Error ? error.message : String(error)}\n`) } catch {}
  }

  ctx.logger.exporter({
    levels: { default: 2 },
    export(message) {
      try {
        const args = message.args ?? []
        const first = args[0]
        if (typeof first !== 'string' || !first.startsWith('[business-tools] deploy_1 write ')) return
        const line = args.map((value) => {
          if (typeof value === 'string') return value
          try { return JSON.stringify(value) } catch { return String(value) }
        }).join(' ')
        const record = {
          ts: new Date(message.ts).toISOString(),
          type: message.type,
          logger: message.name,
          line,
        }
        fs.appendFileSync(file, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 })
      } catch (error) {
        try {
          process.stderr.write(`audit-exporter: write failed: ${error instanceof Error ? error.message : String(error)}\n`)
        } catch { /* never throw from a logger exporter */ }
      }
    },
  })
}
