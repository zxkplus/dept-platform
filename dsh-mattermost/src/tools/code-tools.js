/**
 * Read-only source-code tools backed by `bot/code_access.py` through the controlled Python bridge.
 *
 * The Python mirror allow-list, fixed git commands, sensitive-file guard and `repo/path:line`
 * behaviour are reused unchanged.  Tools never fall back to `fs`/shell access.
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { RESULT_SCHEMA, errorResult, renderResult } from './common.js'

/** Source mirrors exposed by `bot/code_access.CODE_REPOS`. */
export const CODE_REPOS = Object.freeze(['srv-profilometer-measurement', 'measure_project'])
const DEFAULT_CODE_TIMEOUT_MS = 30000

function parseOptionalInteger(args, key, fallback, minimum, maximum) {
  const value = args?.[key]
  if (value === undefined || value === null) return { value: fallback }
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    return { error: errorResult('invalid', `${key} must be an integer between ${minimum} and ${maximum}`) }
  }
  return { value }
}

/**
 * Register the four code tools.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context with `tools`.
 * @param {{ bridge: { call: Function }, timeouts?: { codeMs?: number } }} options
 */
export function registerCodeTools(ctx, { bridge, timeouts = {} }) {
  const timeoutMs = timeouts.codeMs ?? DEFAULT_CODE_TIMEOUT_MS

  const call = async (op, args, signal) => {
    const response = await bridge.call(op, args, { timeoutMs, signal })
    if (!response.ok) return errorResult(response.error.code, response.error.message)
    return response.result
  }

  ctx.tools.register(defineTool({
    name: 'search_code',
    description: '只读：在指定的源码仓库中做不区分大小写的字面搜索（git grep -F）。返回 repo/path/line/text；'
      + '请引用 repo/path:line 与 commit。query 是简短英文标识符或错误文本（1–160 字符）。',
    parameters: {
      query: { type: 'string', required: true, description: 'Literal search text (1-160 chars, single line).' },
      repo: { type: 'string', enum: [...CODE_REPOS], description: 'Repository mirror; omit to search all.' },
      max_results: { type: 'integer', description: 'Maximum results (1-25, default 12).' },
    },
    output: { schema: RESULT_SCHEMA, render: renderResult },
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 160
        || /[\r\n\0]/.test(args.query)) {
        return errorResult('invalid', 'query must be a single-line string of 1-160 characters')
      }
      const limit = parseOptionalInteger(args, 'max_results', 12, 1, 25)
      if (limit.error) return limit.error
      return await call('code.search', {
        query: args.query,
        ...(args.repo ? { repo: args.repo } : {}),
        max_results: limit.value,
      }, exec?.signal)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'read_code',
    description: '只读：按行号读取源码仓库 HEAD 版本的一个文件，返回带行号的 text、commit、total_lines；'
      + '每次最多 160 行/16000 字符。请引用 repo/path:line 与 commit。',
    parameters: {
      repo: { type: 'string', required: true, enum: [...CODE_REPOS], description: 'Repository mirror.' },
      path: { type: 'string', required: true, description: 'Repository-relative POSIX path.' },
      start_line: { type: 'integer', description: 'First line (>=1, default 1).' },
      end_line: { type: 'integer', description: 'Last line (>= start_line, default 80).' },
    },
    output: { schema: RESULT_SCHEMA, render: renderResult },
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      if (typeof args.path !== 'string' || !args.path.trim()) return errorResult('invalid', 'path is required')
      const start = parseOptionalInteger(args, 'start_line', 1, 1, 1_000_000)
      if (start.error) return start.error
      const end = parseOptionalInteger(args, 'end_line', 80, 1, 1_000_000)
      if (end.error) return end.error
      if (end.value < start.value) return errorResult('invalid', 'end_line must be >= start_line')
      return await call('code.read', {
        repo: args.repo,
        path: args.path,
        start_line: start.value,
        end_line: end.value,
      }, exec?.signal)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'list_code_files',
    description: '只读：按路径前缀列出源码仓库 HEAD 中的文件（git ls-tree），敏感文件会被过滤。',
    parameters: {
      repo: { type: 'string', required: true, enum: [...CODE_REPOS], description: 'Repository mirror.' },
      prefix: { type: 'string', description: 'Repository-relative prefix.' },
      limit: { type: 'integer', description: 'Maximum files (1-200, default 80).' },
    },
    output: { schema: RESULT_SCHEMA, render: renderResult },
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      if (args.prefix !== undefined && (typeof args.prefix !== 'string' || /[\r\n\0]/.test(args.prefix))) {
        return errorResult('invalid', 'prefix must be a single-line string')
      }
      const limit = parseOptionalInteger(args, 'limit', 80, 1, 200)
      if (limit.error) return limit.error
      return await call('code.list_files', {
        repo: args.repo,
        ...(args.prefix !== undefined ? { prefix: args.prefix } : {}),
        limit: limit.value,
      }, exec?.signal)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'repo_info',
    description: '只读：查看源码仓库 HEAD 的 commit、日期和提交说明；省略 repo 返回全部可用仓库。',
    parameters: {
      repo: { type: 'string', enum: [...CODE_REPOS], description: 'Repository mirror; omit for all.' },
    },
    output: { schema: RESULT_SCHEMA, render: renderResult },
    isConcurrencySafe: () => true,
    execute: async (args, exec) => await call('code.repo_info', {
      ...(args.repo ? { repo: args.repo } : {}),
    }, exec?.signal),
  }))
}
