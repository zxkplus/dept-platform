/**
 * `execute_python` — run user Python in the existing Docker sandbox (`bot/code_runner.py`) and place
 * generated images in the session's outbox/artifacts/<uuid>/ directory so `im_send_file` can publish
 * them (the outbox media guard allows only file: URLs inside outboxDir).
 *
 * The bridge (not this wrapper) sets `code_runner.code_artifacts`, copies validated images into the
 * Node-precreated artifact directory and cleans the temporary sandbox workdir.  This wrapper validates
 * the returned paths (realpath containment in outbox/artifacts, regular file, image extension/MIME,
 * size) and turns them into paths relative to the session cwd when possible.
 */

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { RESULT_SCHEMA, errorResult, hostedRecord, renderResult, sessionCwdOf } from './common.js'

const MAX_ARTIFACT_BYTES = 20 * 1024 * 1024
const MAX_ARTIFACT_COUNT = 6
const MAX_HTML_ARTIFACT_BYTES = 5 * 1024 * 1024
const MAX_HTML_ARTIFACT_COUNT = 2
const ARTIFACT_MIME = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  html: 'text/html',
  htm: 'text/html',
})
const DEFAULT_PYTHON_TIMEOUT_MS = 45000

function inside(root, target) {
  const rel = path.relative(root, target)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

async function removeArtifactDir(dir) {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true })
  } catch {
    // Best-effort cleanup; the error path still returns a structured failure.
  }
}

/**
 * Register `execute_python`.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ bridge: { call: Function }, im: object, outboxDir?: string, timeouts?: { pythonMs?: number } }} options
 */
