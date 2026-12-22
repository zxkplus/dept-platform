import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { h } from '@deepseek-ai/satori-element'
import {
  apply, Config as RouterConfig, createMessageHandler, createSendGuard, DEFAULT_TOOL_ALLOW, threadTargetOf,
  triggerHeader,
} from '../src/router.js'
import { EvidenceStore } from '../src/evidence.js'
import { pathToFileURL } from 'node:url'

const baseConfig = {
  agentPreset: 'mattermost-bot',
  provider: 'deepseek-official',
  model: 'deepseek-flash',
  cwd: '/tmp/work',
  delivery: 'followup',
  restrict: { allow: ['im_reply', 'kb_search'] },
  outboxDir: '/tmp/outbox',
  allowedPlatforms: ['mattermost'],
  maxInlineBytes: 100,
}

function fakeIm() {
  const ensured = []
  const delivered = []
  return {
    ensured,
    delivered,
    sessions: {
      async ensure(spec) {
        ensured.push(spec)
        return { sessionId: `im-test-${ensured.length}`, ...spec }
      },
      async deliver(target, delivery) {
        delivered.push({ target, delivery })
      },
    },
  }
}

function messageFixture(overrides = {}) {
  return {
    key: 'mattermost:bot-id|post-1',
    id: 'post-1',
    chat: { key: 'mattermost:bot-id|chan-1', ref: { id: 'chan-1', type: 'group' }, bot: 'mattermost:bot-id', source: 'im-connector:bot' },
    thread: { id: 'root-1', root: 'root-1' },
    sender: { id: 'user-1', name: 'tester' },
    seq: 7,
    addressed: true,
    ...overrides,
  }
}

const bot = { id: 'mattermost:bot-id', platform: 'mattermost' }
const source = { id: 'im-connector:bot', bot: 'mattermost:bot-id', chats: ['chan-1'], users: [], writable: true, store: 'all' }

test('thread key is deterministic per chat and thread root', () => {
  const a = threadTargetOf(messageFixture())
  const b = threadTargetOf(messageFixture({ id: 'post-2', key: 'mattermost:bot-id|post-2' }))
  const c = threadTargetOf(messageFixture({ key: 'mattermost:bot-id|post-3' }))
  assert.equal(a.key, 'im:thread:mattermost:bot-id|chan-1:root-1')
  assert.equal(b.key, 'im:thread:mattermost:bot-id|chan-1:root-1')
  assert.equal(c.key, a.key)
  assert.equal(a.threadRoot, 'root-1')
  // A top-level post without thread fields uses its own id as root.
  const top = threadTargetOf(messageFixture({ id: 'post-9', thread: undefined }))
  assert.equal(top.threadRoot, 'post-9')
  assert.equal(top.key, 'im:thread:mattermost:bot-id|chan-1:post-9')
})

test('router default tool allow keeps the read-only set and includes read_inbound_file', () => {
  assert.ok(DEFAULT_TOOL_ALLOW.includes('read_inbound_file'))
  assert.ok(DEFAULT_TOOL_ALLOW.includes('im_read_file'))
  for (const forbidden of ['bash', 'write', 'edit', 'read', 'glob', 'grep']) {
    assert.ok(!DEFAULT_TOOL_ALLOW.includes(forbidden))
  }
  const parsed = RouterConfig({
    agentPreset: 'mattermost-bot',
    provider: 'p',
    model: 'm',
    cwd: '/tmp/work',
    outboxDir: '/tmp/outbox',
  })
  assert.ok(parsed.restrict.allow.includes('read_inbound_file'))
  assert.deepEqual(parsed.restrict.allow.sort(), [...DEFAULT_TOOL_ALLOW].sort())
})

