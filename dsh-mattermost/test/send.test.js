import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { PlatformError, ResourceRef } from '@deepseek-ai/cordis-plugin-im-core'
import MattermostBot, { MattermostApi } from '../src/index.js'
import { MattermostApiError } from '../src/adapter/errors.js'
import { uploadResource } from '../src/adapter/upload.js'
import { createResourceHandler } from '../src/adapter/resources.js'

function makeCtx(handler) {
  const calls = []
  const listeners = new Map()
  const http = async (url, config) => {
    calls.push({ url, config })
    return await handler(url, config)
  }
  const ctx = {
    satori: { _loginSeq: 0, _sessionSeq: 0, elements: { register() {} } },
    bots: [],
    calls,
    listeners,
    on(event, listener) {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
    effect(fn) {
      const dispose = fn()
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    plugin(plugin, config) {
      if (typeof plugin === 'function') new plugin(ctx, config)
      return { await: async () => {} }
    },
    logger: { warn() {}, error() {}, debug() {}, info() {} },
    get() { return undefined },
    http,
  }
  ctx[Context.root] = ctx
  return ctx
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function makeBot(handler = () => jsonResponse({ id: 'post-1', create_at: 1234 }), overrides = {}) {
  const ctx = makeCtx(handler)
  const bot = new MattermostBot(ctx, {
    appId: 'bot-id',
    serverUrl: 'http://mm.example/',
    token: 'secret-token',
    maxUploadBytes: 8,
    maxFilesPerPost: 2,
    requestTimeoutMs: 1000,
    typewriter: false,
    ws: { retryTimes: 1, retryInterval: 10, retryLazy: 10 },
    ...overrides,
  })
  bot.selfId = 'bot-id'
  bot.botUsername = 'super-agent'
  return { ctx, bot }
}

const target = (extra = {}) => ({ chat: { id: 'chan-1', type: 'group' }, ...extra })
const sendCtx = (extra = {}) => ({ index: 0, options: {}, previous: [], ...extra })

test('sendPayload posts to /api/v4/posts with channel_id, root_id and file_ids', async () => {
  const { ctx, bot } = makeBot()
  const part = await bot.sendPayload(
    { kind: 'post', message: 'hello', file_ids: ['file-1', 'file-2'] },
    target({ thread: 'root-1' }),
    sendCtx(),
  )
  const call = ctx.calls[0]
  assert.equal(call.url, 'http://mm.example/api/v4/posts')
  assert.equal(call.config.method, 'POST')
  assert.equal(call.config.headers.Authorization, 'Bearer secret-token')
  assert.deepEqual(JSON.parse(call.config.data), {
    channel_id: 'chan-1',
    message: 'hello',
    root_id: 'root-1',
    file_ids: ['file-1', 'file-2'],
  })
  assert.equal(part.id, 'post-1')
  assert.equal(part.kind, 'post')
  assert.equal(part.time, 1234)
  assert.deepEqual(part.thread, { id: 'root-1', root: 'root-1' })
  assert.deepEqual(part.referrer, {
    v: 1,
    serverUrl: 'http://mm.example',
    channelId: 'chan-1',
    postId: 'post-1',
    threadRootId: 'root-1',
  })
})

test('sendTyping posts to the bot typing endpoint and is best effort', async () => {
  const { ctx, bot } = makeBot(() => jsonResponse({ status: 'OK' }))
  const ok = await bot.sendTyping({ channelId: 'chan-1', parentId: 'root-1' })
  assert.equal(ok, true)
  assert.equal(ctx.calls.length, 1)
  assert.equal(ctx.calls[0].url, 'http://mm.example/api/v4/users/bot-id/typing')
  assert.equal(ctx.calls[0].config.method, 'POST')
  assert.deepEqual(JSON.parse(ctx.calls[0].config.data), { channel_id: 'chan-1', parent_id: 'root-1' })

  const failed = makeBot(() => jsonResponse({ id: 'forbidden' }, 403))
  assert.equal(await failed.bot.sendTyping({ channelId: 'chan-1' }), false)
})

test('progress messages create, patch and delete through the Mattermost API', async () => {
  let deleted = false
  const { ctx, bot } = makeBot((url, config) => {
    if (config.method === 'DELETE') {
      deleted = true
      return new Response('', { status: 200 })
    }
    return jsonResponse({ id: 'post-1', message: 'progress', create_at: 1 })
  })
  assert.equal(await bot.createProgressMessage({ channelId: 'chan-1', parentId: 'root-1', message: 'progress' }), 'post-1')
  assert.equal(ctx.calls[0].url, 'http://mm.example/api/v4/posts')
  assert.deepEqual(JSON.parse(ctx.calls[0].config.data), {
    channel_id: 'chan-1',
    message: 'progress',
    root_id: 'root-1',
  })
  assert.equal(await bot.patchProgressMessage('post-1', 'updated'), true)
  assert.equal(ctx.calls[1].url, 'http://mm.example/api/v4/posts/post-1/patch')
  assert.equal(ctx.calls[1].config.method, 'PUT')
  assert.deepEqual(JSON.parse(ctx.calls[1].config.data), { message: 'updated' })
  assert.equal(await bot.deleteProgressMessage('post-1'), true)
  assert.equal(deleted, true)
  assert.equal(ctx.calls[2].url, 'http://mm.example/api/v4/posts/post-1')
})

test('long text replies are revealed progressively', async () => {
  const text = '甲'.repeat(160)
  const { ctx, bot } = makeBot(undefined, { typewriter: true })
  await bot.sendPayload({ kind: 'post', message: text }, target(), sendCtx())
  const first = JSON.parse(ctx.calls[0].config.data)
  assert.equal(first.message.length, Math.ceil(text.length / 6))
  await new Promise((resolve) => setTimeout(resolve, 850))
  const patches = ctx.calls.filter((call) => call.url.endsWith('/patch'))
  assert.equal(patches.length, 5)
  assert.equal(JSON.parse(patches.at(-1).config.data).message, text)
})

test('thread placement falls back to a matching referrer and then quote', async () => {
  const { ctx, bot } = makeBot()
  const referrer = {
    v: 1, serverUrl: 'http://mm.example/', channelId: 'chan-1', postId: 'p-old', threadRootId: 'root-ref',
  }
  const part = await bot.sendPayload({ kind: 'post', message: 'reply', file_ids: [] }, target({ thread: true, referrer }), sendCtx())
  assert.deepEqual(JSON.parse(ctx.calls[0].config.data), { channel_id: 'chan-1', message: 'reply', root_id: 'root-ref' })
  assert.deepEqual(part.thread, { id: 'root-ref', root: 'root-ref' })

  const quote = await bot.sendPayload(
    { kind: 'post', message: 'quoted', file_ids: [] },
    target({ referrer: { v: 1, serverUrl: 'http://other', channelId: 'chan-1', postId: 'p', threadRootId: 'root-x' } }),
    sendCtx({ quote: 'root-quote' }),
  )
  assert.equal(JSON.parse(ctx.calls[1].config.data).root_id, 'root-quote')
  assert.equal(quote.referrer.threadRootId, 'root-quote')

  // A referrer for another channel is not trusted.
  await assert.rejects(
    () => bot.sendPayload(
      { kind: 'post', message: 'x', file_ids: [] },
      target({ thread: true, referrer: { ...referrer, channelId: 'chan-other' } }),
      sendCtx(),
    ),
    (error) => error instanceof PlatformError && error.kind === 'invalid' && error.published === 'no',
  )
})

test('top-level publication has no root_id and its referrer names the new post as root', async () => {
  const { ctx, bot } = makeBot()
  const part = await bot.sendPayload({ kind: 'post', message: 'top', file_ids: [] }, target(), sendCtx())
  assert.deepEqual(JSON.parse(ctx.calls[0].config.data), { channel_id: 'chan-1', message: 'top' })
  assert.equal(part.thread, undefined)
  assert.equal(part.referrer.threadRootId, 'post-1')
})

test('sendPayload refuses invalid and over-limit payloads before any request', async () => {
  const { ctx, bot } = makeBot()
  await assert.rejects(
    () => bot.sendPayload({ kind: 'post', message: '', file_ids: [] }, target(), sendCtx()),
    (error) => error instanceof PlatformError && error.kind === 'invalid' && error.published === 'no',
  )
  await assert.rejects(
    () => bot.sendPayload({ kind: 'post', message: 'x', file_ids: ['1', '2', '3'] }, target(), sendCtx()),
    (error) => error instanceof PlatformError && error.kind === 'limit' && error.published === 'no',
  )
  await assert.rejects(
    () => bot.sendPayload({ kind: 'other', message: 'x', file_ids: [] }, target(), sendCtx()),
    (error) => error instanceof PlatformError && error.kind === 'invalid',
  )
  await assert.rejects(
    () => bot.sendPayload({ kind: 'post', message: 'x', file_ids: [] }, target({ thread: '   ' }), sendCtx()),
    (error) => error instanceof PlatformError && error.kind === 'invalid',
  )
  assert.equal(ctx.calls.length, 0)
})

test('classify maps Mattermost failures to the PlatformError taxonomy', () => {
  const { bot } = makeBot()
  const cases = [
    [new MattermostApiError(401, 'api.context.session_expired.app_error', 'expired'), 'permission', 'no', undefined],
    [new MattermostApiError(403, 'forbidden', 'no access'), 'permission', 'no', undefined],
    [new MattermostApiError(404, 'not_found', 'gone'), 'not-found', 'no', undefined],
    [new MattermostApiError(413, 'too_large', 'too big'), 'limit', 'no', undefined],
    [new MattermostApiError(429, 'rate', 'slow down', 1500), 'rate-limit', 'no', 1500],
    [new MattermostApiError(500, 'server', 'boom'), 'retryable', 'unknown', undefined],
    [new MattermostApiError(400, 'bad', 'bad body'), 'invalid', 'no', undefined],
    [new TypeError('fetch failed'), 'retryable', 'unknown', undefined],
  ]
  for (const [error, kind, published, retryAfterMs] of cases) {
    const classified = bot.classify(error)
    assert.ok(classified instanceof PlatformError)
    assert.equal(classified.kind, kind)
    assert.equal(classified.published, published)
    assert.equal(classified.retryAfterMs, retryAfterMs)
  }
  const original = new PlatformError('fatal', 'already classified')
  assert.equal(bot.classify(original), original)
})

test('uploadResource refuses http(s)/satori sources and checks size', async () => {
  const { bot } = makeBot()
  const uploaded = []
  bot.api.uploadFile = async (options) => {
    uploaded.push(options)
    return { id: 'file-9', name: options.filename, mime_type: options.mimeType, size: options.data.byteLength }
  }
  const prepareCtx = {
    target: target(),
    signal: new AbortController().signal,
    // Must never be called: the adapter reads file:/data:/base64: itself (F1 fix).
    fetch: async () => {
      throw new Error('uploadResource must not call ctx.fetch')
    },
    cache: { get() {}, set() {} },
  }
  for (const src of ['http://evil.example/a.png', 'https://evil.example/a.png', 'satori:mattermost/bot-id/messages/p/files/f']) {
    await assert.rejects(
      () => uploadResource(bot, new ResourceRef('image', src), 'chan-1', prepareCtx),
      (error) => error instanceof PlatformError && error.kind === 'permission' && error.published === 'no',
    )
  }
  await assert.rejects(
    () => uploadResource(bot, new ResourceRef('image', `data:image/png;base64,${'A'.repeat(16)}`), 'chan-1', prepareCtx),
    (error) => error instanceof PlatformError && error.kind === 'limit',
  )
  assert.equal(uploaded.length, 0)

  const resolved = await uploadResource(
    bot,
    new ResourceRef('image', 'data:image/png;base64,AAAA', { name: '../evil name.png', mime: 'image/png' }),
    'chan-1',
    prepareCtx,
  )
  assert.equal(resolved.key, 'file-9')
  assert.equal(uploaded.length, 1)
  assert.equal(uploaded[0].channelId, 'chan-1')
  assert.equal(uploaded[0].filename, 'evil name.png')
  assert.equal(uploaded[0].mimeType, 'image/png')
})

test('uploadResource reads a real file: source itself and never calls ctx.fetch', async (t) => {
  const { bot } = makeBot()
  bot.config.maxUploadBytes = 1024
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-upload-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  bot.config.outboxDir = dir
  const bytes = Buffer.from('PNGDATA-real-file')
  const filePath = path.join(dir, 'sample.png')
  fs.writeFileSync(filePath, bytes)
  const uploaded = []
  bot.api.uploadFile = async (options) => {
    uploaded.push(options)
    return { id: 'file-real', name: options.filename, mime_type: options.mimeType, size: options.data.byteLength }
  }
  let fetchCalls = 0
  const prepareCtx = {
    target: target(),
    signal: new AbortController().signal,
    fetch: async () => {
      fetchCalls++
      throw new Error('405 Method Not Allowed (the old ctx.fetch path must not be used)')
    },
    cache: { get() {}, set() {} },
  }
  const resolved = await uploadResource(
    bot,
    new ResourceRef('image', pathToFileURL(filePath).href, { mime: 'image/png' }),
    'chan-1',
    prepareCtx,
  )
  assert.equal(resolved.key, 'file-real')
  assert.equal(fetchCalls, 0)
  assert.equal(uploaded.length, 1)
  assert.equal(uploaded[0].channelId, 'chan-1')
  assert.equal(uploaded[0].filename, 'sample.png')
  assert.equal(uploaded[0].mimeType, 'image/png')
  assert.deepEqual([...uploaded[0].data], [...bytes])
})

test('uploadResource handles non-base64 data:, base64: and missing/oversized files', async (t) => {
  const { bot } = makeBot()
  bot.config.maxUploadBytes = 1024
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-upload-'))
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-outside-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }))
  bot.config.outboxDir = dir
  const uploaded = []
  bot.api.uploadFile = async (options) => {
    uploaded.push(options)
    return { id: 'file-x', name: options.filename, mime_type: options.mimeType, size: options.data.byteLength }
  }
  const prepareCtx = {
    target: target(),
    signal: new AbortController().signal,
    fetch: async () => {
      throw new Error('ctx.fetch must not be used')
    },
    cache: { get() {}, set() {} },
  }
  const plain = await uploadResource(bot, new ResourceRef('file', 'data:text/plain,hello%20world', { name: 'a.txt' }), 'chan-1', prepareCtx)
  assert.equal(plain.key, 'file-x')
  assert.equal(uploaded[0].mimeType, 'text/plain')
  assert.equal(Buffer.from(uploaded[0].data).toString('utf8'), 'hello world')

  const b64 = await uploadResource(bot, new ResourceRef('file', 'base64://aGVsbG8=', { name: 'b.bin' }), 'chan-1', prepareCtx)
  assert.equal(b64.key, 'file-x')
  assert.equal(Buffer.from(uploaded[1].data).toString('utf8'), 'hello')

  await assert.rejects(
    () => uploadResource(bot, new ResourceRef('file', pathToFileURL(path.join(dir, 'missing.txt')).href), 'chan-1', prepareCtx),
    (error) => error instanceof PlatformError && error.kind === 'not-found' && error.published === 'no',
  )
  const big = path.join(dir, 'big.bin')
  fs.writeFileSync(big, Buffer.alloc(1025))
  await assert.rejects(
    () => uploadResource(bot, new ResourceRef('file', pathToFileURL(big).href, { name: 'big.bin' }), 'chan-1', prepareCtx),
    (error) => error instanceof PlatformError && error.kind === 'limit' && error.published === 'no',
  )
  await assert.rejects(
    () => uploadResource(bot, new ResourceRef('file', pathToFileURL(path.join(dir, 'not-a-file')).href, { name: 'dir' }), 'chan-1', prepareCtx),
    (error) => error instanceof PlatformError && error.kind === 'not-found' && error.published === 'no',
  )
  const subdir = path.join(dir, 'sub')
  fs.mkdirSync(subdir)
  await assert.rejects(
    () => uploadResource(bot, new ResourceRef('file', pathToFileURL(subdir).href, { name: 'dir' }), 'chan-1', prepareCtx),
    (error) => error instanceof PlatformError && error.kind === 'invalid' && error.published === 'no',
  )
  const outside = path.join(outsideDir, 'secret.txt')
  fs.writeFileSync(outside, 'secret')
  await assert.rejects(
    () => uploadResource(bot, new ResourceRef('file', pathToFileURL(outside).href, { name: 'secret.txt' }), 'chan-1', prepareCtx),
    (error) => error instanceof PlatformError && error.kind === 'permission' && error.published === 'no',
  )
  // A symlink inside the outbox that points outside must be refused by the adapter's own realpath check (R2).
  const link = path.join(dir, 'escape.txt')
  try {
    fs.symlinkSync(outside, link)
    await assert.rejects(
      () => uploadResource(bot, new ResourceRef('file', pathToFileURL(link).href, { name: 'escape.txt' }), 'chan-1', prepareCtx),
      (error) => error instanceof PlatformError && error.kind === 'permission' && error.published === 'no',
    )
  } catch (error) {
    if (error?.code !== 'EEXIST' && error?.code !== 'EPERM' && error?.code !== 'ENOSYS') throw error
  }
})

