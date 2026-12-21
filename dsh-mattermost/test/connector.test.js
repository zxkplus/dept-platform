import test from 'node:test'
import assert from 'node:assert/strict'
import MattermostBot from '../src/index.js'
import { defaultOutboxDir } from '../src/adapter/config.js'
import {
  MattermostBotOptions, apply, checkMattermost, mattermostPlatform,
} from '../src/connector.js'

function meResponse(id = 'bot-id', username = 'mm-bot') {
  return new Response(JSON.stringify({ id, username }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

test('mattermostPlatform exposes the connector registration shape', () => {
  const platform = mattermostPlatform(async () => meResponse())
  assert.equal(platform.id, 'mattermost')
  assert.equal(platform.adapter, MattermostBot)
  assert.equal(platform.satoriId('abc123'), 'mattermost:abc123')
  assert.equal(typeof platform.provision, 'undefined')
  assert.equal(typeof platform.options, 'function')
  assert.equal(typeof platform.check, 'function')
  const options = platform.options({ serverUrl: 'http://mm.example/' })
  assert.deepEqual(options, {
    serverUrl: 'http://mm.example/',
    maxUploadBytes: 10 * 1024 * 1024,
    outboxDir: defaultOutboxDir(),
    requestTimeoutMs: 30000,
  })
  const config = platform.adapterConfig(
    { appId: 'abc123', label: 'x', platform: 'mattermost', satoriId: 'mattermost:abc123', options: {}, access: { chats: [], users: [], writable: false }, enabled: true, createdAt: 0, updatedAt: 0, id: 'bot-1' },
    options,
    'secret-token',
  )
  assert.deepEqual(config, {
    appId: 'abc123',
    serverUrl: 'http://mm.example',
    token: 'secret-token',
    maxUploadBytes: 10 * 1024 * 1024,
    outboxDir: defaultOutboxDir(),
    maxFilesPerPost: 5,
    requestTimeoutMs: 30000,
  })
  const custom = platform.options({ serverUrl: 'http://mm.example', outboxDir: '/custom/outbox' })
  assert.equal(custom.outboxDir, '/custom/outbox')
  const customConfig = platform.adapterConfig({ appId: 'abc123' }, custom, 'secret-token')
  assert.equal(customConfig.outboxDir, '/custom/outbox')
  assert.throws(() => platform.options({}), /serverUrl/)
})

test('checkMattermost reports ready, incomplete and unknown outcomes', async () => {
  const options = MattermostBotOptions({ serverUrl: 'http://mm.example' })
  const bot = { appId: 'bot-id' }
  let seen
  const ready = await checkMattermost(bot, options, 'secret', new AbortController().signal, async (url, config) => {
    seen = { url, config }
    return meResponse('bot-id')
  })
  assert.deepEqual(ready, { kind: 'ready' })
  assert.equal(seen.url, 'http://mm.example/api/v4/users/me')
  assert.equal(seen.config.headers.Authorization, 'Bearer secret')

  const mismatch = await checkMattermost(bot, options, 'secret', new AbortController().signal, async () => meResponse('other-id'))
  assert.equal(mismatch.kind, 'incomplete')
  assert.equal(mismatch.issues[0].code, 'identity-mismatch')

  const unauthorized = await checkMattermost(bot, options, 'bad', new AbortController().signal, async () => new Response('{}', { status: 401 }))
  assert.equal(unauthorized.kind, 'incomplete')
  assert.equal(unauthorized.issues[0].code, 'unauthorized')

  const unreachable = await checkMattermost(bot, options, 'secret', new AbortController().signal, async () => {
    throw new TypeError('fetch failed')
  })
  assert.equal(unreachable.kind, 'unknown')
  assert.match(unreachable.error, /unreachable/)
})

test('apply registers the platform with imConnector', () => {
  let registered
  const ctx = {
    http: async () => meResponse(),
    imConnector: {
      registerPlatform(platform) {
        registered = platform
        return () => {}
      },
    },
    effect(fn) {
      const dispose = fn()
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
  }
  apply(ctx)
  assert.equal(registered.id, 'mattermost')
  assert.equal(registered.adapter, MattermostBot)
})
