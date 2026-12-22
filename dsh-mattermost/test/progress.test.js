import test from 'node:test'
import assert from 'node:assert/strict'
import { StatusReactions } from '../src/progress.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function activity({ sessionId = 'im-1', triggerId = 'post-1' } = {}) {
  return {
    session: { sessionId },
    trigger: {
      key: `mattermost:bot-id|${triggerId}`,
      chat: { key: 'mattermost:bot-id|chan-1', ref: { id: 'chan-1' } },
      thread: { id: triggerId, root: triggerId },
    },
  }
}

function fakeBot() {
  const calls = { add: [], remove: [] }
  return {
    calls,
    bot: {
      async addStatusReaction(postId) { calls.add.push(postId); return true },
      async removeStatusReaction(postId) { calls.remove.push(postId); return true },
    },
  }
}

test('status reaction is added on start and removed on end', async () => {
  const { bot, calls } = fakeBot()
  const reactions = new StatusReactions({ im: { bot: () => bot } })
  reactions.start(activity())
  await sleep(5)
  assert.deepEqual(calls.add, ['post-1'])
  assert.deepEqual(calls.remove, [])
  reactions.end(activity())
  await sleep(5)
  assert.deepEqual(calls.remove, ['post-1'])
  reactions.dispose()
})

test('a new turn replaces the previous reaction and dispose clears leftovers', async () => {
  const { bot, calls } = fakeBot()
  const reactions = new StatusReactions({ im: { bot: () => bot } })
  reactions.start(activity({ sessionId: 'im-1', triggerId: 'p1' }))
  reactions.start(activity({ sessionId: 'im-2', triggerId: 'p2' }))
  await sleep(5)
  assert.deepEqual(calls.add, ['p1', 'p2'])
  reactions.end(activity({ sessionId: 'im-1', triggerId: 'p1' }))
  reactions.dispose()
  await sleep(5)
  assert.deepEqual(calls.remove, ['p1', 'p2'])
})

test('missing or failing adapters are best effort', async () => {
  const missing = new StatusReactions({ im: { bot: () => { throw new Error('missing') } } })
  assert.doesNotThrow(() => missing.start(activity()))
  const failing = new StatusReactions({
    im: { bot: () => ({ addStatusReaction: async () => { throw new Error('network') }, removeStatusReaction: async () => true }) },
  })
  assert.doesNotThrow(() => failing.start(activity()))
  failing.end(activity())
  await sleep(5)
  failing.dispose()
})