test('MattermostApi uploads multipart and reports Mattermost error details', async () => {
  const seen = []
  const api = new MattermostApi({
    http: async (url, config) => {
      seen.push({ url, config })
      if (url.endsWith('/api/v4/files')) {
        return jsonResponse({ file_infos: [{ id: 'file-1', name: 'a.png', mime_type: 'image/png', size: 3 }] })
      }
      if (url.endsWith('/api/v4/users/me')) {
        return jsonResponse({ id: 'api.context.session_expired.app_error', message: 'expired' }, 401)
      }
      return new Response('', { status: 204 })
    },
    baseUrl: 'http://mm.example/',
    token: 'secret-token',
  })
  const info = await api.uploadFile({
    channelId: 'chan-1',
    data: new Uint8Array([1, 2, 3]),
    filename: 'a.png',
    mimeType: 'image/png',
  })
  assert.equal(info.id, 'file-1')
  const upload = seen[0]
  assert.equal(upload.url, 'http://mm.example/api/v4/files')
  assert.equal(upload.config.method, 'POST')
  assert.ok(upload.config.data instanceof FormData)
  assert.equal(upload.config.data.get('channel_id'), 'chan-1')
  assert.ok(upload.config.data.get('files') instanceof Blob)
  assert.equal(upload.config.headers.Authorization, 'Bearer secret-token')

  await assert.rejects(
    () => api.getMe(),
    (error) => error instanceof MattermostApiError && error.status === 401 && error.code === 'api.context.session_expired.app_error',
  )
})

