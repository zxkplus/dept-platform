/**
 * Configuration of the Mattermost adapter (one bot account).
 *
 * `appId` is the Mattermost bot user id (`GET /api/v4/users/me` -> `id`); it is also the suffix of the
 * Satori bot id `mattermost:<appId>` and part of the IM chat key `mattermost:<appId>|<channelId>`.
 * `token` is the Mattermost bot token; the connector stores it in the credential store and never in
 * the profile YAML.
 */

import os from 'node:os'
import path from 'node:path'
import z from '@deepseek-ai/schemastery'
import { WsClientConfig } from '@deepseek-ai/cordis-plugin-im-core'

/** Default per-file upload / download guard (10 MiB). */
export const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024
/** Mattermost's default maximum attachment count per post. */
export const DEFAULT_MAX_FILES_PER_POST = 5
/** Default Mattermost REST request timeout. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

/**
 * Default PoC workspace directory. This is an environment assumption of the bundled profile:
 * override it with `DSH_MATTERMOST_CWD` (or set `cwd` on the router + `mc-kb-tools` rows).
 */
export function defaultWorkspaceDir() {
  return process.env.DSH_MATTERMOST_CWD
    || path.join(process.env.HOME || os.homedir(), 'workspace', 'dept-platform', 'dsh-mattermost', 'workspace')
}

/**
 * Default outbox directory (the only local media source the adapter will upload). Override with
 * `DSH_MATTERMOST_OUTBOX` or the per-bot connector option `outboxDir`.
 */
export function defaultOutboxDir() {
  return process.env.DSH_MATTERMOST_OUTBOX || path.join(defaultWorkspaceDir(), 'outbox')
}

/** Adapter configuration schema. */
export const Config = z.object({
  /** Mattermost bot user id; the bot id is `mattermost:<appId>`. */
  appId: z.string().required().description('Mattermost bot 账号的 user id（GET /api/v4/users/me 的 id）。'),
  /** Instance root, e.g. `http://127.0.0.1:8065`. */
  serverUrl: z.string().required().description('Mattermost 实例根地址，例如 http://127.0.0.1:8065。'),
  /** Bot token; secret. */
  token: z.string().role('secret').required().description('Mattermost bot token（Bearer）。'),
  /** Largest attachment accepted for upload/download (bytes). */
  maxUploadBytes: z.natural().min(1).default(DEFAULT_MAX_UPLOAD_BYTES)
    .description('单个附件上传/校验的大小上限（字节）。'),
  /** Only `file:` resources whose realpath lies inside this directory may be uploaded (R2 defense in depth). */
  outboxDir: z.string().required()
    .description('唯一允许从本地 file: 上传的 outbox 根目录；adapter upload 会做 realpath 归属校验。'),
  /** Maximum file_ids per Mattermost post. */
  maxFilesPerPost: z.natural().min(1).max(10).default(DEFAULT_MAX_FILES_PER_POST)
    .description('每条 Mattermost 消息最多携带的附件数。'),
  /** REST timeout (ms). */
  requestTimeoutMs: z.natural().min(1).default(DEFAULT_REQUEST_TIMEOUT_MS)
    .description('Mattermost REST 请求超时（毫秒）。'),
  /** Progressive reveal of longer text replies (final answers still arrive through the normal send tool). */
  typewriter: z.boolean().default(true)
    .description('对较长的文本回复做逐段编辑，产生打字机效果；文件消息和短消息不处理。'),
  /** WebSocket reconnect policy, shared with im-core's WsClientBase. */
  ws: WsClientConfig,
}).description('Mattermost 平台适配器设置')

export default Config
