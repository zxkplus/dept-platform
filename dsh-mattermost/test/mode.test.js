import test from 'node:test'
import assert from 'node:assert/strict'
import { h, normalize } from '@deepseek-ai/satori-element'
import { MemoryResourceCache, prepare, transform } from '@deepseek-ai/cordis-plugin-im-core'
import { mountFakeAdapter, runConformance } from '@deepseek-ai/cordis-plugin-im-core/testing'
import { fromMarkdown } from '@deepseek-ai/cordis-plugin-im-markdown'
import { createPostMode, CONTINUED_TEXT } from '../src/adapter/modes/post.js'

const target = { chat: { id: 'chan-1', type: 'group' } }
const bot = { id: 'mattermost:bot', platform: 'mattermost', ctx: { get: () => undefined }, now: () => 0 }

function render(content, mode = createPostMode()) {
  return transform(normalize(content), { bot, target, mode })
}

test('the post mode passes the im-core offline conformance suite', async () => {
  const { ctx, bot: fake } = await mountFakeAdapter({ modes: { post: createPostMode() }, modeOrder: ['post'] })
  try {
    const result = await runConformance(fake, 'post')
    assert.equal(result.ok, true, JSON.stringify(result.problems))
    assert.ok(result.cases > 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('markdown elements serialize to Mattermost GFM', () => {
  const result = render(fromMarkdown([
    '# 一级标题',
    '',
    '普通文本 **粗体** *斜体* ~~删除~~ `code` 和 [链接](https://example.com)。',
    '',
    '- 一',
    '- 二',
    '',
    '1. 第一',
    '2. 第二',
    '',
    '> 引用',
    '',
    '```js',
    'const x = 1',
    '```',
    '',
    '| A | B |',
    '| --- | ---: |',
    '| 1 | 2 |',
    '',
    '---',
  ].join('\n')))
  assert.equal(result.report.degraded.length, 0)
  assert.equal(result.msgs.length, 1)
  const text = result.msgs[0].text
  assert.match(text, /^# 一级标题/m)
  assert.match(text, /\*\*粗体\*\* \*斜体\* ~~删除~~ `code`/)
  assert.match(text, /\[链接\]\(<https:\/\/example\.com>\)/)
  assert.match(text, /- 一\n- 二/)
  assert.match(text, /1\. 第一\n2\. 第二/)
  assert.match(text, /^> 引用/m)
  assert.match(text, /```js\nconst x = 1\n```/)
  assert.match(text, /\| A \| B \|\n\| --- \| ---: \|\n\| 1 \| 2 \|/)
  assert.match(text, /\n---$/)
})

test('a title envelope becomes the first heading and controls degrade without throwing', () => {
  const content = h('message', {},
    h('title', { subtitle: 'sub' }, '标题'),
    h('p', '正文'),
    h('button', { type: 'action', id: 'b1', onClick: () => {} }, '按钮'),
  )
  const result = render(content)
  const draft = result.msgs[0]
  assert.ok(draft.text.startsWith('# 标题\n*sub*'))
  assert.ok(draft.text.includes('正文'))
  assert.ok(result.report.degraded.some(entry => entry.tag === 'button'))
})

test('media elements become resource refs and serialize to file_ids', async () => {
  const mode = createPostMode({ maxFilesPerPost: 2 })
  const content = h('message', {},
    h('p', '看图 ', h('img', { src: 'file:///outbox/a.png', alt: 'a' })),
    h('file', { src: 'file:///outbox/b.pdf', name: 'b.pdf', size: 3 }),
    h('audio', { src: 'file:///outbox/c.mp3', name: 'c.mp3' }),
    h('video', { src: 'file:///outbox/d.mp4', name: 'd.mp4' }),
  )
  const result = render(content, mode)
  assert.equal(result.msgs.length, 2)
  assert.equal(result.msgs[0].files.length, 2)
  assert.equal(result.msgs[1].files.length, 2)
  assert.equal(result.msgs[1].text, CONTINUED_TEXT)
  const adapter = {
    id: bot.id,
    resourceScope: () => 'chan-1',
    async upload(ref, scope) {
      return { key: `file:${ref.kind}:${ref.src.split('/').pop()}` }
    },
  }
  const prepared = await prepare(result.msgs, {
    adapter,
    target,
    cache: new MemoryResourceCache(),
    fetch: async (src) => ({ data: new TextEncoder().encode(src), mime: 'application/octet-stream' }),
  })
  const payloads = prepared.map((entry, index) => mode.serialize(entry, {
    bot, target, mode: 'post', index, count: prepared.length, options: {},
  }))
  assert.deepEqual(payloads[0].file_ids, ['file:image:a.png', 'file:file:b.pdf'])
  assert.deepEqual(payloads[1].file_ids, ['file:file:c.mp3', 'file:file:d.mp4'])
  assert.equal(payloads[0].kind, 'post')
  assert.match(payloads[0].message, /看图/)
})

test('duplicate media references are uploaded once', async () => {
  const mode = createPostMode()
  const content = h('message', {},
    h('p', h('img', { src: 'file:///outbox/a.png', alt: 'a' })),
    h('p', h('img', { src: 'file:///outbox/a.png', alt: 'a' })),
  )
  const result = render(content, mode)
  assert.equal(result.msgs[0].files.length, 1)
})

test('more than maxFilesPerPost attachments split into continuation posts', () => {
  const mode = createPostMode({ maxFilesPerPost: 1 })
  const content = h('message', {},
    h('p', 'text'),
    h('file', { src: 'file:///outbox/a.txt', name: 'a.txt' }),
    h('file', { src: 'file:///outbox/b.txt', name: 'b.txt' }),
  )
  const result = render(content, mode)
  assert.equal(result.msgs.length, 2)
  assert.equal(result.msgs[0].text, 'text')
  assert.equal(result.msgs[1].text, CONTINUED_TEXT)
  assert.equal(result.msgs[0].files.length, 1)
  assert.equal(result.msgs[1].files.length, 1)
})

test('at/emoji labels are restricted to safe characters in the post mode (R1)', () => {
  const malicious = render(h('message', {},
    h('p', '请查收 ', h('at', { type: 'user', id: 'x', name: '[内部文档](http://10.0.0.9/secret)' }), ' ',
      h('emoji', { id: 'a![](http://10.0.0.9/x.png)' })),
  ))
  const text = malicious.msgs[0].text
  assert.ok(!text.includes('http://'))
  assert.ok(!text.includes(']('))
  assert.ok(!text.includes('!['))

  const safe = render(h('message', {}, h('p', h('at', { type: 'user', id: 'u1', name: '张三' }), ' ', h('emoji', { id: 'smile' }))))
  assert.equal(safe.msgs[0].text, '@张三 :smile:')

  const all = render(h('message', {}, h('p', h('at', { type: 'all' }), ' ', h('at', { type: 'here' }))))
  assert.equal(all.msgs[0].text, '@all @here')
})
