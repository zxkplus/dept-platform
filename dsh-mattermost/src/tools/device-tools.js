/**
 * deploy_1 device tools backed by `bot/device_access.py` through the controlled Python bridge.
 *
 * Read tools are always available (subject to DEPLOY1_HOST configuration).  The two write/trial tools
 * are always registered and visible, but their execution requires the *current turn's* Mattermost
 * trigger user (resolved ONLY through the identity tracker; never `sessions.trigger`) to be in
 * `writeUsers`.  Missing actor, non-hosted/sub-agent sessions, empty writeUsers and unauthorized
 * users are rejected before any bridge/device call.  The bridge re-checks the same actor against
 * `SUPERAGENT_WRITE_USERS`.  `dry_run=true` requires authorization too.
 *
 * Device semantics (expected_revision, protected fields, backup, dry-run, trial-never-saves) stay in
 * `DeviceAccess`; this wrapper only validates types/ranges and forwards arguments unchanged.
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { RESULT_SCHEMA, errorResult, renderResult } from './common.js'
import { isWriteUserAuthorized } from './identity.js'

export const DEVICE_CONTAINERS = Object.freeze(['profilometer-measurement', 'measure-v2'])
export const TRIAL_ROLES = Object.freeze(['localization', 'direction', 'measurement', 'search'])
export const JOB_KINDS = Object.freeze(['localization_preview', 'run'])
const ID_RE = /^[A-Za-z0-9_-]{1,96}$/
const DEFAULT_DEVICE_READ_TIMEOUT_MS = 30000
const DEFAULT_DEVICE_WRITE_TIMEOUT_MS = 120000

function isValidId(value) {
  return typeof value === 'string' && ID_RE.test(value)
}

function parseIntArg(args, key, fallback, minimum, maximum, { required = false } = {}) {
  const value = args?.[key]
  if (value === undefined || value === null) {
    if (required) return { error: errorResult('invalid', `${key} is required`) }
    return { value: fallback }
  }
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    return { error: errorResult('invalid', `${key} must be an integer between ${minimum} and ${maximum}`) }
  }
  return { value }
}

function validateChanges(value, required) {
  if (value === undefined || value === null) {
    if (required) return errorResult('invalid', 'changes must be a non-empty list')
    return undefined
  }
  if (!Array.isArray(value)) return errorResult('invalid', 'changes must be a list')
  if (required && value.length === 0) return errorResult('invalid', 'changes must be a non-empty list')
  for (const change of value) {
    if (!change || typeof change !== 'object' || typeof change.path !== 'string' || !change.path.trim()
      || !Object.hasOwn(change, 'value')) {
      return errorResult('invalid', 'each change must contain path and value')
    }
  }
  return undefined
}

function writeAudit(logger, fields) {
  if (typeof logger?.info !== 'function') return
  const parts = [
    `tool=${fields.tool}`,
    `user=${fields.user ?? 'unknown'}`,
    `model=${fields.model ?? '-'}`,
    `outcome=${fields.outcome}`,
  ]
  if (fields.dryRun !== undefined) parts.push(`dry_run=${fields.dryRun}`)
  if (fields.code) parts.push(`code=${fields.code}`)
  if (fields.reason) parts.push(`reason=${fields.reason}`)
  if (fields.changed !== undefined) parts.push(`changed=${fields.changed}`)
  if (fields.backup) parts.push(`backup=${fields.backup}`)
  if (fields.role) parts.push(`role=${fields.role}`)
  if (fields.jobState) parts.push(`job_state=${fields.jobState}`)
  if (fields.trialProjectId) parts.push(`trial_project=${fields.trialProjectId}`)
  // Deliberately never log change values, tokens, SSH keys or the full request.
  logger.info(`[business-tools] deploy_1 write ${parts.join(' ')}`)
}

/**
 * Register the 10 read + 2 write deploy_1 tools.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ bridge: { call: Function }, tracker: object, writeUsers: string[], timeouts?: object, logger?: object }} options
 */