test('router handles addressed Mattermost messages in one session per thread', async () => {
  const im = fakeIm()
  const handler = createMessageHandler(baseConfig, im)
  const next = async () => {
    throw new Error('next must not be called')
  }
  const first = messageFixture()
  const outcome = await handler({ message: first, source, bot }, next)
  assert.deepEqual(outcome, { kind: 'handled', by: 'mattermost-router', sessions: ['im-test-1'] })
  assert.equal(im.ensured.length, 1)
  const spec = im.ensured[0]
  assert.equal(spec.key, 'im:thread:mattermost:bot-id|chan-1:root-1')
  assert.equal(spec.owner, 'mattermost-router')
  assert.deepEqual(spec.composition, {
    agentPreset: 'mattermost-bot',
    cwd: '/tmp/work',
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    restrict: baseConfig.restrict,
  })
  assert.deepEqual(spec.bindings, [{
    chat: 'mattermost:bot-id|chan-1',
    writable: true,
    home: true,
    thread: 'root-1',
  }])
  assert.deepEqual(spec.meta, {
    platform: 'mattermost',
    botId: 'mattermost:bot-id',
    channelId: 'chan-1',
    threadRoot: 'root-1',
  })
  assert.deepEqual(im.delivered[0], {
    target: 'im-test-1',
    delivery: {
      id: first.key,
      mode: 'followup',
      content: [first],
      trigger: first,
      media: true,
      header: '<im-trigger v="1" user="user-1" seq="7" />',
    },
  })

  // A second message in the same thread reuses the same key but is a distinct delivery id.
  const second = messageFixture({ key: 'mattermost:bot-id|post-2', id: 'post-2' })
  await handler({ message: second, source, bot }, next)
  assert.equal(im.ensured[1].key, spec.key)
  assert.equal(im.delivered[1].delivery.id, 'mattermost:bot-id|post-2')

  // A different top-level post starts a new thread session.
  const other = messageFixture({
    key: 'mattermost:bot-id|post-3', id: 'post-3',
    thread: { id: 'post-3', root: 'post-3' },
  })
  await handler({ message: other, source, bot }, next)
  assert.equal(im.ensured[2].key, 'im:thread:mattermost:bot-id|chan-1:post-3')
})

test('triggerHeader validates the Mattermost user id and is omitted for malformed senders', () => {
  assert.equal(triggerHeader({ sender: { id: 'abc_123-XYZ' }, seq: 12 }), '<im-trigger v="1" user="abc_123-XYZ" seq="12" />')
  assert.equal(triggerHeader({ sender: { id: 'user-1' } }), '<im-trigger v="1" user="user-1" seq="0" />')
  for (const sender of [{}, { id: '' }, { id: 'bad id' }, { id: 'a"b' }, { id: '<x>' }, { id: 'x'.repeat(97) }]) {
    assert.equal(triggerHeader({ sender, seq: 1 }), undefined, JSON.stringify(sender))
  }
})

test('router ignores non-addressed, non-writable and other-platform messages', async () => {
  const im = fakeIm()
  const handler = createMessageHandler(baseConfig, im)
  let nextCalls = 0
  const next = async () => {
    nextCalls++
    return { kind: 'ignored', reason: 'next' }
  }
  const outcome = await handler({ message: messageFixture({ addressed: false }), source, bot }, next)
  assert.deepEqual(outcome, { kind: 'ignored', reason: 'next' })
  await handler({ message: messageFixture(), source: { ...source, writable: false }, bot }, next)
  await handler({ message: messageFixture(), source, bot: { id: 'lark:a', platform: 'lark' } }, next)
  assert.equal(nextCalls, 3)
  assert.equal(im.ensured.length, 0)
  assert.equal(im.delivered.length, 0)
})

test('router lets ensure/deliver failures reject so dsh-im retries the message', async () => {
  const im = {
    sessions: {
      async ensure() { throw new Error('storage not ready') },
      async deliver() { throw new Error('unreachable') },
    },
  }
  const handler = createMessageHandler(baseConfig, im)
  await assert.rejects(() => handler({ message: messageFixture(), source, bot }, async () => ({ kind: 'ignored' })), /storage not ready/)
})

function tempOutbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-outbox-'))
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-outside-'))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(outsideDir, { recursive: true, force: true })
  })
  const inside = path.join(dir, 'a.png')
  fs.writeFileSync(inside, 'png')
  const outside = path.join(outsideDir, 'secret.txt')
  fs.writeFileSync(outside, 'secret')
  const symlink = path.join(dir, 'link.txt')
  fs.symlinkSync(outside, symlink)
  return { dir, outsideDir, inside, outside, symlink }
}

async function runGuard(config, content) {
  const outgoing = { chat: 'mattermost:bot-id|chan-1', content, options: {}, original: content }
  let nextCalls = 0
  await createSendGuard(config)(outgoing, async () => { nextCalls++ })
  return { drop: outgoing.drop, nextCalls }
}

test('media guard allows only outbox files and bounded inline data', async (t) => {
  const { dir, inside, outside, symlink } = tempOutbox(t)
  const config = { ...baseConfig, outboxDir: dir }
  const url = (value) => pathToFileURL(value).href

  const safeText = await runGuard(config, h.markdown('普通文本 **加粗**'))
  assert.equal(safeText.drop, undefined)
  assert.equal(safeText.nextCalls, 1)

  const allowed = await runGuard(config, h('message', h('img', { src: url(inside), alt: 'a' })))
  assert.equal(allowed.drop, undefined)

  const blockedHttpImage = await runGuard(config, h.markdown('![x](http://127.0.0.1:8065/x.png)'))
  assert.match(blockedHttpImage.drop, /disallowed scheme http:/)

  const blockedOutside = await runGuard(config, h('message', h('file', { src: url(outside), name: 'secret.txt' })))
  assert.match(blockedOutside.drop, /outside the configured outbox/)

  const blockedSymlink = await runGuard(config, h('message', h('file', { src: url(symlink), name: 'link.txt' })))
  assert.match(blockedSymlink.drop, /outside the configured outbox/)

  const blockedLink = await runGuard(config, h.markdown('见 [文档](https://example.com)'))
  assert.match(blockedLink.drop, /disallowed scheme https:/)

  const allowedData = await runGuard(config, h('message', h('img', { src: 'data:image/png;base64,AAAA' })))
  assert.equal(allowedData.drop, undefined)

  const blockedData = await runGuard(config, h('message', h('img', { src: `data:image/png;base64,${'A'.repeat(200)}` })))
  assert.match(blockedData.drop, /over the 100-byte limit/)

  const blockedSatori = await runGuard(config, h('message', h('file', { src: 'satori:mattermost/bot/messages/p/files/f', name: 'x' })))
  assert.match(blockedSatori.drop, /disallowed scheme satori:/)
})

test('media guard fails closed and still calls next for an unknown source shape', async (t) => {
  const { dir } = tempOutbox(t)
  const config = { ...baseConfig, outboxDir: path.join(dir, 'missing-dir') }
  const result = await runGuard(config, h('message', h('img', { src: pathToFileURL(path.join(dir, 'a.png')).href })))
  assert.match(result.drop, /outbox/)
  assert.equal(result.nextCalls, 1)
})

test('media guard rejects at/emoji label smuggling and inspects raw string content (R1/R8)', async (t) => {
  const { dir } = tempOutbox(t)
  const config = { ...baseConfig, outboxDir: dir }
  const malicious = [
    h.markdown('请查收 <at id="x" name="[内部文档](http://10.0.0.9/secret)"> 和 <emoji id="a![](http://10.0.0.9/x.png)">'),
    h.markdown('<emoji id="a![](http://10.0.0.9/x.png)">'),
    h('message', h('at', { type: 'user', id: 'x', name: '[内部文档](http://10.0.0.9/secret)' })),
    h('message', h('emoji', { id: 'a![](http://10.0.0.9/x.png)' })),
    '![x](http://evil.example/x.png)',
    '见 http://example.com',
  ]
  for (const content of malicious) {
    const result = await runGuard(config, content)
    assert.match(result.drop ?? '', /(disallowed scheme|allow-list)/, JSON.stringify(content))
    assert.equal(result.nextCalls, 1)
  }
  for (const content of [
    h.markdown('<at user_id="u1">张三</at> <emoji id="smile"></emoji>'),
    '普通文本没有链接',
    h.markdown('正常 **Markdown**'),
  ]) {
    const result = await runGuard(config, content)
    assert.equal(result.drop, undefined, JSON.stringify(content))
  }
})

