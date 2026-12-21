/**
 * `@local/dsh-mattermost/connector` — registers the `mattermost` platform with `ctx.imConnector`.
 *
 * The connector owns bot records, the bot token (credential store `im-connector/<bot id>`), admission rules
 * and adapter lifecycle. This plugin only supplies the platform registration:
 * - `appId` is the Mattermost bot user id; the Satori bot id is `mattermost:<appId>`;
 * - `secret` is the Mattermost bot token;
 * - `options` is `{ serverUrl, maxUploadBytes?, requestTimeoutMs? }`;
 * - `check` validates the token against `GET /api/v4/users/me` and that the returned id equals `bot.appId`.
 *
 * No `provision` (Mattermost has no QR-code application creation): bots are created from credentials the
 * human supplies on the Bots page or through `ctx.imConnector.create`.
 */

import z from '@deepseek-ai/schemastery'
import MattermostBot from './adapter/bot.js'
import {
  DEFAULT_MAX_UPLOAD_BYTES, DEFAULT_REQUEST_TIMEOUT_MS, defaultOutboxDir,
} from './adapter/config.js'

export const name = 'im-connector-mattermost'
/** The connector service and the IM-isolated HTTP service (used by the readiness check). */
export const inject = ['imConnector', 'http']

/** The connector plugin has no configuration of its own. */
export const Config = z.object({})

/** Options a Mattermost bot record stores (non-secret). */
export const MattermostBotOptions = z.object({
  serverUrl: z.string().required().description('Mattermost 实例根地址，例如 http://127.0.0.1:8065。'),
  maxUploadBytes: z.natural().min(1).default(DEFAULT_MAX_UPLOAD_BYTES)
    .description('单个附件上传/校验的大小上限（字节）。'),
  outboxDir: z.string().default(defaultOutboxDir())
    .description('唯一允许本地 file: 上传的 outbox 根目录（默认取 DSH_MATTERMOST_OUTBOX 或 workspace/outbox）。'),
  requestTimeoutMs: z.natural().min(1).default(DEFAULT_REQUEST_TIMEOUT_MS)
    .description('Mattermost REST 请求超时（毫秒）。'),
}).description('Mattermost bot 的非敏感选项')

/** Strip trailing slashes from a server URL. */
function normalizeUrl(value) {
  return String(value ?? '').trim().replace(/\/+$/, '')
}

/**
 * Check readiness of one Mattermost bot: token valid and belongs to `bot.appId`.
 *
 * @param {object} bot - stored connector bot (`appId`, `label`, ...).
 * @param {{ serverUrl: string, requestTimeoutMs?: number }} options - resolved bot options.
 * @param {string} secret - Mattermost bot token.
 * @param {AbortSignal} signal - inspection cancellation.
 * @param {Function} http - `ctx.http` (callable `(url, config) => Promise<Response>`).
 * @returns {Promise<import('@deepseek-ai/dsh-im-connector').ImBotReadiness>}
 */
export async function checkMattermost(bot, options, secret, signal, http) {
  const base = normalizeUrl(options.serverUrl)
  let response
  try {
    response = await http(`${base}/api/v4/users/me`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${secret}` },
      signal,
      timeout: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      redirect: 'error',
    })
  } catch (error) {
    return { kind: 'unknown', error: `Mattermost is unreachable: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      return {
        kind: 'incomplete',
        issues: [{ code: 'unauthorized', message: `Mattermost rejected the bot token (HTTP ${response.status}).` }],
      }
    }
    return {
      kind: 'incomplete',
      issues: [{ code: 'http-error', message: `Mattermost /users/me answered HTTP ${response.status}.` }],
    }
  }
  let me
  try {
    me = await response.json()
  } catch {
    return { kind: 'unknown', error: 'Mattermost /users/me returned invalid JSON.' }
  }
  if (!me || typeof me.id !== 'string' || !me.id) {
    return { kind: 'unknown', error: 'Mattermost /users/me returned no user id.' }
  }
  if (me.id !== bot.appId) {
    return {
      kind: 'incomplete',
      issues: [{
        code: 'identity-mismatch',
        message: `The token belongs to Mattermost user ${me.id}, not the configured appId ${bot.appId}.`,
      }],
    }
  }
  return { kind: 'ready' }
}

/**
 * Build the `mattermost` platform registration for `ctx.imConnector.registerPlatform`.
 * @param {Function} http - the IM-isolated `ctx.http` service.
 * @returns {import('@deepseek-ai/dsh-im-connector').ImConnectorPlatform<object>}
 */
export function mattermostPlatform(http) {
  return {
    id: 'mattermost',
    options: MattermostBotOptions,
    adapter: MattermostBot,
    satoriId: appId => `mattermost:${appId}`,
    adapterConfig(bot, options, secret) {
      return {
        appId: bot.appId,
        serverUrl: normalizeUrl(options.serverUrl),
        token: secret,
        maxUploadBytes: options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES,
        outboxDir: options.outboxDir ?? defaultOutboxDir(),
        maxFilesPerPost: 5,
        requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      }
    },
    check: (bot, options, secret, signal) => checkMattermost(bot, options, secret, signal, http),
  }
}

/**
 * Register the `mattermost` platform with the IM connector until the plugin is disposed.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context (injects `imConnector` and `http`).
 */
export function apply(ctx) {
  ctx.effect(() => ctx.imConnector.registerPlatform(mattermostPlatform(ctx.http)), 'imConnector.registerPlatform(mattermost)')
}
