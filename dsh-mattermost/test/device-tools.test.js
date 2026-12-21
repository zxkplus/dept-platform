import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../src/tools/index.js'
import { DEFAULT_TOOL_ALLOW } from '../src/router.js'

const READ_TOOLS = [
  'deploy1_system_status', 'deploy1_docker_ps', 'deploy1_docker_logs', 'deploy1_disk', 'deploy1_uptime',
  'deploy1_list_models', 'deploy1_list_runs', 'deploy1_get_run', 'deploy1_get_model', 'deploy1_read_model',
]
const WRITE_TOOLS = ['deploy1_update_model', 'deploy1_trial_model']
const ALL_TOOLS = [...READ_TOOLS, ...WRITE_TOOLS]
const SESSION_ID = 'session-1'
const USER_ID = 'alice'

function message(userId, seq) {
  return {
    id: `msg-${seq}`,
    source: { kind: 'im' },
    content: [{ type: 'text', text: `<im-trigger v="1" user="${userId}" seq="${seq}" />\n<im-message seq="${seq}">hi</im-message>` }],
  }
}

function makeCtx({ cwd, records = new Map([[SESSION_ID, { sessionId: SESSION_ID, bindings: [{ chat: 'mattermost:bot|chan-1', home: true, writable: true }], composition: { cwd } }]]) } = {}) {
  const tools = []
  const listeners = new Map()
  const audits = []
  const im = {
    sessions: {
      get(sessionId) { return records.get(sessionId) },
      of(sessionId) { return records.get(sessionId) },
      get trigger() {
        return () => { throw new Error('sessions.trigger must not be used by device tools') }
      },
    },
  }
  const ctx = {
    tools: { register(definition) { tools.push(definition) } },
    im,
    logger: {
      info(line) { audits.push(String(line)) },
      warn(line) { audits.push(String(line)) },
    },
    on(event, listener, options) {
      const list = listeners.get(event) ?? []
      list.push({ listener, options })
      listeners.set(event, list)
    },
    effect(factory) { return factory() },
  }
  const emit = (event, ...args) => {
    for (const { listener } of listeners.get(event) ?? []) listener(...args)
  }
  return { ctx, tools, audits, emit, records }
}

function fakeBridge(handler) {
  const calls = []
  return {
    calls,
    async call(op, args, options) {
      calls.push({ op, args, options })
      return await handler(op, args, options)
    },
  }
}

function setup(t, { handler, writeUsers = [USER_ID], records } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-device-tools-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const { ctx, tools, audits, emit, records: recordsMap } = makeCtx({ cwd: dir, records })
  const bridge = fakeBridge(handler ?? (async (op) => ({
    ok: true,
    result: { ok: true, tool: op.replace('device.', 'deploy1_'), device: 'deploy_1', fetched_at: 't', ...opResult(op) },
  })))
  apply(ctx, {
    outboxDir: path.join(dir, 'outbox'),
    bridgeScript: path.join(dir, 'unused.py'),
    bridgeCwd: dir,
    writeUsers,
  }, { bridge })
  const claim = (userId = USER_ID, turn = 1, sessionId = SESSION_ID) => {
    emit('agent/inbox/claimed', {
      agent: { session: { id: sessionId } },
      message: message(userId, turn),
      turn,
    })
  }
  return {
    dir, ctx, tools, audits, emit, bridge, claim,
    tool: name => tools.find(definition => definition.name === name),
    exec: (sessionId = SESSION_ID) => ({ agent: { session: { id: sessionId } } }),
    records: recordsMap,
  }
}

function opResult(op) {
  if (op === 'device.system_status') return { data: { version: '1.2.3' } }
  if (op === 'device.docker_ps') return { containers: 'a|Up|img' }
  if (op === 'device.docker_logs') return { container: 'measure-v2', logs: 'log line' }
  if (op === 'device.disk') return { df: 'df' }
  if (op === 'device.uptime') return { uptime: 'up' }
  if (op === 'device.list_models') return { total: 1, items: [{ id: 'm1' }] }
  if (op === 'device.list_runs') return { model_id: 'm1', total: 0, items: [] }
  if (op === 'device.get_run') return { id: 'r1', status: 'done' }
  if (op === 'device.get_model') return { id: 'm1', revision: 81 }
  if (op === 'device.read_model') return { model_id: 'm1', path: '/name', value: 'x' }
  if (op === 'device.update_model') return { model_id: 'm1', revision: 81, changed: true, dry_run: true, changes: [] }
  if (op === 'device.trial_model') return { model_id: 'm1', run_id: 'r1', role: 'localization', job_state: 'succeeded', trial_project_id: 'trial-1', targets: [] }
  return {}
}