test('apply registers the router and guard and creates the outbox directory', (t) => {
  const { dir } = tempOutbox(t)
  const outbox = path.join(dir, 'nested', 'outbox')
  const listeners = new Map()
  const ctx = {
    im: fakeIm(),
    logger: { warn() {} },
    on(event, listener) {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
  }
  apply(ctx, { ...baseConfig, outboxDir: outbox })
  assert.ok(listeners.has('im/message'))
  assert.ok(listeners.has('im/before-send'))
  assert.ok(listeners.has('im/activity'))
  assert.ok(listeners.has('tools/result'))
  assert.equal(fs.existsSync(outbox), true)
})

test('the send guard appends current-turn evidence before inspecting the final content', async (t) => {
  const { dir } = tempOutbox(t)
  const evidence = new EvidenceStore()
  evidence.begin('im-1')
  evidence.addToolResult({
    name: 'kb_read',
    arguments: { path: 'wiki/a.md' },
    agent: { session: { id: 'im-1' } },
  }, { isError: false, value: { path: 'wiki/a.md', text: 'body' } })
  const outgoing = {
    chat: 'mattermost:bot-id|chan-1',
    content: [h.text('结论')],
    options: { session: 'im-1' },
    original: [h.text('结论')],
  }
  let nextCalls = 0
  await createSendGuard({ ...baseConfig, outboxDir: dir }, { evidence })(outgoing, async () => { nextCalls++ })
  assert.equal(outgoing.drop, undefined)
  assert.equal(nextCalls, 1)
  assert.match(outgoing.content.at(-1).attrs.content, /依据（可复查）/)
  assert.match(outgoing.content.at(-1).attrs.content, /wiki\/a\.md/)
})

test('the send guard reports a non-dropped publication to the reply fallback tracker', async (t) => {
  const { dir } = tempOutbox(t)
  const seen = []
  const outgoing = {
    chat: 'mattermost:bot-id|chan-1',
    content: [h.text('结论')],
    options: { session: 'im-1' },
    original: [h.text('结论')],
  }
  await createSendGuard({ ...baseConfig, outboxDir: dir }, { onOutgoing: (value) => seen.push(value) })(outgoing, async () => {})
  assert.equal(seen.length, 1)
  assert.equal(seen[0], outgoing)
})

test('apply publishes a completed turn when the model did not call im_reply or im_send', async (t) => {
  const { dir } = tempOutbox(t)
  const sent = []
  const listeners = new Map()
  const ctx = {
    im: {
      ...fakeIm(),
      async send(...args) {
        sent.push(args)
        return { status: 'confirmed' }
      },
    },
    logger: { warn() {} },
    on(event, listener) {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
  }
  apply(ctx, { ...baseConfig, outboxDir: path.join(dir, 'outbox') })
  const activity = {
    session: {
      sessionId: 'im-1',
      owner: 'mattermost-router',
      bindings: [{ chat: 'mattermost:bot-id|chan-1', writable: true, home: true, thread: 'post-1' }],
    },
    turn: 1,
    status: 'done',
    segments: [{ kind: 'text', text: '最终回答' }],
    trigger: { key: 'mattermost:bot-id|post-1', chat: { key: 'mattermost:bot-id|chan-1' } },
  }
  listeners.get('im/activity')(activity, 'start')
  listeners.get('im/activity')(activity, 'end')
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(sent.length, 1)
  assert.equal(sent[0][0], 'mattermost:bot-id|chan-1')
  assert.deepEqual(sent[0][2], { session: 'im-1', quote: 'mattermost:bot-id|post-1' })
})
