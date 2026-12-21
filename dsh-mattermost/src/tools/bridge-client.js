/**
 * Node client for the controlled Python tool bridge (`bot/dsh_tool_bridge.py`).
 *
 * One tool call = one short-lived Python process (`-E -s -B`), one JSON request on stdin and one JSON
 * response on stdout.  Only a fixed environment allow-list is forwarded; the Mattermost bot token,
 * DSH_HOME, LLM keys and proxy variables are never forwarded.  Timeouts, cancellation and output
 * caps kill the child and return a structured error instead of throwing.
 */

import fs from 'node:fs'
import { spawn as nodeSpawn } from 'node:child_process'

/** Environment variables that may be forwarded to the bridge. */
export const BRIDGE_ENV_KEYS = Object.freeze([
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR',
  'DEPT_CODE_DIR',
  'DEPLOY1_HOST', 'DEPLOY1_USER', 'DEPLOY1_HTTP_BASE', 'DEPLOY1_SSH_KEY', 'DEPLOY1_BACKUP_DIR',
  'SUPERAGENT_WRITE_USERS', 'SUPERAGENT_CODE_SANDBOX', 'CODE_SANDBOX_IMAGE', 'CODE_SANDBOX_TIMEOUT',
  'DEPT_KB_DIR',
])

/** Maximum request size forwarded to the bridge. */
export const MAX_REQUEST_BYTES = 256 * 1024
/** Maximum stderr retained from the bridge. */
export const MAX_STDERR_BYTES = 16 * 1024

/** Build the minimal environment for one bridge process. */
export function buildBridgeEnv(config = {}, baseEnv = process.env) {
  const env = {}
  for (const key of BRIDGE_ENV_KEYS) {
    if (baseEnv[key] !== undefined) env[key] = String(baseEnv[key])
  }
  // Node writeUsers and the bridge's SUPERAGENT_WRITE_USERS are intentionally the same source.
  env.SUPERAGENT_WRITE_USERS = Array.isArray(config.writeUsers)
    ? config.writeUsers.map(value => String(value).trim()).filter(Boolean).join(',')
    : ''
  return env
}

function errorResult(code, message) {
  return { ok: false, error: { code, message } }
}

function shortText(text, limit = 500) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

/**
 * Create a bridge client.
 * @param {{ python?: string, bridgeScript: string, bridgeCwd: string, writeUsers?: string[], maxOutputBytes?: number }} config
 * @param {{ spawn?: Function, existsSync?: Function, baseEnv?: NodeJS.ProcessEnv }} [deps] - test seams.
 */