test('device tools register with the preset allow-list, including write tools behind runtime authorization', (t) => {
  const { tools } = setup(t)
  const names = tools.map(tool => tool.name)
  for (const name of ALL_TOOLS) assert.ok(names.includes(name), name)
  assert.equal(names.filter(name => name.startsWith('deploy1_')).length, ALL_TOOLS.length)
  for (const name of ALL_TOOLS) assert.ok(DEFAULT_TOOL_ALLOW.includes(name), name)
  for (const forbidden of ['bash', 'write', 'edit', 'read', 'glob', 'grep', 'shell', 'fetch']) {
    assert.ok(!DEFAULT_TOOL_ALLOW.includes(forbidden), forbidden)
  }
})

test('read-only deploy_1 tools dispatch with validated arguments and do not require an actor', async (t) => {
  const { tool, bridge, exec, claim } = setup(t)
  const results = []
  for (const name of READ_TOOLS) {
    const args = name === 'deploy1_docker_logs' ? { container: 'measure-v2', tail: 5 }
      : name === 'deploy1_list_runs' ? { model_id: 'm1', limit: 3 }
        : name === 'deploy1_get_run' ? { run_id: 'r1', tail_logs: 2 }
          : name === 'deploy1_get_model' ? { model_id: 'm1' }
            : name === 'deploy1_read_model' ? { model_id: 'm1', path: '/name' }
              : {}
    results.push(await tool(name).execute(args, exec()))
  }
  assert.equal(bridge.calls.length, READ_TOOLS.length)
  assert.ok(results.every(result => result.ok === true))
  assert.equal(bridge.calls.find(call => call.op === 'device.docker_logs').args.tail, 5)
  assert.equal(bridge.calls.find(call => call.op === 'device.list_runs').args.limit, 3)
  assert.equal(bridge.calls.find(call => call.op === 'device.get_run').args.tail_logs, 2)
  assert.equal(bridge.calls.find(call => call.op === 'device.read_model').args.path, '/name')
  assert.equal(bridge.calls.find(call => call.op === 'device.system_status').options.actor, undefined)

  const before = bridge.calls.length
  await assert.rejects(() => tool('deploy1_docker_logs').execute({ container: 'other' }, exec()), error => error.code === 'INVALID_ARGS')
  assert.equal((await tool('deploy1_docker_logs').execute({ container: 'measure-v2', tail: 0 }, exec())).error.code, 'invalid')
  assert.equal((await tool('deploy1_list_runs').execute({ model_id: 'bad id' }, exec())).error.code, 'invalid')
  assert.equal((await tool('deploy1_get_run').execute({ run_id: 'r1', tail_logs: 51 }, exec())).error.code, 'invalid')
  await assert.rejects(
    () => tool('deploy1_read_model').execute({ model_id: 'm1', path: 4 }, exec()),
    error => error.code === 'INVALID_ARGS',
  )
  assert.equal(bridge.calls.length, before)
  // An actor claim is not required for read-only tools, even after one exists.
  claim('bob')
  assert.equal((await tool('deploy1_system_status').execute({}, exec())).ok, true)
})

test('deploy1_update_model requires the claimed turn user, dry_run included, and sends actor to bridge', async (t) => {
  const { tool, bridge, exec, claim, audits } = setup(t)
  claim('alice', 1)
  const changes = [{ path: '/name', value: 'new-name' }]
  const ok = await tool('deploy1_update_model').execute({
    model_id: 'm1', expected_revision: 81, dry_run: true, changes,
  }, exec())
  assert.equal(ok.ok, true)
  assert.equal(ok.tool, 'deploy1_update_model')
  assert.equal(ok.dry_run, true)
  let call = bridge.calls.at(-1)
  assert.equal(call.op, 'device.update_model')
  assert.deepEqual(call.args, { model_id: 'm1', expected_revision: 81, dry_run: true, changes })
  assert.deepEqual(call.options.actor, { mattermostUserId: 'alice' })
  assert.ok(call.options.timeoutMs >= 120000)
  assert.ok(audits.some(line => line.includes('deploy1_update_model') && line.includes('user=alice') && line.includes('dry_run=true')))

  // Bob is not in writeUsers: denied even for dry_run; the bridge must not be called.
  claim('bob', 2)
  const before = bridge.calls.length
  const denied = await tool('deploy1_update_model').execute({
    model_id: 'm1', expected_revision: 81, dry_run: true, changes,
  }, exec())
  assert.deepEqual(denied, { ok: false, error: { code: 'unauthorized', message: 'model writes require an authorized user' } })
  assert.equal(bridge.calls.length, before)
  assert.ok(audits.some(line => line.includes('outcome=denied') && line.includes('code=unauthorized')))

  // Alice is authorized again only for her claimed turn; a stale turn/end clears the mapping.
  claim('alice', 3)
  assert.equal((await tool('deploy1_update_model').execute({ model_id: 'm1', expected_revision: 81, changes }, exec())).ok, true)
  call = bridge.calls.at(-1)
  assert.equal(call.args.dry_run, false)
  assert.equal(call.options.actor.mattermostUserId, 'alice')
  // Audit lines never contain the change value.
  assert.ok(!audits.join('\n').includes('new-name'))
})

