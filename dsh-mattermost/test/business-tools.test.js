import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../src/tools/index.js'
import { inboundChatDirectory } from '../src/kb-tools.js'
import { DEFAULT_TOOL_ALLOW } from '../src/router.js'

const CHAT_KEY = 'mattermost:bot|chan-1'
const CHAT_DIR = inboundChatDirectory(CHAT_KEY)
const EXPECTED_TOOLS = [
  'search_code', 'read_code', 'list_code_files', 'repo_info', 'execute_python', 'read_attachment',
  'deploy1_system_status', 'deploy1_docker_ps', 'deploy1_docker_logs', 'deploy1_disk', 'deploy1_uptime',
  'deploy1_list_models', 'deploy1_list_runs', 'deploy1_get_run', 'deploy1_get_gantt_data', 'deploy1_get_model', 'deploy1_read_model',
  'deploy1_update_model', 'deploy1_trial_model',
]

function tempDir(t, prefix = 'mm-biz-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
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

function makeCtx({ cwd, chatKey = CHAT_KEY } = {}) {
  const tools = []
  const listeners = new Map()
  const im = {
    sessions: {
      get(sessionId) {
        if (sessionId !== 'session-1') return undefined
        return {
          sessionId,
          bindings: [{ chat: chatKey, home: true, writable: true }],
          composition: { cwd },
        }
      },
      of(sessionId) {
        return this.get(sessionId)
      },
      get trigger() {
        return () => {
          throw new Error('sessions.trigger must not be used by business tools')
        }
      },
    },
  }
  const ctx = {
    tools: { register(definition) { tools.push(definition) } },
    im,
    on(event, listener, options) {
      const list = listeners.get(event) ?? []
      list.push({ listener, options })
      listeners.set(event, list)
    },
    effect(factory) {
      return factory()
    },
  }
  return { ctx, tools, im }
}

const exec = (sessionId = 'session-1') => ({ agent: { session: { id: sessionId } } })

function baseConfig(dir, extra = {}) {
  return {
    outboxDir: path.join(dir, 'outbox'),
    bridgeCwd: dir,
    bridgeScript: path.join(dir, 'unused.py'),
    writeUsers: ['alice'],
    maxAttachmentBytes: 50 * 1024 * 1024,
    ...extra,
  }
}

test('business tools register with the preset allow-list and no generic fs/shell tools', (t) => {
  const dir = tempDir(t)
  const { ctx, tools } = makeCtx({ cwd: dir })
  const bridge = fakeBridge(async () => ({ ok: true, result: { ok: true } }))
  apply(ctx, baseConfig(dir), { bridge })
  assert.deepEqual(tools.map(tool => tool.name).sort(), [...EXPECTED_TOOLS].sort())
  for (const name of EXPECTED_TOOLS) assert.ok(DEFAULT_TOOL_ALLOW.includes(name), name)
  for (const forbidden of ['bash', 'write', 'edit', 'read', 'glob', 'grep', 'shell', 'fetch']) {
    assert.ok(!DEFAULT_TOOL_ALLOW.includes(forbidden), forbidden)
  }
})

test('code tools validate semantic ranges and pass bridge results/errors through', async (t) => {
  const dir = tempDir(t)
  const { ctx, tools } = makeCtx({ cwd: dir })
  const bridge = fakeBridge(async (op, args) => {
    if (op === 'code.repo_info') return { ok: true, result: { ok: true, repos: [{ repo: 'measure_project', commit: 'abc' }] } }
    if (op === 'code.search') return { ok: true, result: { ok: true, query: args.query, count: 0, results: [] } }
    return { ok: false, error: { code: 'unavailable', message: 'code access is not configured' } }
  })
  apply(ctx, baseConfig(dir), { bridge })
  const tool = (name) => tools.find(item => item.name === name)

  const search = await tool('search_code').execute({ query: 'needle', repo: 'measure_project', max_results: 5 }, exec())
  assert.deepEqual(search, { ok: true, query: 'needle', count: 0, results: [] })
  assert.equal(bridge.calls.at(-1).args.repo, 'measure_project')
  assert.equal(bridge.calls.at(-1).args.max_results, 5)

  const invalidRange = await tool('search_code').execute({ query: 'needle', max_results: 0 }, exec())
  assert.equal(invalidRange.error.code, 'invalid')
  const callsBefore = bridge.calls.length
  const invalidQuery = await tool('search_code').execute({ query: 'a\nb' }, exec())
  assert.equal(invalidQuery.error.code, 'invalid')
  assert.equal(bridge.calls.length, callsBefore)

  const badRead = await tool('read_code').execute({ repo: 'measure_project', path: 'a.py', start_line: 10, end_line: 2 }, exec())
  assert.equal(badRead.error.code, 'invalid')
  assert.equal(bridge.calls.length, callsBefore)

  const info = await tool('repo_info').execute({}, exec())
  assert.deepEqual(info.repos, [{ repo: 'measure_project', commit: 'abc' }])
  const unavailable = await tool('read_code').execute({ repo: 'measure_project', path: 'a.py' }, exec())
  assert.deepEqual(unavailable, { ok: false, error: { code: 'unavailable', message: 'code access is not configured' } })
  const listing = await tool('list_code_files').execute({ repo: 'measure_project' }, exec())
  assert.equal(listing.error.code, 'unavailable')
})

test('execute_python places validated images under outbox/artifacts and cleans up on failure', async (t) => {
  const dir = tempDir(t)
  const { ctx, tools, im } = makeCtx({ cwd: dir })
  const captured = []
  const bridge = fakeBridge(async (op, args) => {
    if (op !== 'python.run') throw new Error(`unexpected op ${op}`)
    captured.push(args)
    if (args.code.includes('bad-mime')) {
      fs.writeFileSync(path.join(args.artifact_dir, 'chart.png'), 'not really a png')
      return { ok: true, result: { ok: true, exit_code: 0, stdout: '', stderr: '', images: [{ name: 'chart.png', mime_type: 'image/jpeg', width: 1, height: 1 }] } }
    }
    if (args.code.includes('no-image')) {
      return { ok: true, result: { ok: true, exit_code: 0, stdout: '42', stderr: '', images: [] } }
    }
    if (args.code.includes('html-only')) {
      fs.writeFileSync(path.join(args.artifact_dir, 'chart.html'), '<html>chart</html>')
      return {
        ok: true,
        result: {
          ok: true, exit_code: 0, stdout: 'ok', stderr: '',
          images: [],
          html: [{ name: 'chart.html', mime_type: 'text/html', path: 'chart.html' }],
        },
      }
    }
    fs.writeFileSync(path.join(args.artifact_dir, 'chart.png'), Buffer.from('png-bytes'))
    return {
      ok: true,
      result: {
        ok: true, exit_code: 0, stdout: 'ok', stderr: '',
        images: [{ name: 'chart.png', mime_type: 'image/png', width: 640, height: 480, path: 'chart.png' }],
      },
    }
  })
  apply(ctx, baseConfig(dir), { bridge })
  const tool = tools.find(item => item.name === 'execute_python')

  const result = await tool.execute({ code: 'print("ok")', timeout: 10 }, exec())
  assert.equal(result.ok, true)
  assert.equal(result.exit_code, 0)
  assert.equal(result.images.length, 1)
  assert.match(result.images[0].path, /^outbox\/artifacts\/[0-9a-f-]+\/chart\.png$/)
  const artifactFile = path.join(dir, result.images[0].path)
  assert.equal(fs.readFileSync(artifactFile, 'utf8'), 'png-bytes')
  const artifactDir = captured[0].artifact_dir
  assert.ok(artifactDir.startsWith(path.join(dir, 'outbox', 'artifacts') + path.sep))
  assert.equal(captured[0].timeout, 10)
  assert.equal(im.sessions.get('session-1').composition.cwd, dir)

  const noImage = await tool.execute({ code: 'print("no-image")' }, exec())
  assert.deepEqual(noImage.images, [])
  assert.equal(fs.existsSync(captured.at(-1).artifact_dir), false)

  const htmlOnly = await tool.execute({ code: 'print("html-only")' }, exec())
  assert.equal(htmlOnly.ok, true)
  assert.deepEqual(htmlOnly.images, [])
  assert.equal(htmlOnly.html.length, 1)
  assert.match(htmlOnly.html[0].path, /^outbox\/artifacts\/[0-9a-f-]+\/chart\.html$/)
  assert.equal(fs.readFileSync(path.join(dir, htmlOnly.html[0].path), 'utf8'), '<html>chart</html>')

  const bad = await tool.execute({ code: 'bad-mime' }, exec())
  assert.equal(bad.error.code, 'invalid')
  assert.equal(fs.existsSync(captured.at(-1).artifact_dir), false)

  const before = bridge.calls.length
  const nonHosted = await tool.execute({ code: 'print(1)' }, exec('not-hosted'))
  assert.equal(nonHosted.error.code, 'unavailable')
  assert.equal(bridge.calls.length, before)
  const tooLong = await tool.execute({ code: 'x'.repeat(20001) }, exec())
  assert.equal(tooLong.error.code, 'invalid')
  assert.equal(bridge.calls.length, before)
})

test('execute_python removes artifacts when the bridge reports failure', async (t) => {
  const dir = tempDir(t)
  const { ctx, tools } = makeCtx({ cwd: dir })
  let artifactDir
  const bridge = fakeBridge(async (op, args) => {
    artifactDir = args.artifact_dir
    fs.writeFileSync(path.join(args.artifact_dir, 'partial.png'), 'partial')
    return { ok: false, error: { code: 'timeout', message: 'tool call timed out' } }
  })
  apply(ctx, baseConfig(dir), { bridge })
  const tool = tools.find(item => item.name === 'execute_python')
  const result = await tool.execute({ code: 'print(1)' }, exec())
  assert.equal(result.error.code, 'timeout')
  assert.equal(fs.existsSync(artifactDir), false)
})

test('read_attachment reuses the inbound chat boundary and returns structured extraction results', async (t) => {
  const dir = tempDir(t)
  const other = inboundChatDirectory('mattermost:bot|chan-2')
  const chatDir = path.join(dir, '.dsh', 'im', CHAT_DIR)
  fs.mkdirSync(chatDir, { recursive: true })
  fs.mkdirSync(path.join(dir, '.dsh', 'im', other), { recursive: true })
  fs.writeFileSync(path.join(chatDir, 'report.pdf'), '%PDF-fake')
  fs.writeFileSync(path.join(dir, '.dsh', 'im', other, 'other.pdf'), '%PDF-other')
  fs.writeFileSync(path.join(chatDir, 'photo.png'), 'not-a-real-image')
  const outside = path.join(dir, 'outside.pdf')
  fs.writeFileSync(outside, '%PDF-outside')
  const { ctx, tools } = makeCtx({ cwd: dir })
  const bridge = fakeBridge(async (op, args) => {
    if (op !== 'chat.extract_text') throw new Error(`unexpected op ${op}`)
    return {
      ok: true,
      result: {
        ok: true, path: args.display_path, name: args.name, extension: args.extension,
        bytes: args.path.endsWith('report.pdf') ? 9 : 1, text: 'extracted body', note: '',
      },
    }
  })
  apply(ctx, baseConfig(dir, { maxAttachmentBytes: 1024 }), { bridge })
  const tool = tools.find(item => item.name === 'read_attachment')

  const ok = await tool.execute({ path: '.dsh/im/' + CHAT_DIR + '/report.pdf' }, exec())
  assert.equal(ok.ok, true)
  assert.equal(ok.path, `.dsh/im/${CHAT_DIR}/report.pdf`)
  assert.equal(ok.text, 'extracted body')
  assert.equal(ok.name, 'report.pdf')
  assert.equal(ok.extension, 'pdf')
  const call = bridge.calls.at(-1)
  assert.equal(call.op, 'chat.extract_text')
  assert.equal(call.args.allowed_root, fs.realpathSync(chatDir))
  assert.equal(call.args.path, fs.realpathSync(path.join(chatDir, 'report.pdf')))
  assert.deepEqual(call.args.display_path, `.dsh/im/${CHAT_DIR}/report.pdf`)

  const callsBefore = bridge.calls.length
  for (const bad of [
    `.dsh/im/${other}/other.pdf`,
    outside,
    `.dsh/im/${CHAT_DIR}/photo.png`,
    `.dsh/im/${CHAT_DIR}/missing.pdf`,
    '../outside.pdf',
  ]) {
    const result = await tool.execute({ path: bad }, exec())
    assert.equal(result.ok, false, bad)
    assert.equal(result.error.code, 'invalid', bad)
  }
  assert.equal(bridge.calls.length, callsBefore)

  fs.writeFileSync(path.join(chatDir, 'big.pdf'), 'x'.repeat(2048))
  const tooBig = await tool.execute({ path: `.dsh/im/${CHAT_DIR}/big.pdf` }, exec())
  assert.equal(tooBig.error.code, 'limit')
  assert.equal(bridge.calls.length, callsBefore)

  const unhosted = await tool.execute({ path: `.dsh/im/${CHAT_DIR}/report.pdf` }, exec('other-session'))
  assert.equal(unhosted.error.code, 'invalid')

  const backend = fakeBridge(async () => ({ ok: false, error: { code: 'unavailable', message: 'extractor missing' } }))
  const second = makeCtx({ cwd: dir })
  apply(second.ctx, baseConfig(dir), { bridge: backend })
  const failed = await second.tools.find(item => item.name === 'read_attachment').execute({ path: `.dsh/im/${CHAT_DIR}/report.pdf` }, exec())
  assert.deepEqual(failed, { ok: false, error: { code: 'unavailable', message: 'extractor missing' } })
})
