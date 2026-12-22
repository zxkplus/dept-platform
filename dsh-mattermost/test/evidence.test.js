import test from 'node:test'
import assert from 'node:assert/strict'
import { h } from '@deepseek-ai/satori-element'
import {
  appendEvidence, EvidenceStore, extractEvidence, formatEvidence,
} from '../src/evidence.js'

const exec = (name, args, sessionId = 'im-1') => ({
  name,
  arguments: args,
  agent: { session: { id: sessionId } },
})

test('extractEvidence normalizes knowledge, code and device results', () => {
  const kb = extractEvidence('kb_search', { query: '整机' }, {
    results: [{ title: '整机软件', path: 'spaces/轮廓仪二代/wiki/facts/整机软件.md' }],
  })
  assert.deepEqual(kb.items, [{
    kind: 'kb', title: '整机软件', path: 'spaces/轮廓仪二代/wiki/facts/整机软件.md',
  }])

  const code = extractEvidence('read_code', { repo: 'measure_project' }, {
    repo: 'measure_project',
    path: 'measure_api/__main__.py',
    commit: 'dbfa3412aabbccdd',
    start_line: 14,
    end_line: 18,
  })
  assert.deepEqual(code.items, [{
    kind: 'code', repo: 'measure_project', path: 'measure_api/__main__.py',
    start: 14, end: 18, commit: 'dbfa3412',
  }])

  const device = extractEvidence('deploy1_get_run', { run_id: 'run-1' }, {
    tool: 'deploy_1.get_run', device: 'deploy_1', fetched_at: '2026-12-22T03:00:00Z',
  })
  assert.deepEqual(device.items, [{
    kind: 'device', tool: 'deploy1_get_run', ids: ['run_id=run-1'], fetchedAt: '2026-12-22T03:00:00Z',
  }])
})

test('evidence store dedupes, links commits and resets per turn', () => {
  const store = new EvidenceStore({ max: 2 })
  store.begin('im-1')
  store.addToolResult(exec('repo_info', {}, 'im-1'), {
    isError: false,
    value: { repos: [{ repo: 'measure_project', commit: 'dbfa3412aabbccdd' }] },
  })
  store.addToolResult(exec('search_code', { query: 'x' }, 'im-1'), {
    isError: false,
    value: { results: [{ repo: 'measure_project', path: 'measure_api/__main__.py', line: 14 }] },
  })
  store.addToolResult(exec('kb_read', { path: 'wiki/a.md' }, 'im-1'), {
    isError: false,
    value: { path: 'wiki/a.md', text: 'body' },
  })
  store.addToolResult(exec('kb_search', { query: 'x' }, 'im-1'), {
    isError: false,
    value: { results: [{ title: 'A', path: 'wiki/a.md' }] },
  })
  const items = store.items('im-1')
  assert.equal(items.length, 2)
  assert.equal(items[0].commit, 'dbfa3412')
  assert.equal(items[1].title, 'A')
  assert.match(formatEvidence(items), /代码：`measure_project\/measure_api\/__main__\.py:14` @ `dbfa3412`/)
  assert.match(formatEvidence(items), /知识库：A — `wiki\/a\.md`/)

  store.end('im-1')
  assert.deepEqual(store.items('im-1'), [])
})

test('appendEvidence only adds a text footer to non-empty session messages', () => {
  const store = new EvidenceStore()
  store.begin('im-1')
  store.addToolResult(exec('kb_read', { path: 'wiki/a.md' }, 'im-1'), {
    isError: false,
    value: { path: 'wiki/a.md', text: 'body' },
  })
  const outgoing = { content: [h.text('结论')], options: { session: 'im-1' } }
  assert.equal(appendEvidence(outgoing, store), true)
  assert.equal(outgoing.content.length, 2)
  assert.equal(outgoing.content[1].type, 'markdown')
  assert.match(outgoing.content[1].attrs.content, /依据（可复查）/)
  assert.match(outgoing.content[1].attrs.content, /知识库：.*`wiki\/a\.md`/)

  const singleMarkdown = { content: h.markdown('结论'), options: { session: 'im-1' } }
  assert.equal(appendEvidence(singleMarkdown, store), true)
  assert.equal(singleMarkdown.content.length, 2)
  assert.match(singleMarkdown.content[1].attrs.content, /依据（可复查）/)

  const fileOnly = { content: [h('file', { src: 'file:///tmp/a.txt', name: 'a.txt' })], options: { session: 'im-1' } }
  assert.equal(appendEvidence(fileOnly, store), false)
  const noSession = { content: [h.text('结论')], options: {} }
  assert.equal(appendEvidence(noSession, store), false)
  const dropped = { content: [h.text('结论')], options: { session: 'im-1' }, drop: 'blocked' }
  assert.equal(appendEvidence(dropped, store), false)
})

test('appendEvidence prefers evidence the answer actually cites', () => {
  const store = new EvidenceStore()
  store.begin('im-1')
  store.addToolResult(exec('kb_search', {}, 'im-1'), {
    isError: false,
    value: { results: [
      { title: '整机软件', path: 'wiki/a.md' },
      { title: '无关文章', path: 'wiki/b.md' },
    ] },
  })
  const outgoing = { content: h.markdown('结论见 `wiki/a.md`。'), options: { session: 'im-1' } }
  assert.equal(appendEvidence(outgoing, store), true)
  const footer = outgoing.content[1].attrs.content
  assert.match(footer, /整机软件/)
  assert.doesNotMatch(footer, /无关文章/)
})

test('failed tool results are not used as evidence', () => {
  const store = new EvidenceStore()
  store.begin('im-1')
  store.addToolResult(exec('kb_search', {}, 'im-1'), {
    isError: true,
    error: { code: 'unavailable' },
  })
  assert.deepEqual(store.items('im-1'), [])
})

test('a stale end does not clear evidence of a newer turn', () => {
  const store = new EvidenceStore()
  const first = store.begin('im-1')
  const second = store.begin('im-1')
  store.end('im-1', first)
  assert.ok(store.turns.get('im-1'))
  store.end('im-1', second)
  assert.equal(store.turns.get('im-1'), undefined)
})