test('internal resource route serves only files of the requested post and channel', async () => {
  const { bot } = makeBot()
  const calls = []
  bot.getPostCached = async (postId) => {
    if (postId === 'p1') return { id: 'p1', channel_id: 'chan-1', file_ids: ['f1'] }
    return undefined
  }
  bot.fileInfo = async (fileId) => {
    if (fileId === 'f1') return { id: 'f1', channel_id: 'chan-1', name: 'a.png', mime_type: 'image/png', size: 3 }
    if (fileId === 'f-other') return { id: 'f-other', channel_id: 'chan-2', name: 'b.png', mime_type: 'image/png', size: 3 }
    return undefined
  }
  bot.api.downloadFile = async (fileId) => {
    calls.push(fileId)
    return new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'content-type': 'image/png', 'content-disposition': 'inline; filename="a.png"' },
    })
  }
  const handler = createResourceHandler(bot)
  const request = (postId, fileId) => ({ params: { postId, fileId }, signal: new AbortController().signal })

  const ok = await handler(request('p1', 'f1'))
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('content-type'), 'image/png')
  assert.equal(ok.headers.get('cache-control'), 'no-store')
  assert.deepEqual([...new Uint8Array(await ok.arrayBuffer())], [1, 2, 3])
  assert.deepEqual(calls, ['f1'])

  assert.equal((await handler(request('p1', 'not-in-post'))).status, 403)
  assert.equal((await handler(request('missing', 'f1'))).status, 404)
  assert.equal((await handler(request('p1', 'f-other'))).status, 403)

  // A file that belongs to another channel is refused even when the post lists it.
  bot.getPostCached = async () => ({ id: 'p2', channel_id: 'chan-1', file_ids: ['f-other'] })
  assert.equal((await handler(request('p2', 'f-other'))).status, 403)
  assert.deepEqual(calls, ['f1'])
})