export function registerDeviceTools(ctx, { bridge, tracker, writeUsers, timeouts = {}, logger = ctx.logger }) {
  const readTimeoutMs = timeouts.deviceReadMs ?? DEFAULT_DEVICE_READ_TIMEOUT_MS
  const writeTimeoutMs = timeouts.deviceWriteMs ?? DEFAULT_DEVICE_WRITE_TIMEOUT_MS

  const read = async (op, args, exec) => {
    const response = await bridge.call(op, args, { timeoutMs: readTimeoutMs, signal: exec?.signal })
    if (!response.ok) return errorResult(response.error.code, response.error.message)
    return response.result
  }

  const authorizeWriter = (exec) => {
    const actor = tracker.resolveActor(exec)
    if (!actor) return { actor: undefined, reason: 'no_actor' }
    if (!isWriteUserAuthorized(actor.userId, writeUsers)) return { actor, reason: 'not_write_user' }
    return { actor, reason: 'ok' }
  }

  const registerRead = ({ name, description, parameters, op, validate, buildArgs }) => {
    ctx.tools.register(defineTool({
      name,
      description,
      parameters,
      output: { schema: RESULT_SCHEMA, render: renderResult },
      isConcurrencySafe: () => true,
      execute: async (args, exec) => {
        const validationError = validate?.(args)
        if (validationError) return validationError
        return await read(op, buildArgs ? buildArgs(args) : (args ?? {}), exec)
      },
    }))
  }

  registerRead({
    name: 'deploy1_system_status',
    description: '只读：查询 deploy_1 测量服务 /api/measurement/v1/system/status（版本、数据库、相机状态等实时数据）。',
    parameters: {},
    op: 'device.system_status',
    buildArgs: () => ({}),
  })

  registerRead({
    name: 'deploy1_docker_ps',
    description: '只读：列出 deploy_1 上的 Docker 容器（名称|状态|镜像）。',
    parameters: {},
    op: 'device.docker_ps',
    buildArgs: () => ({}),
  })

  registerRead({
    name: 'deploy1_docker_logs',
    description: '只读：读取 deploy_1 上指定测量服务容器最近若干行带时间戳的日志；只能读取两个允许的业务容器。',
    parameters: {
      container: { type: 'string', required: true, enum: [...DEVICE_CONTAINERS], description: 'Allowed deploy_1 container.' },
      tail: { type: 'integer', description: 'Number of trailing lines (1-200, default 80).' },
    },
    op: 'device.docker_logs',
    validate: (args) => {
      if (!DEVICE_CONTAINERS.includes(args.container)) return errorResult('invalid', 'container is not an allowed deploy_1 container')
      const tail = parseIntArg(args, 'tail', 80, 1, 200)
      return tail.error
    },
    buildArgs: (args) => {
      const tail = parseIntArg(args, 'tail', 80, 1, 200)
      return { container: args.container, tail: tail.value }
    },
  })

  registerRead({
    name: 'deploy1_disk',
    description: '只读：查看 deploy_1 的根分区与 /data 磁盘使用情况。',
    parameters: {},
    op: 'device.disk',
    buildArgs: () => ({}),
  })

  registerRead({
    name: 'deploy1_uptime',
    description: '只读：查看 deploy_1 的运行时间和负载。',
    parameters: {},
    op: 'device.uptime',
    buildArgs: () => ({}),
  })

  registerRead({
    name: 'deploy1_list_models',
    description: '只读：列出 deploy_1 测量服务中的瓶型/配方模型概要（id、name、revision、updatedAt、readiness）。',
    parameters: {},
    op: 'device.list_models',
    buildArgs: () => ({}),
  })

  registerRead({
    name: 'deploy1_list_runs',
    description: '只读：列出某个模型在 deploy_1 的历史检测运行，按开始时间倒序。',
    parameters: {
      model_id: { type: 'string', required: true, description: 'Model id.' },
      limit: { type: 'integer', description: 'Maximum runs (1-100, default 20).' },
    },
    op: 'device.list_runs',
    validate: (args) => {
      if (!isValidId(args.model_id)) return errorResult('invalid', 'model_id is not a valid identifier')
      return parseIntArg(args, 'limit', 20, 1, 100).error
    },
    buildArgs: (args) => {
      const limit = parseIntArg(args, 'limit', 20, 1, 100)
      return { model_id: args.model_id, limit: limit.value }
    },
  })

  registerRead({
    name: 'deploy1_get_run',
    description: '只读：按 run_id 读取 deploy_1 的一次历史检测运行摘要（状态、步骤、起止时间、错误、结果/日志数）。'
      + '运行失败时先看 diagnosis：primary 为根因诊断，rootCauses 为全部根因，chain 按根因→下游顺序排列，'
      + 'invalidFrames 列出无效帧，evidence 汇总 run/item/frame/tool/job/capture/trace 等证据 ID；'
      + '每条诊断含 code、message、stage、severity、itemID、outputID、frameIndex、captureID、jobID、traceID、'
      + 'toolID、toolName、toolKind、targetID、rootCause、details。'
      + '旧运行没有 diagnostics 时不返回 diagnosis，此时应说明诊断缺口，不要从 search_items 或 algorithm_failures 推断根因；'
      + 'search_items 仍含逐帧搜索候选的帧号、角度、匹配分、qualified、逐帧测量值与失败原因，以及失败算法节点的工具名和原因。'
      + '匹配分和 qualified 只表示搜索定位是否合格，不等于测量有效；'
      + '遇到“N / M 帧有效”时先用 diagnosis.invalidFrames（旧运行用 search_items 的 candidates）定位帧，不要从有效帧数量猜是哪一帧；'
      + '可附最后若干条日志。',
    parameters: {
      run_id: { type: 'string', required: true, description: 'Run id.' },
      tail_logs: { type: 'integer', description: 'Number of trailing log lines (0-50, default 0).' },
    },
    op: 'device.get_run',
    validate: (args) => {
      if (!isValidId(args.run_id)) return errorResult('invalid', 'run_id is not a valid identifier')
      return parseIntArg(args, 'tail_logs', 0, 0, 50).error
    },
    buildArgs: (args) => {
      const tail = parseIntArg(args, 'tail_logs', 0, 0, 50)
      return { run_id: args.run_id, tail_logs: tail.value }
    },
  })

  registerRead({
    name: 'deploy1_get_gantt_data',
    description: '只读：为甘特图提取一次 deploy_1 记录的软件→算法侧调用时间行（每条含 label/kind、ss/se/cl/tm/sv 与提交/计算/归档毫秒），不返回完整日志。用户要求捞记录画甘特图时，优先用它取数。',
    parameters: {
      run_id: { type: 'string', required: true, description: 'Run id.' },
    },
    op: 'device.gantt_data',
    validate: (args) => (isValidId(args.run_id) ? undefined : errorResult('invalid', 'run_id is not a valid identifier')),
    buildArgs: (args) => ({ run_id: args.run_id }),
  })

  registerRead({
    name: 'deploy1_get_model',
    description: '只读：读取 deploy_1 上某个机台模型/配方概要（revision、瓶型参数、测量项索引、search 参数集合及 JSON Pointer 路径）；写模型前先用它取 revision。',
    parameters: {
      model_id: { type: 'string', required: true, description: 'Model id.' },
    },
    op: 'device.get_model',
    validate: (args) => (isValidId(args.model_id) ? undefined : errorResult('invalid', 'model_id is not a valid identifier')),
    buildArgs: (args) => ({ model_id: args.model_id }),
  })

  registerRead({
    name: 'deploy1_read_model',
    description: '只读：按 JSON Pointer 读取 deploy_1 模型/配方中的一段配置；path 为空时返回模型概要，过大内容会被截断。',
    parameters: {
      model_id: { type: 'string', required: true, description: 'Model id.' },
      path: { type: 'string', description: 'JSON Pointer starting with /; empty returns the summary.' },
    },
    op: 'device.read_model',
    validate: (args) => {
      if (!isValidId(args.model_id)) return errorResult('invalid', 'model_id is not a valid identifier')
      if (args.path !== undefined && (typeof args.path !== 'string' || args.path.includes('\0'))) {
        return errorResult('invalid', 'path must be a string without NUL bytes')
      }
      return undefined
    },
    buildArgs: (args) => ({
      model_id: args.model_id,
      ...(args.path !== undefined ? { path: args.path } : {}),
    }),
  })

  ctx.tools.register(defineTool({
    name: 'deploy1_update_model',
    description: '读写（需写权限）：修改 deploy_1 机台模型/配方并整模保存。必须带当前 expected_revision；changes 是 JSON Pointer 路径与值；'
      + '写入前自动备份旧模型；保护字段不可写；dry_run=true 只返回差异、不保存（同样需要写权限）。',
    parameters: {
      model_id: { type: 'string', required: true, description: 'Model id.' },
      expected_revision: { type: 'integer', required: true, description: 'Current model revision for optimistic locking.' },
      dry_run: { type: 'boolean', description: 'Return the diff without saving (still requires write permission).' },
      changes: { type: 'json', required: true, description: 'Non-empty array of {path, value}; path is a JSON Pointer.' },
    },
    output: { schema: RESULT_SCHEMA, render: renderResult },
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const auth = authorizeWriter(exec)
      if (auth.reason !== 'ok') {
        writeAudit(logger, {
          tool: 'deploy1_update_model', user: auth.actor?.userId, model: args?.model_id, outcome: 'denied',
          code: 'unauthorized', reason: auth.reason, dryRun: args?.dry_run,
        })
        return errorResult('unauthorized', 'model writes require an authorized user')
      }
      const actor = auth.actor
      if (!isValidId(args.model_id)) return errorResult('invalid', 'model_id is not a valid identifier')
      if (!Number.isInteger(args.expected_revision)) return errorResult('invalid', 'expected_revision must be an integer')
      if (args.dry_run !== undefined && typeof args.dry_run !== 'boolean') return errorResult('invalid', 'dry_run must be a boolean')
      const changesError = validateChanges(args.changes, true)
      if (changesError) return changesError
      const dryRun = args.dry_run === true
      const response = await bridge.call('device.update_model', {
        model_id: args.model_id,
        expected_revision: args.expected_revision,
        dry_run: dryRun,
        changes: args.changes,
      }, {
        timeoutMs: writeTimeoutMs,
        signal: exec?.signal,
        actor: { mattermostUserId: actor.userId },
      })
      if (!response.ok) {
        writeAudit(logger, { tool: 'deploy1_update_model', user: actor.userId, model: args.model_id, outcome: 'error', code: response.error.code, dryRun })
        return errorResult(response.error.code, response.error.message)
      }
      writeAudit(logger, {
        tool: 'deploy1_update_model', user: actor.userId, model: args.model_id, outcome: 'ok', dryRun,
        changed: response.result.changed, backup: response.result.backup,
      })
      return response.result
    },
  }))

  ctx.tools.register(defineTool({
    name: 'deploy1_trial_model',
    description: '试算工作台（需写权限）：用当前模型的算法工程和某个历史运行的归档图，在独立试算工程里离线试算，不修改/保存模型；'
      + 'changes 使用与 deploy1_update_model 相同的模型 JSON Pointer 路径；role=measurement/search 需要 item_id；direction 需要显式 image_index。',
    parameters: {
      model_id: { type: 'string', required: true, description: 'Model id.' },
      run_id: { type: 'string', required: true, description: 'Historical run id.' },
      role: { type: 'string', required: true, enum: [...TRIAL_ROLES], description: 'Trial role.' },
      image_index: { type: 'integer', description: 'Archived run image index (>=0).' },
      item_id: { type: 'string', description: 'Measurement/search item id, when required by the role.' },
      changes: { type: 'json', description: 'Optional array of {path, value} using model JSON Pointer paths.' },
      job_kind: { type: 'string', enum: [...JOB_KINDS], description: 'Job kind (default derived from role).' },
    },
    output: { schema: RESULT_SCHEMA, render: renderResult },
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const auth = authorizeWriter(exec)
      if (auth.reason !== 'ok') {
        writeAudit(logger, {
          tool: 'deploy1_trial_model', user: auth.actor?.userId, model: args?.model_id, outcome: 'denied',
          code: 'unauthorized', reason: auth.reason, role: args?.role,
        })
        return errorResult('unauthorized', 'model writes require an authorized user')
      }
      const actor = auth.actor
      if (!isValidId(args.model_id)) return errorResult('invalid', 'model_id is not a valid identifier')
      if (!isValidId(args.run_id)) return errorResult('invalid', 'run_id is not a valid identifier')
      if (!TRIAL_ROLES.includes(args.role)) return errorResult('invalid', 'role must be localization, direction, measurement, or search')
      if (args.image_index !== undefined && (!Number.isInteger(args.image_index) || args.image_index < 0)) {
        return errorResult('invalid', 'image_index must be a non-negative integer')
      }
      if (args.item_id !== undefined && (typeof args.item_id !== 'string' || args.item_id.includes('\0'))) {
        return errorResult('invalid', 'item_id must be a string without NUL bytes')
      }
      if (args.job_kind !== undefined && !JOB_KINDS.includes(args.job_kind)) {
        return errorResult('invalid', 'job_kind must be localization_preview or run')
      }
      const changesError = validateChanges(args.changes, false)
      if (changesError) return changesError
      const payload = {
        model_id: args.model_id,
        run_id: args.run_id,
        role: args.role,
        ...(args.image_index !== undefined ? { image_index: args.image_index } : {}),
        ...(args.item_id !== undefined ? { item_id: args.item_id } : {}),
        ...(args.changes !== undefined ? { changes: args.changes } : {}),
        ...(args.job_kind !== undefined ? { job_kind: args.job_kind } : {}),
      }
      const response = await bridge.call('device.trial_model', payload, {
        timeoutMs: writeTimeoutMs,
        signal: exec?.signal,
        actor: { mattermostUserId: actor.userId },
      })
      if (!response.ok) {
        writeAudit(logger, { tool: 'deploy1_trial_model', user: actor.userId, model: args.model_id, outcome: 'error', code: response.error.code, role: args.role })
        return errorResult(response.error.code, response.error.message)
      }
      writeAudit(logger, {
        tool: 'deploy1_trial_model', user: actor.userId, model: args.model_id, outcome: 'ok', role: args.role,
        jobState: response.result.job_state, trialProjectId: response.result.trial_project_id,
      })
      return response.result
    },
  }))
}
