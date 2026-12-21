/**
 * `read_attachment` — extract text from a non-image inbound attachment staged by `im_read_file`
 * (PDF/PPTX/DOCX/XLSX/plain text via `bot/chat_files.py`).
 *
 * Path boundaries are the same as `read_inbound_file`: only the calling session's own chat directory
 * `<cwd>/.dsh/im/<sha256(chatKey)[:8]>/`, no symlinks, no other chat directories, max 50 MiB.  The
 * bridge re-checks the realpath against `allowed_root` before calling `chat_files.extract_text`.
 */

import path from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { KbError, resolveInboundPath, sessionChatDirectories } from '../kb-tools.js'
import { RESULT_SCHEMA, errorResult, hostedRecord, renderResult, sessionCwdOf } from './common.js'

const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024
const DEFAULT_ATTACHMENT_TIMEOUT_MS = 30000
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff'])

function mapInboundError(error) {
  if (error instanceof KbError) {
    if (error.code === 'limit') return errorResult('limit', error.message)
    if (error.code === 'configuration') return errorResult('unavailable', error.message)
    return errorResult('invalid', error.message)
  }
  return errorResult('backend', `cannot read attachment: ${error instanceof Error ? error.message : String(error)}`)
}

/**
 * Register `read_attachment`.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ bridge: { call: Function }, im: object, inboundDir?: string, maxAttachmentBytes?: number, timeouts?: { attachmentMs?: number } }} options
 */
export function registerAttachmentTool(ctx, { bridge, im, inboundDir, maxAttachmentBytes, timeouts = {} }) {
  const timeoutMs = timeouts.attachmentMs ?? DEFAULT_ATTACHMENT_TIMEOUT_MS
  const byteLimit = Number.isFinite(maxAttachmentBytes) && maxAttachmentBytes > 0
    ? maxAttachmentBytes
    : MAX_ATTACHMENT_BYTES

  ctx.tools.register(defineTool({
    name: 'read_attachment',
    description: '读取已由 im_read_file 落盘的非图片聊天附件正文（PDF、PPTX、DOCX、XLSX 与纯文本）。'
      + '只接受当前会话自己 chat 目录 .dsh/im/<chat>/ 内的文件，最大 50 MiB，返回 text（最多约 12000 字符）与 note。'
      + '图片请用 im_read_image；解析失败/不支持的类型会返回 note，不要编造内容。',
    parameters: {
      path: { type: 'string', required: true, description: 'Path returned by im_read_file (inside this chat\'s .dsh/im).' },
    },
    output: { schema: RESULT_SCHEMA, render: renderResult },
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const record = hostedRecord(im, exec)
      const cwd = sessionCwdOf(record)
      if (!cwd) return errorResult('invalid', 'read_attachment requires an IM-hosted session')
      let resolved
      try {
        resolved = await resolveInboundPath(
          cwd,
          inboundDir,
          args.path,
          sessionChatDirectories(im, exec),
          'read_attachment',
        )
      } catch (error) {
        return mapInboundError(error)
      }
      const extension = path.extname(resolved.real).slice(1).toLowerCase()
      if (IMAGE_EXTENSIONS.has(extension)) {
        return errorResult('invalid', 'image attachments must be read with im_read_image')
      }
      if (resolved.stat.size > byteLimit) {
        return errorResult('limit', `attachment is ${resolved.stat.size} bytes, over the ${byteLimit}-byte limit`)
      }
      const name = path.basename(resolved.real)
      const response = await bridge.call('chat.extract_text', {
        path: resolved.real,
        allowed_root: resolved.rootReal,
        name,
        extension,
        display_path: resolved.displayPath,
      }, { timeoutMs, signal: exec?.signal, limits: { maxAttachmentBytes: byteLimit } })
      if (!response.ok) return errorResult(response.error.code, response.error.message)
      const result = response.result
      return {
        ok: true,
        path: typeof result.path === 'string' && result.path ? result.path : resolved.displayPath,
        name: typeof result.name === 'string' && result.name ? result.name : name,
        extension: typeof result.extension === 'string' ? result.extension : extension,
        bytes: Number.isInteger(result.bytes) ? result.bytes : resolved.stat.size,
        text: typeof result.text === 'string' ? result.text : '',
        note: typeof result.note === 'string' ? result.note : '',
      }
    },
  }))
}