test('handleWebSocketFrame decodes posted events and ignores other events', async () => {
  const { bot } = makeBot()
  bot.fileInfo = async () => undefined
  const sessions = []
  bot.receive = async (session) => sessions.push(session)
  const event = (post, extra = {}) => JSON.stringify({
    event: 'posted',
    data: { post: JSON.stringify(post), channel_type: 'O', channel_name: 'town', sender_name: 'alice', ...extra },
  })
  await bot.handleWebSocketFrame(event({
    id: 'p1', channel_id: 'chan-1', user_id: 'u1', root_id: '', message: '@super-agent hi', file_ids: [], create_at: 77,
  }))
  await bot.handleWebSocketFrame(event({
    id: 'p-self', channel_id: 'chan-1', user_id: 'bot-id', root_id: '', message: '@super-agent hi', file_ids: [], create_at: 78,
  }))
  await bot.handleWebSocketFrame(event({
    id: 'p-bot', channel_id: 'chan-1', user_id: 'u2', root_id: '', message: 'x', file_ids: [], props: { from_bot: 'true' },
  }))
  await bot.handleWebSocketFrame(JSON.stringify({ event: 'typing', data: {} }))
  await bot.handleWebSocketFrame('not json')
  assert.equal(sessions.length, 1)
  const session = sessions[0]
  assert.equal(session.type, 'message')
  assert.equal(session.event.id, 'p1')
  assert.equal(session.message.id, 'p1')
  assert.deepEqual(session.message.thread, { id: 'p1', root: 'p1' })
  assert.equal(session.message.mentions.self, true)
  assert.equal(session.message.chat.name, 'town')
  assert.equal(session.message.sender.name, 'alice')
})

test('getMessage reads a post back and checks its chat', async () => {
  const { ctx, bot } = makeBot((url) => {
    if (url.endsWith('/api/v4/posts/p1')) {
      return jsonResponse({ id: 'p1', channel_id: 'chan-1', user_id: 'u1', message: 'hello', file_ids: [], create_at: 10 })
    }
    return jsonResponse({ message: 'not found' }, 404)
  })
  const message = await bot.getMessage({ id: 'chan-1', type: 'group', name: 'town' }, 'p1')
  assert.equal(message.id, 'p1')
  assert.deepEqual(message.thread, { id: 'p1', root: 'p1' })
  assert.equal(message.chat.name, 'town')
  await assert.rejects(() => bot.getMessage({ id: 'chan-2', type: 'group' }, 'p1'))
  assert.equal(ctx.calls[0].url, 'http://mm.example/api/v4/posts/p1')
})

test('refreshIdentity rejects a token belonging to another user id', async () => {
  const { bot } = makeBot(() => jsonResponse({ id: 'other-user', username: 'someone' }))
  await assert.rejects(() => bot.refreshIdentity(), /does not match configured appId/)
})
