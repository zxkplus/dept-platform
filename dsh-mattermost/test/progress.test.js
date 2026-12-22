import test from 'node:test'
import assert from 'node:assert/strict'
import { ProgressMessages, renderProgress } from '../src/progress.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function activity({ sessionId = 'im-1', triggerId = 'post-1', root = 'post-1', segments = [] } = {}) {
  return {
    session: { sessionId },
    trigger: {
      key: `mattermost:bot-id|${triggerId}`,
      chat: { key: 'mattermost:bot-id|chan-1', ref: { id: 'chan-1' } },
      thread: { id: root, root },
    },
    segments,
  }
}

function fakeBot({ deleteOk = true } = {}) {
  const calls = { create: [], patch: [], delete: [] }
  let next = 0
  return {
    calls,
    bot: {
      async createProgressMessage(target) {
        calls.create.push(target)
        return `progress-${++next}`
      },
      async patchProgressMessage(postId, message) {
        calls.patch.push({ postId, message })
        return true
      },
      async deleteProgressMessage(postId) {
        calls.delete.push(postId)
        return deleteOk
      },
    },
  }
}

test('progress message is created, updated with tool/text activity, and deleted', async () => {
  const { bot, calls } = fakeBot()
  const progress = new ProgressMessages({ im: { bot: () => bot } }, { refreshMs: 5, maxMs: 1000 })
  progress.start(activity())
  await sleep(12)
  assert.equal(calls.create.length, 1)
  assert.match(calls.create[0].message, /正在输入/)
  assert.equal(calls.create[0].channelId, 'chan-1')
  assert.equal(calls.create[0].parentId, undefined)

  progress.update(activity({ segments: [{ kind: 'tool', name: 'kb_search', status: 'running' }] }))
  await sleep(12)
  assert.ok(calls.patch.some(({ message }) => message.includes('正在检索部门知识库')))

  progress.update(activity({ segments: [{ kind: 'text', text: '正在整理 **结果**' }] }))
  await sleep(12)
  assert.ok(calls.patch.some(({ message }) => message.includes('正在整理 **结果**')))

  progress.end(activity())
  await sleep(10)
  assert.deepEqual(calls.delete, ['progress-1'])
  progress.dispose()
})

test('progress message scopes a thread reply and sanitizes visible text', async () => {
  const { bot, calls } = fakeBot()
  const progress = new ProgressMessages({ im: { bot: () => bot } }, { refreshMs: 5, maxMs: 1000 })
  progress.start(activity({ triggerId: 'reply-2', root: 'root-1' }))
  await sleep(12)
  assert.equal(calls.create[0].parentId, 'root-1')
  progress.update(activity({
    triggerId: 'reply-2',
    root: 'root-1',
    segments: [{ kind: 'text', text: '看 [链接](https://evil.example) @all' }],
  }))
  await sleep(12)
  assert.ok(calls.patch.some(({ message }) => message.includes('＠all')))
  assert.ok(calls.patch.every(({ message }) => !message.includes('https://evil.example')))
  progress.dispose()
})

test('progress falls back to a completion notice when delete fails', async () => {
  const { bot, calls } = fakeBot({ deleteOk: false })
  const progress = new ProgressMessages({ im: { bot: () => bot } }, { refreshMs: 5 })
  progress.start(activity())
  await sleep(10)
  progress.end(activity())
  await sleep(10)
  assert.ok(calls.patch.some(({ message }) => message.includes('已整理完成')))
})

test('renderProgress never exposes reasoning segments', () => {
  const rendered = renderProgress({
    segments: [
      { kind: 'reasoning', text: 'internal chain' },
      { kind: 'tool', name: 'read_code', status: 'running' },
    ],
  }, 1)
  assert.ok(rendered.includes('正在读取代码'))
  assert.ok(!rendered.includes('internal chain'))
})
