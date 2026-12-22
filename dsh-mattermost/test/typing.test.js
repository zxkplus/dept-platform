import test from 'node:test'
import assert from 'node:assert/strict'
import { TypingIndicators } from '../src/typing.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function activity({ sessionId = 'im-1', triggerId = 'root-1', root = 'root-1' } = {}) {
  return {
    session: { sessionId },
    trigger: {
      key: `mattermost:bot-id|${triggerId}`,
      chat: { key: 'mattermost:bot-id|chan-1', ref: { id: 'chan-1' } },
      thread: { id: root, root },
    },
  }
}

test('typing indicator refreshes while running and stops on request', async () => {
  const calls = []
  const bot = { sendTyping: async (target) => { calls.push(target); return true } }
  const indicators = new TypingIndicators({ im: { bot: () => bot } }, { refreshMs: 5, maxMs: 1000 })
  indicators.start(activity())
  await sleep(18)
  assert.ok(calls.length >= 2)
  const beforeStop = calls.length
  indicators.stop('im-1')
  await sleep(16)
  assert.equal(calls.length, beforeStop)
  indicators.dispose()
})

test('typing indicator scopes replies that already live in a thread', async () => {
  const calls = []
  const bot = { sendTyping: async (target) => { calls.push(target); return true } }
  const indicators = new TypingIndicators({ im: { bot: () => bot } }, { refreshMs: 1000, maxMs: 1000 })
  indicators.start(activity({ triggerId: 'reply-2', root: 'root-1' }))
  indicators.start(activity({ sessionId: 'im-2', triggerId: 'top-3', root: 'top-3' }))
  assert.equal(calls[0].channelId, 'chan-1')
  assert.equal(calls[0].parentId, 'root-1')
  assert.equal(calls[1].channelId, 'chan-1')
  assert.equal(calls[1].parentId, undefined)
  indicators.dispose()
})

test('typing indicator is best effort for missing or failing adapters', async () => {
  const indicators = new TypingIndicators({ im: { bot: () => { throw new Error('missing') } } })
  assert.doesNotThrow(() => indicators.start(activity()))
  const failing = new TypingIndicators({
    im: { bot: () => ({ sendTyping: async () => { throw new Error('network') } }) },
  }, { refreshMs: 5, maxMs: 20 })
  assert.doesNotThrow(() => failing.start(activity({ sessionId: 'im-fail' })))
  await sleep(12)
  failing.dispose()
})