export function createBridgeClient(config, deps = {}) {
  const spawn = deps.spawn ?? nodeSpawn
  const existsSync = deps.existsSync ?? fs.existsSync
  const baseEnv = deps.baseEnv ?? process.env
  const maxOutputBytes = Number.isFinite(config.maxOutputBytes) && config.maxOutputBytes > 0
    ? config.maxOutputBytes
    : 65536

  async function call(op, args = {}, options = {}) {
    if (typeof op !== 'string' || !op) return errorResult('invalid', 'bridge op is required')
    if (!config.bridgeScript || !config.bridgeCwd) {
      return errorResult('unavailable', 'tool bridge is not configured')
    }
    if (!existsSync(config.bridgeScript)) {
      return errorResult('unavailable', 'tool bridge script is not installed')
    }
    const { signal, timeoutMs = 30000, actor, limits } = options
    if (signal?.aborted) return errorResult('timeout', 'tool call was aborted before it started')
    const request = {
      v: 1,
      op,
      args,
      ...(actor ? { actor } : {}),
      ...(limits ? { limits } : {}),
    }
    const payload = JSON.stringify(request)
    if (Buffer.byteLength(payload, 'utf8') > MAX_REQUEST_BYTES) {
      return errorResult('limit', 'tool request is too large')
    }

    return await new Promise((resolve) => {
      let settled = false
      let timedOut = false
      let aborted = false
      let outputLimited = false
      let timedOutTimer
      let killTimer
      const stdout = []
      let stdoutBytes = 0
      const stderr = []
      let stderrBytes = 0
      const finish = (result) => {
        if (settled) return
        settled = true
        clearTimeout(timedOutTimer)
        clearTimeout(killTimer)
        signal?.removeEventListener?.('abort', onAbort)
        resolve(result)
      }
      let child
      try {
        child = spawn(config.python || 'python3', ['-E', '-s', '-B', config.bridgeScript], {
          cwd: config.bridgeCwd,
          env: buildBridgeEnv(config, baseEnv),
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      } catch (error) {
        finish(errorResult('unavailable', `cannot start tool bridge: ${shortText(error instanceof Error ? error.message : error, 200)}`))
        return
      }
      const kill = () => {
        if (!child || child.exitCode !== null || child.killed) return
        try { child.kill('SIGTERM') } catch { /* already gone */ }
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch { /* already gone */ }
        }, 200)
        killTimer.unref?.()
      }
      const onAbort = () => {
        aborted = true
        kill()
      }
      signal?.addEventListener?.('abort', onAbort, { once: true })
      timedOutTimer = setTimeout(() => {
        timedOut = true
        kill()
      }, timeoutMs)
      timedOutTimer.unref?.()
      child.once('error', (error) => {
        const code = error?.code === 'ENOENT' ? 'unavailable' : 'backend'
        finish(errorResult(code, `tool bridge could not start: ${shortText(error instanceof Error ? error.message : error, 200)}`))
      })
      child.stdout?.on('data', (chunk) => {
        stdoutBytes += chunk.length
        if (stdoutBytes > maxOutputBytes) {
          outputLimited = true
          kill()
          return
        }
        stdout.push(chunk)
      })
      child.stderr?.on('data', (chunk) => {
        stderrBytes += chunk.length
        if (stderrBytes > MAX_STDERR_BYTES) return
        stderr.push(chunk)
      })
      child.stdin?.on('error', () => { /* child may exit before reading stdin; handled by close/error */ })
      child.once('close', (code, sig) => {
        if (settled) return
        if (timedOut) {
          finish(errorResult('timeout', 'tool call timed out'))
          return
        }
        if (aborted) {
          finish(errorResult('timeout', 'tool call was aborted'))
          return
        }
        if (outputLimited) {
          finish(errorResult('limit', 'tool bridge output exceeded the limit'))
          return
        }
        const errText = shortText(Buffer.concat(stderr).toString('utf8'))
        if (code !== 0) {
          finish(errorResult('backend', `tool bridge failed (exit ${code}${sig ? `, ${sig}` : ''})${errText ? `: ${errText}` : ''}`))
          return
        }
        const text = Buffer.concat(stdout).toString('utf8').trim()
        if (!text) {
          finish(errorResult('internal', 'tool bridge returned no output'))
          return
        }
        let response
        try {
          response = JSON.parse(text)
        } catch {
          finish(errorResult('internal', 'tool bridge returned invalid JSON'))
          return
        }
        if (!response || typeof response !== 'object' || typeof response.ok !== 'boolean') {
          finish(errorResult('internal', 'tool bridge returned an invalid response'))
          return
        }
        if (response.ok) {
          if (!response.result || typeof response.result !== 'object') {
            finish(errorResult('internal', 'tool bridge returned an invalid success payload'))
            return
          }
          finish({ ok: true, result: response.result })
          return
        }
        const error = response.error
        finish(errorResult(
          typeof error?.code === 'string' ? error.code : 'internal',
          typeof error?.message === 'string' ? error.message : 'tool bridge failed',
        ))
      })
      try {
        child.stdin?.end(payload, 'utf8')
      } catch (error) {
        finish(errorResult('unavailable', `cannot send request to tool bridge: ${shortText(error instanceof Error ? error.message : error, 200)}`))
      }
    })
  }

  return { call }
}
