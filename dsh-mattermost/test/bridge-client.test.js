import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildBridgeEnv, createBridgeClient } from '../src/tools/bridge-client.js'

function makeFixture(t, script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-bridge-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'bridge.py')
  fs.writeFileSync(file, script)
  return { dir, file }
}

function configFor(fixture, overrides = {}) {
  return {
    python: 'python3',
    bridgeScript: fixture.file,
    bridgeCwd: fixture.dir,
    writeUsers: ['alice', 'bob'],
    maxOutputBytes: 8192,
    ...overrides,
  }
}

const BASE_ENV = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  LANG: process.env.LANG,
  DEPT_CODE_DIR: '/tmp/code-mirror',
  SUPERAGENT_CODE_SANDBOX: '1',
  MATTERMOST_BOT_TOKEN: 'must-not-leak',
  DSH_HOME: '/tmp/dsh-home',
  DEEPSEEK_API_KEY: 'sk-must-not-leak',
  HTTP_PROXY: 'http://proxy.invalid',
}

test('bridge client forwards JSON, actor, limits and only the environment allow-list', async (t) => {
  const fixture = makeFixture(t, `
import json, os, sys
request = json.loads(sys.stdin.read())
print(json.dumps({"ok": True, "result": {"request": request, "env": dict(os.environ)}}, ensure_ascii=False))
`)
  const client = createBridgeClient(configFor(fixture), { baseEnv: BASE_ENV })
  const response = await client.call('code.search', { query: 'needle' }, {
    actor: { mattermostUserId: 'alice' }, limits: { maxAttachmentBytes: 123 }, timeoutMs: 5000,
  })
  assert.equal(response.ok, true)
  assert.deepEqual(response.result.request, {
    v: 1,
    op: 'code.search',
    args: { query: 'needle' },
    actor: { mattermostUserId: 'alice' },
    limits: { maxAttachmentBytes: 123 },
  })
  const env = response.result.env
  assert.equal(env.DEPT_CODE_DIR, '/tmp/code-mirror')
  assert.equal(env.SUPERAGENT_CODE_SANDBOX, '1')
  assert.equal(env.SUPERAGENT_WRITE_USERS, 'alice,bob')
  for (const key of ['MATTERMOST_BOT_TOKEN', 'DSH_HOME', 'DEEPSEEK_API_KEY', 'HTTP_PROXY']) {
    assert.equal(env[key], undefined, key)
  }
  // No secrets from the parent environment may even be present as keys.
  assert.equal(buildBridgeEnv(configFor(fixture), BASE_ENV).MATTERMOST_BOT_TOKEN, undefined)
  assert.equal(buildBridgeEnv({ writeUsers: [] }, BASE_ENV).SUPERAGENT_WRITE_USERS, '')
})

test('bridge client maps declared failures, malformed output and non-zero exits to structured errors', async (t) => {
  const fixture = makeFixture(t, `
import json, sys
request = json.loads(sys.stdin.read())
op = request["op"]
if op == "fail":
    print(json.dumps({"ok": False, "error": {"code": "unavailable", "message": "backend missing"}}))
elif op == "bad":
    print("this is not json")
elif op == "multi":
    print('{"ok":true,"result":{}}')
    print('{"ok":true,"result":{}}')
elif op == "exit":
    sys.stderr.write("boom token=leak\\n")
    sys.exit(3)
elif op == "wrong":
    print(json.dumps({"ok": "yes"}))
`)
  const client = createBridgeClient(configFor(fixture), { baseEnv: BASE_ENV })
  assert.deepEqual(await client.call('fail', {}), {
    ok: false, error: { code: 'unavailable', message: 'backend missing' },
  })
  assert.equal((await client.call('bad', {})).error.code, 'internal')
  assert.equal((await client.call('multi', {})).error.code, 'internal')
  const exited = await client.call('exit', {})
  assert.equal(exited.ok, false)
  assert.equal(exited.error.code, 'backend')
  assert.match(exited.error.message, /exit 3/)
  assert.match(exited.error.message, /boom token=leak/)
  assert.equal((await client.call('wrong', {})).error.code, 'internal')
})

test('bridge client enforces timeout, abort, output limit and missing runtime', async (t) => {
  const fixture = makeFixture(t, `
import sys, time
request = sys.stdin.read()
op = '"op": "sleep"' in request
if 'sleep' in request:
    time.sleep(10)
elif 'flood' in request:
    sys.stdout.write("x" * 5000)
`)
  const client = createBridgeClient(configFor(fixture, { maxOutputBytes: 512 }), { baseEnv: BASE_ENV })
  const started = Date.now()
  const timeout = await client.call('sleep', {}, { timeoutMs: 150 })
  assert.equal(timeout.ok, false)
  assert.equal(timeout.error.code, 'timeout')
  assert.ok(Date.now() - started < 3000)

  const controller = new AbortController()
  setTimeout(() => controller.abort(), 50)
  const aborted = await client.call('sleep', {}, { timeoutMs: 5000, signal: controller.signal })
  assert.equal(aborted.error.code, 'timeout')

  const preAborted = new AbortController()
  preAborted.abort()
  assert.equal((await client.call('sleep', {}, { signal: preAborted.signal })).error.code, 'timeout')

  const limited = await client.call('flood', {}, { timeoutMs: 5000 })
  assert.equal(limited.ok, false)
  assert.equal(limited.error.code, 'limit')

  const missing = createBridgeClient({ ...configFor(fixture), bridgeScript: path.join(fixture.dir, 'missing.py') }, { baseEnv: BASE_ENV })
  assert.equal((await missing.call('x', {})).error.code, 'unavailable')
  const badPython = createBridgeClient({ ...configFor(fixture), python: path.join(fixture.dir, 'no-such-python') }, { baseEnv: BASE_ENV })
  assert.equal((await badPython.call('x', {})).error.code, 'unavailable')
})
