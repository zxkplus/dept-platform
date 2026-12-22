import test from 'node:test'
import assert from 'node:assert/strict'
import { finalAssistantText, ReplyFallback } from '../src/fallback.js'

function activity({
  status = 'done',
  turn = 1,
  segments = [{ kind: 'text', text: '最终回答' }],
} = {}) {
  return {
    turn,
    status,
    segments,
    session: {
      sessionId: 'im-1',
      bindings: [{ chat: 'mattermost:bot-id|chan-1', writable: true, home: true, thread: 'post-1' }],
    },
    trigger: {
      key: 'mattermost:bot-id|post-1',
      chat: { key: 'mattermost:bot-id|chan-1', ref: { id: 'chan-1' } },
      thread: { id: 'post-1', root: 'post-1' },
    },
  }
}

test('finalAssistantText keeps only text after the last tool call', () => {
  const text = finalAssistantText({
    segments: [
      { kind: 'text', text: '先查一下' },
      { kind: 'tool', name: 'deploy1_get_run' },
      { kind: 'reasoning', text: '内部推理不应发送' },
      { kind: 'text', text: '结论一' },
      { kind: 'text', text: '结论二' },
    ],
  })
  assert.equal(text, '结论一\n\n结论二')
  assert.equal(finalAssistantText({ segments: [{ kind: 'tool', name: 'im_read' }] }), '')
  assert.equal(finalAssistantText({ segments: [{ kind: 'reasoning', text: '只推理' }] }), '')
})

test('a completed turn with no outbound call publishes the final assistant text', async () => {
  const calls = []
  const fallback = new ReplyFallback({
    im: {
      async send(...args) {
        calls.push(args)
        return { status: 'confirmed' }
      },
    },
    logger: { warn() {} },
  })
  const act = activity()
  fallback.start(act)
  await fallback.end(act)
  assert.equal(calls.length, 1)
  const [chatKey, content, options] = calls[0]
  assert.equal(chatKey, 'mattermost:bot-id|chan-1')
  assert.equal(content.type, 'markdown')
  assert.equal(content.attrs.content, '最终回答')
  assert.deepEqual(options, { session: 'im-1', quote: 'mattermost:bot-id|post-1' })
  fallback.dispose()
})

test('an outgoing publication suppresses the fallback', async () => {
  const calls = []
  const fallback = new ReplyFallback({
    im: { async send(...args) { calls.push(args); return { status: 'confirmed' } } },
  })
  const act = activity()
  fallback.start(act)
  fallback.noteOutgoing({ options: { session: 'im-1' } })
  await fallback.end(act)
  assert.equal(calls.length, 0)
  fallback.dispose()
})

test('cancelled, empty and stale turns do not publish', async () => {
  const calls = []
  const fallback = new ReplyFallback({
    im: { async send(...args) { calls.push(args); return { status: 'confirmed' } } },
  })
  const cancelled = activity({ status: 'cancelled' })
  fallback.start(cancelled)
  await fallback.end(cancelled)
  const empty = activity({ segments: [{ kind: 'reasoning', text: '无回答' }] })
  fallback.start(empty)
  await fallback.end(empty)
  const act = activity({ turn: 2 })
  fallback.start(act)
  fallback.start(activity({ turn: 3 }))
  await fallback.end(act)
  assert.equal(calls.length, 0)
  fallback.dispose()
})

test('a failed fallback send is logged and does not throw', async () => {
  const warnings = []
  const fallback = new ReplyFallback({
    im: { async send() { throw new Error('network') } },
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
  })
  const act = activity()
  fallback.start(act)
  await fallback.end(act)
  assert.match(warnings.join('\n'), /reply fallback failed/)
  fallback.dispose()
})
