/**
 * `@local/dsh-mattermost/business-tools` — Mattermost thread session tools for code reading, the
 * existing Python sandbox and attachment text extraction.  Device/deploy_1 tools are registered by the
 * device-tools task (t14) in the same `mc-business-tools` row.
 *
 * Tools are always registered; a missing backend returns `{ ok:false, error:{ code:'unavailable' } }`
 * so the preset allow-list never references an unknown tool.
 */

import os from 'node:os'
import path from 'node:path'
import z from '@deepseek-ai/schemastery'
import { defaultOutboxDir } from '../adapter/config.js'
import { createBridgeClient } from './bridge-client.js'
import { createIdentityTracker } from './identity.js'
import { registerCodeTools } from './code-tools.js'
import { registerPythonTool } from './python-tool.js'
import { registerAttachmentTool } from './attachment-tools.js'
import { registerDeviceTools } from './device-tools.js'

const DEFAULT_TIMEOUTS = Object.freeze({
  codeMs: 30000,
  deviceReadMs: 30000,
  deviceWriteMs: 120000,
  pythonMs: 45000,
  attachmentMs: 30000,
})

/** Default repo root of the dept-platform checkout (bridge script lives in `bot/`). */
export function defaultRepoDir() {
  return process.env.DSH_MATTERMOST_REPO_DIR
    || path.join(process.env.HOME || os.homedir(), 'workspace', 'dept-platform')
}

export const Config = z.object({
  python: z.string().default('python3').description('安装 requirements.txt 依赖的 Python 解释器。'),
  bridgeScript: z.string().default(path.join(defaultRepoDir(), 'bot', 'dsh_tool_bridge.py'))
    .description('bot/dsh_tool_bridge.py 的绝对路径。'),
  bridgeCwd: z.string().default(defaultRepoDir()).description('bridge 子进程的工作目录。'),
  outboxDir: z.string().default(defaultOutboxDir()).description('execute_python 写入 outbox/artifacts 的根目录。'),
  inboundDir: z.string().description('入站附件目录覆盖（默认 <session cwd>/.dsh/im）。'),
  writeUsers: z.array(z.string()).default([]).description('允许执行写工具的 Mattermost user id；为空时全部拒绝。'),
  timeouts: z.object({
    codeMs: z.natural().default(DEFAULT_TIMEOUTS.codeMs),
    deviceReadMs: z.natural().default(DEFAULT_TIMEOUTS.deviceReadMs),
    deviceWriteMs: z.natural().default(DEFAULT_TIMEOUTS.deviceWriteMs),
    pythonMs: z.natural().default(DEFAULT_TIMEOUTS.pythonMs),
    attachmentMs: z.natural().default(DEFAULT_TIMEOUTS.attachmentMs),
  }),
  maxOutputBytes: z.natural().default(65536).description('bridge stdout 上限（字节）。'),
  maxAttachmentBytes: z.natural().default(50 * 1024 * 1024).description('read_attachment 文件大小上限（字节）。'),
}).description('Mattermost 群聊业务工具（代码只读 / Python 沙箱 / 附件正文）')

/** Merge defaults for direct (non-loader) use. */
export function normalizeConfig(config = {}) {
  return {
    python: config.python || 'python3',
    bridgeScript: config.bridgeScript || path.join(defaultRepoDir(), 'bot', 'dsh_tool_bridge.py'),
    bridgeCwd: config.bridgeCwd || defaultRepoDir(),
    outboxDir: config.outboxDir || defaultOutboxDir(),
    ...(config.inboundDir ? { inboundDir: config.inboundDir } : {}),
    writeUsers: Array.isArray(config.writeUsers) ? config.writeUsers.map(value => String(value).trim()).filter(Boolean) : [],
    timeouts: { ...DEFAULT_TIMEOUTS, ...(config.timeouts ?? {}) },
    maxOutputBytes: config.maxOutputBytes ?? 65536,
    maxAttachmentBytes: config.maxAttachmentBytes ?? 50 * 1024 * 1024,
  }
}

export const name = 'business-tools'
export const inject = ['tools', 'im']

/**
 * Register the t13 business tools.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} [config]
 * @param {{ bridge?: { call: Function } }} [deps] - test seam (a fake bridge).
 */
export function apply(ctx, config = {}, deps = {}) {
  const options = normalizeConfig(config)
  const bridge = deps.bridge ?? createBridgeClient(options)
  const tracker = createIdentityTracker(ctx)
  registerCodeTools(ctx, { bridge, timeouts: options.timeouts })
  registerPythonTool(ctx, { bridge, im: ctx.im, outboxDir: options.outboxDir, timeouts: options.timeouts })
  registerAttachmentTool(ctx, {
    bridge,
    im: ctx.im,
    ...(options.inboundDir ? { inboundDir: options.inboundDir } : {}),
    maxAttachmentBytes: options.maxAttachmentBytes,
    timeouts: options.timeouts,
  })
  registerDeviceTools(ctx, {
    bridge,
    tracker,
    writeUsers: options.writeUsers,
    timeouts: options.timeouts,
    logger: ctx.logger,
  })
  return { bridge, tracker, options }
}

export default { name, inject, Config, apply }