export function registerPythonTool(ctx, { bridge, im, outboxDir, timeouts = {} }) {
  const timeoutMs = timeouts.pythonMs ?? DEFAULT_PYTHON_TIMEOUT_MS

  ctx.tools.register(defineTool({
    name: 'execute_python',
    description: '在隔离的 Python 沙箱（Docker，无网络、只读根文件系统、512MB/1CPU/128PID 限制）里运行计算、绘图或生成单文件 HTML；'
      + '可用 numpy、matplotlib（Agg，中文字体 WenQuanYi Zen Hei）、Pillow。把图片保存到当前目录（如 plt.savefig("chart.png")），'
      + '把交互式 HTML（内联 CSS/JS）保存为 .html。返回的 images[].path 或 html[].path（outbox/artifacts/<uuid>/...）'
      + '可直接交给 im_send_file 发送；不要用 Markdown 图片链接。'
      + '代码最长 20000 字符，timeout 1–30 秒。',
    parameters: {
      code: { type: 'string', required: true, description: 'Python source (<= 20000 chars).' },
      timeout: { type: 'integer', description: 'Sandbox timeout in seconds (1-30, default 20).' },
    },
    output: { schema: RESULT_SCHEMA, render: renderResult },
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      if (typeof args.code !== 'string' || !args.code.trim()) return errorResult('invalid', 'code must be a non-empty string')
      if (args.code.length > 20000) return errorResult('invalid', 'code is longer than 20000 characters')
      let timeout = 20
      if (args.timeout !== undefined && args.timeout !== null) {
        if (!Number.isInteger(args.timeout) || args.timeout < 1 || args.timeout > 30) {
          return errorResult('invalid', 'timeout must be an integer between 1 and 30')
        }
        timeout = args.timeout
      }

      const record = hostedRecord(im, exec)
      const cwd = sessionCwdOf(record)
      if (!cwd) return errorResult('unavailable', 'execute_python requires an IM-hosted session with a working directory')
      let cwdReal
      try {
        cwdReal = await fs.promises.realpath(path.resolve(cwd))
      } catch {
        return errorResult('unavailable', 'session working directory is not available')
      }

      let outboxDirReal
      try {
        const outboxCandidate = path.resolve(typeof outboxDir === 'string' && outboxDir ? outboxDir : path.join(cwdReal, 'outbox'))
        await fs.promises.mkdir(outboxCandidate, { recursive: true, mode: 0o700 })
        outboxDirReal = await fs.promises.realpath(outboxCandidate)
        if (!(await fs.promises.stat(outboxDirReal)).isDirectory()) {
          return errorResult('unavailable', 'configured outbox path is not a directory')
        }
      } catch {
        return errorResult('unavailable', 'outbox directory is not available')
      }

      let artifactDir
      try {
        const artifactsRoot = path.join(outboxDirReal, 'artifacts')
        await fs.promises.mkdir(artifactsRoot, { recursive: true, mode: 0o700 })
        const candidate = path.join(artifactsRoot, randomUUID())
        await fs.promises.mkdir(candidate, { recursive: false, mode: 0o700 })
        artifactDir = await fs.promises.realpath(candidate)
        if (!inside(outboxDirReal, artifactDir)) {
          await removeArtifactDir(candidate)
          return errorResult('invalid', 'artifact directory escapes the configured outbox')
        }
      } catch (error) {
        return errorResult('unavailable', `cannot prepare artifact directory: ${error instanceof Error ? error.message : String(error)}`)
      }

      const response = await bridge.call('python.run', {
        code: args.code,
        timeout,
        artifact_dir: artifactDir,
      }, { timeoutMs, signal: exec?.signal })
      if (!response.ok) {
        await removeArtifactDir(artifactDir)
        return errorResult(response.error.code, response.error.message)
      }
      const result = response.result
      const rawImages = Array.isArray(result.images) ? result.images : []
      if (rawImages.length > MAX_ARTIFACT_COUNT) {
        await removeArtifactDir(artifactDir)
        return errorResult('limit', 'execute_python returned too many images')
      }
      const images = []
      for (const image of rawImages) {
        const name = image?.name
        if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') {
          await removeArtifactDir(artifactDir)
          return errorResult('invalid', 'execute_python returned an invalid artifact name')
        }
        const extension = path.extname(name).slice(1).toLowerCase()
        const expectedMime = ARTIFACT_MIME[extension]
        if (!expectedMime || image.mime_type !== expectedMime) {
          await removeArtifactDir(artifactDir)
          return errorResult('invalid', 'execute_python returned an unsupported image type')
        }
        const candidate = path.join(artifactDir, name)
        let stat
        try {
          const lstat = await fs.promises.lstat(candidate)
          if (lstat.isSymbolicLink() || !lstat.isFile()) throw new Error('not a regular file')
          const real = await fs.promises.realpath(candidate)
          if (!inside(artifactDir, real)) throw new Error('artifact escapes the artifact directory')
          stat = await fs.promises.stat(real)
          if (!stat.isFile()) throw new Error('not a regular file')
          if (stat.size > MAX_ARTIFACT_BYTES) {
            await removeArtifactDir(artifactDir)
            return errorResult('limit', `generated image is ${stat.size} bytes, over the ${MAX_ARTIFACT_BYTES}-byte limit`)
          }
          const rel = path.relative(cwdReal, real)
          const displayPath = rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
            ? rel.split(path.sep).join('/')
            : real
          images.push({
            name,
            mime_type: image.mime_type,
            ...(Number.isFinite(image.width) ? { width: image.width } : {}),
            ...(Number.isFinite(image.height) ? { height: image.height } : {}),
            path: displayPath,
          })
        } catch (error) {
          await removeArtifactDir(artifactDir)
          return errorResult('invalid', `execute_python returned an invalid artifact: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      const rawHtml = Array.isArray(result.html) ? result.html : []
      if (rawHtml.length > MAX_HTML_ARTIFACT_COUNT) {
        await removeArtifactDir(artifactDir)
        return errorResult('limit', 'execute_python returned too many HTML artifacts')
      }
      const html = []
      for (const artifact of rawHtml) {
        const name = artifact?.name
        if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') {
          await removeArtifactDir(artifactDir)
          return errorResult('invalid', 'execute_python returned an invalid HTML artifact name')
        }
        const extension = path.extname(name).slice(1).toLowerCase()
        if ((extension !== 'html' && extension !== 'htm') || artifact.mime_type !== 'text/html') {
          await removeArtifactDir(artifactDir)
          return errorResult('invalid', 'execute_python returned an unsupported HTML artifact type')
        }
        const candidate = path.join(artifactDir, name)
        try {
          const lstat = await fs.promises.lstat(candidate)
          if (lstat.isSymbolicLink() || !lstat.isFile()) throw new Error('not a regular file')
          const real = await fs.promises.realpath(candidate)
          if (!inside(artifactDir, real)) throw new Error('artifact escapes the artifact directory')
          const stat = await fs.promises.stat(real)
          if (!stat.isFile()) throw new Error('not a regular file')
          if (stat.size > MAX_HTML_ARTIFACT_BYTES) {
            await removeArtifactDir(artifactDir)
            return errorResult('limit', `generated HTML is ${stat.size} bytes, over the ${MAX_HTML_ARTIFACT_BYTES}-byte limit`)
          }
          const rel = path.relative(cwdReal, real)
          const displayPath = rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
            ? rel.split(path.sep).join('/')
            : real
          html.push({
            name,
            mime_type: 'text/html',
            path: displayPath,
          })
        } catch (error) {
          await removeArtifactDir(artifactDir)
          return errorResult('invalid', `execute_python returned an invalid HTML artifact: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (images.length === 0 && html.length === 0) await removeArtifactDir(artifactDir)

      return {
        ok: typeof result.ok === 'boolean' ? result.ok : false,
        exit_code: result.exit_code ?? null,
        stdout: typeof result.stdout === 'string' ? result.stdout : '',
        stderr: typeof result.stderr === 'string' ? result.stderr : '',
        images,
        html,
      }
    },
  }))
}