test('write tools fail closed for missing trigger, non-hosted, sub-agent, empty writeUsers and malformed args', async (t) => {
  const { tool, bridge, exec, claim, emit } = setup(t)
  const args = { model_id: 'm1', expected_revision: 81, dry_run: true, changes: [{ path: '/name', value: 'x' }] }
  // No claimed turn at all.
  assert.equal((await tool('deploy1_update_model').execute(args, exec())).error.code, 'unauthorized')
  // Non-hosted session: the tracker ignores the claim and exact lookup rejects the tool call.
  assert.equal((await tool('deploy1_update_model').execute(args, exec('not-hosted'))).error.code, 'unauthorized')
  // Sub-agent session is never tracked even if the parent hosted session is active.
  claim('alice', 1)
  assert.equal((await tool('deploy1_update_model').execute(args, exec('child-session'))).error.code, 'unauthorized')
  // Turn end clears the active actor.
  emit('session/event', { id: SESSION_ID }, { type: 'turn/end', data: { turn: 1 } })
  assert.equal((await tool('deploy1_update_model').execute(args, exec())).error.code, 'unauthorized')
  assert.equal(bridge.calls.length, 0)

  // Authorized but semantically invalid arguments are rejected before the bridge.
  claim('alice', 2)
  const now = bridge.calls.length
  await assert.rejects(
    () => tool('deploy1_update_model').execute({ ...args, expected_revision: '81' }, exec()),
    error => error.code === 'INVALID_ARGS',
  )
  assert.equal((await tool('deploy1_update_model').execute({ ...args, changes: [] }, exec())).error.code, 'invalid')
  assert.equal((await tool('deploy1_update_model').execute({ ...args, changes: [{ path: '/name' }] }, exec())).error.code, 'invalid')
  await assert.rejects(
    () => tool('deploy1_update_model').execute({ ...args, dry_run: 'yes' }, exec()),
    error => error.code === 'INVALID_ARGS',
  )
  assert.equal(bridge.calls.length, now)

  // Empty writeUsers denies even the active user.
  const empty = setup(t, { writeUsers: [] })
  empty.claim('alice', 1)
  assert.equal((await empty.tool('deploy1_update_model').execute(args, empty.exec())).error.code, 'unauthorized')
  assert.equal(empty.bridge.calls.length, 0)
})

test('deploy1_trial_model requires authorization, forwards trial arguments and never saves a model', async (t) => {
  const { tool, bridge, exec, claim } = setup(t)
  const args = {
    model_id: 'm1', run_id: 'r1', role: 'measurement', image_index: 0, item_id: 'tooth-outer',
    changes: [{ path: '/name', value: 'trial' }], job_kind: 'run',
  }
  assert.equal((await tool('deploy1_trial_model').execute(args, exec())).error.code, 'unauthorized')
  claim('bob', 1)
  assert.equal((await tool('deploy1_trial_model').execute(args, exec())).error.code, 'unauthorized')
  assert.equal(bridge.calls.length, 0)

  claim('alice', 2)
  const result = await tool('deploy1_trial_model').execute(args, exec())
  assert.equal(result.ok, true)
  assert.equal(result.tool, 'deploy1_trial_model')
  const call = bridge.calls.at(-1)
  assert.equal(call.op, 'device.trial_model')
  assert.deepEqual(call.args, args)
  assert.deepEqual(call.options.actor, { mattermostUserId: 'alice' })
  assert.equal(call.options.timeoutMs >= 120000, true)
  // The wrapper only calls trial_model; it never calls update_model or any save path.
  assert.ok(bridge.calls.every(item => item.op === 'device.trial_model'))

  const minimal = await tool('deploy1_trial_model').execute({ model_id: 'm1', run_id: 'r1', role: 'localization' }, exec())
  assert.equal(minimal.ok, true)
  assert.deepEqual(bridge.calls.at(-1).args, { model_id: 'm1', run_id: 'r1', role: 'localization' })
})

test('write bridge errors are mapped once, without retry, and keep the error code', async (t) => {
  let calls = 0
  const { tool, exec, claim } = setup(t, {
    handler: async (op) => {
      calls++
      return { ok: false, error: { code: 'conflict', message: 'revision conflict: expected 81, current 82' } }
    },
  })
  claim('alice', 1)
  const result = await tool('deploy1_update_model').execute({
    model_id: 'm1', expected_revision: 81, changes: [{ path: '/name', value: 'x' }],
  }, exec())
  assert.deepEqual(result, { ok: false, error: { code: 'conflict', message: 'revision conflict: expected 81, current 82' } })
  assert.equal(calls, 1)
})
