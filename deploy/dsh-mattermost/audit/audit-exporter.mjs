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

function warn(message) {
  try {
    process.stderr.write(`audit-exporter: ${message}\n`)
  } catch {
    /* never throw from a logger exporter */
  }
}

/**
 * Ensure the audit directory is 0700 and an existing audit file is 0600 (A3).
 * New paths are created with those modes; existing wider paths are tightened here.
 * Failures are warnings only. A symlinked audit file is refused so chmod/append never
 * follows an attacker-controlled link.
 */
function secureTargets(file) {
  const dir = path.dirname(file)
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  } catch (error) {
    warn(`cannot create log directory: ${error instanceof Error ? error.message : String(error)}`)
  }
  for (const [target, want, label] of [[dir, 0o700, 'log directory'], [file, 0o600, 'audit file']]) {
    try {
      if (!fs.existsSync(target)) continue
      const stat = fs.lstatSync(target)
      if (stat.isSymbolicLink()) {
        warn(`refusing symlink for ${label}: ${target}`)
        if (target === file) return false
        continue
      }
      if ((stat.mode & 0o777) !== want) {
        fs.chmodSync(target, want)
        warn(`tightened ${label} ${target} to ${want.toString(8).padStart(3, '0')}`)
      }
    } catch (error) {
      warn(`cannot tighten ${label} ${target}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return true
}

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx, config = {}) {
  const file = typeof config.file === 'string' && config.file.trim()
    ? config.file.trim()
    : (process.env.DSH_MATTERMOST_AUDIT_LOG || '').trim()
  if (!file) return
  secureTargets(file)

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
        // Re-check before each write: audit.jsonl may have been pre-created with wider permissions.
        if (!secureTargets(file)) return
        fs.appendFileSync(file, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 })
        try {
          fs.chmodSync(file, 0o600)
        } catch (error) {
          warn(`cannot tighten audit file ${file}: ${error instanceof Error ? error.message : String(error)}`)
        }
      } catch (error) {
        warn(`write failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
  })
}
