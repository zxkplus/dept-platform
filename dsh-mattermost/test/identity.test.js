import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TRIGGER_HEADER_RE, createIdentityTracker, isWriteUserAuthorized, parseTriggerHeader,
} from '../src/tools/identity.js'

function fakeCtx(records = new Map()) {
  const listeners = new Map()
  const cleanups = []
  const ctx = {
    listeners,
    cleanups,
    im: {
      sessions: {
        get(sessionId) {
          return records.get(sessionId)
        },
        // The tracker must never call trigger() for write authorization.
        trigger() {
          throw new Error('sessions.trigger must not be used by the identity tracker')
        },
      },
    },
    on(event, listener, options) {
      const list = listeners.get(event) ?? []
      list.push({ listener, options })
      listeners.set(event, list)
    },
    effect(factory) {
      const cleanup = factory()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
  }
  const emit = (event, ...args) => {
    for (const { listener } of listeners.get(event) ?? []) listener(...args)
  }
  return { ctx, emit }
}

function record(sessionId, chat = 'mattermost:bot|chan-1') {
  return { sessionId, bindings: [{ chat, home: true, writable: true }], composition: { cwd: '/tmp/work' } }
}

function message(userId, seq, { text, sourceKind = 'im', prefix = true } = {}) {
  const header = `<im-trigger v="1" user="${userId}" seq="${seq}" />`
  const body = text ?? '<im-message seq="1" from="u">hello</im-message>'
  return {
    id: `msg-${seq}`,
    source: { kind: sourceKind },
    content: [{ type: 'text', text: prefix ? `${header}\n${body}` : body }],
  }
}

test('parseTriggerHeader accepts only an anchored router header on an IM user message', () => {
  assert.deepEqual(parseTriggerHeader(message('user-1', 9)), { userId: 'user-1', seq: 9 })
  assert.ok(TRIGGER_HEADER_RE.test('<im-trigger v="1" user="u" seq="1" />\n<im-message>'))
  assert.equal(parseTriggerHeader(message('user-1', 9, { sourceKind: 'user-question-reply' })), undefined)
  assert.equal(parseTriggerHeader(message('user-1', 9, { prefix: false, text: 'hi <im-trigger v="1" user="user-1" seq="9" />' })), undefined)
  assert.equal(parseTriggerHeader({ source: { kind: 'im' }, content: [] }), undefined)
  assert.equal(parseTriggerHeader(undefined), undefined)
  for (const bad of [
    '<im-trigger v="1" user="bad id" seq="1" />',
    '<im-trigger v="2" user="u" seq="1" />',
    '<im-trigger v="1" user="u" seq="x" />',
    ' <im-trigger v="1" user="u" seq="1" />',
  ]) {
    assert.equal(parseTriggerHeader({ id: 'm', source: { kind: 'im' }, content: [{ type: 'text', text: bad }] }), undefined, bad)
  }
})

test('identity tracker follows the claimed turn, not sessions.trigger, and cleans up at turn end', () => {
  const records = new Map([['session-1', record('session-1')]])
  const { ctx, emit } = fakeCtx(records)
  const tracker = createIdentityTracker(ctx)
  assert.equal(ctx.listeners.get('agent/inbox/claimed')[0].options.global, true)
  const exec = { agent: { session: { id: 'session-1' } } }

  assert.equal(tracker.resolveActor(exec), undefined)
  emit('agent/inbox/claimed', { agent: { session: { id: 'session-1' } }, message: message('alice', 1), turn: 1 })
  assert.deepEqual(tracker.resolveActor(exec), {
    userId: 'alice', sessionId: 'session-1', chatKey: 'mattermost:bot|chan-1', turn: 1, messageId: 'msg-1', seq: 1,
  })

  // Bob's followup is admitted/delivered while Alice's turn runs (sessions.trigger would point at Bob),
  // but Bob's message is not claimed yet: Alice's tool call must still resolve to Alice.
  emit('agent/inbox/claimed', { agent: { session: { id: 'session-1' } }, message: message('alice', 1), turn: 1 })
  assert.equal(tracker.resolveActor(exec).userId, 'alice')

  emit('session/event', { id: 'session-1' }, { type: 'turn/end', data: { turn: 1 } })
  assert.equal(tracker.resolveActor(exec), undefined)

  emit('agent/inbox/claimed', { agent: { session: { id: 'session-1' } }, message: message('bob', 2), turn: 2 })
  assert.equal(tracker.resolveActor(exec).userId, 'bob')
  // A stale turn/end for turn 1 must not clear Bob's turn 2.
  emit('session/event', { id: 'session-1' }, { type: 'turn/end', data: { turn: 1 } })
  assert.equal(tracker.resolveActor(exec).userId, 'bob')
  emit('session/event', { id: 'session-1' }, { type: 'turn/end', data: { turn: 2 } })
  assert.equal(tracker.resolveActor(exec), undefined)

  emit('agent/inbox/claimed', { agent: { session: { id: 'session-1' } }, message: message('carol', 3), turn: 3 })
  emit('agent/disposed', { agent: { session: { id: 'session-1' } } })
  assert.equal(tracker.resolveActor(exec), undefined)
})

test('identity tracker fails closed for missing headers, non-IM sources, non-hosted and sub-agent sessions', () => {
  const records = new Map([['session-1', record('session-1')]])
  const { ctx, emit } = fakeCtx(records)
  const tracker = createIdentityTracker(ctx)

  for (const [sessionId, msg] of [
    ['session-1', message('alice', 1, { prefix: false, text: 'plain' })],
    ['session-1', message('alice', 1, { sourceKind: 'user-question-reply' })],
    ['session-2', message('alice', 1)],
    ['session-sub', message('alice', 1)],
  ]) {
    emit('agent/inbox/claimed', { agent: { session: { id: sessionId } }, message: msg, turn: 1 })
    assert.equal(tracker.resolveActor({ agent: { session: { id: sessionId } } }), undefined, `${sessionId}`)
  }
  assert.equal(tracker.resolveActor(undefined), undefined)
  assert.equal(tracker.resolveActor({ agent: {} }), undefined)
  // A sub-agent session that inherits a parent only through sessions.of() is still not tracked.
  emit('agent/inbox/claimed', { agent: { session: { id: 'session-1' } }, message: message('alice', 2), turn: 2 })
  assert.equal(tracker.resolveActor({ agent: { session: { id: 'session-1' } } })?.userId, 'alice')
  assert.equal(tracker.resolveActor({ agent: { session: { id: 'session-child' } } }), undefined)
})

test('same-turn claims from different users mark the turn ambiguous and deny writes until turn end (L2 steer)', () => {
  const records = new Map([['session-1', record('session-1')]])
  const { ctx, emit } = fakeCtx(records)
  const tracker = createIdentityTracker(ctx)
  const exec = { agent: { session: { id: 'session-1' } } }

  emit('agent/inbox/claimed', { agent: { session: { id: 'session-1' } }, message: message('alice', 1), turn: 1 })
  assert.equal(tracker.resolveActor(exec)?.userId, 'alice')
  // delivery=steer merges Bob's later message into Alice's running turn: both users are now
  // candidates for turn 1, so no write may be authorized for either of them.
  emit('agent/inbox/claimed', { agent: { session: { id: 'session-1' } }, message: message('bob', 2), turn: 1 })
  assert.equal(tracker.resolveActor(exec), undefined)
  assert.equal(tracker.active.get('session-1')?.ambiguous, true)
  // Even another claim by Alice in the same turn does not clear the ambiguity.
  emit('agent/inbox/claimed', { agent: { session: { id: 'session-1' } }, message: message('alice', 3), turn: 1 })
  assert.equal(tracker.resolveActor(exec), undefined)

  emit('session/event', { id: 'session-1' }, { type: 'turn/end', data: { turn: 1 } })
  assert.equal(tracker.resolveActor(exec), undefined)
  // A fresh turn starts clean.
  emit('agent/inbox/claimed', { agent: { session: { id: 'session-1' } }, message: message('alice', 4), turn: 2 })
  assert.equal(tracker.resolveActor(exec)?.userId, 'alice')
  emit('agent/inbox/claimed', { agent: { session: { id: 'session-1' } }, message: message('bob', 5), turn: 2 })
  assert.equal(tracker.resolveActor(exec), undefined)
  emit('session/event', { id: 'session-1' }, { type: 'turn/end', data: { turn: 2 } })
  emit('agent/inbox/claimed', { agent: { session: { id: 'session-1' } }, message: message('bob', 6), turn: 3 })
  assert.equal(tracker.resolveActor(exec)?.userId, 'bob')
})

test('write-user allow-list is exact and empty means deny-all', () => {
  assert.equal(isWriteUserAuthorized('alice', []), false)
  assert.equal(isWriteUserAuthorized('alice', undefined), false)
  assert.equal(isWriteUserAuthorized('', ['alice']), false)
  assert.equal(isWriteUserAuthorized('alice', ['alice']), true)
  assert.equal(isWriteUserAuthorized('alice', [' alice ']), true)
  assert.equal(isWriteUserAuthorized('bob', ['alice']), false)
})
