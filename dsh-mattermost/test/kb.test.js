import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { apply, createKbService, validateKbRoot, KbError } from '../src/kb-tools.js'

const CHAT_KEY = 'mattermost:bot-id|chan-1'
const OTHER_CHAT_KEY = 'mattermost:bot-id|chan-2'
const chatDirOf = key => createHash('sha256').update(key).digest('hex').slice(0, 8)
const CHAT_DIR = chatDirOf(CHAT_KEY)
const OTHER_CHAT_DIR = chatDirOf(OTHER_CHAT_KEY)
const CALL_EXEC = { agent: { session: { id: 'session-1' } } }

function fakeIm(chatKeys = [CHAT_KEY]) {
  return {
    sessions: {
      of() {
        return { bindings: chatKeys.map(chat => ({ chat })) }
      },
      get() {
        return undefined
      },
    },
  }
}

function makeKb(t, { marker = { schema_version: 1, kind: 'department-kb', name: 'test' }, personal = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-kb-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const root = path.join(base, 'dept-kb')
  fs.mkdirSync(path.join(root, 'wiki'), { recursive: true })
  fs.mkdirSync(path.join(root, 'spaces', 'space-a', 'wiki'), { recursive: true })
  fs.mkdirSync(path.join(root, 'people'), { recursive: true })
  fs.mkdirSync(path.join(root, 'drafts'), { recursive: true })
  if (marker !== null) {
    fs.writeFileSync(path.join(root, '.dept-kb-root.json'), JSON.stringify(marker))
  }
  fs.writeFileSync(path.join(root, 'README.md'), '# 部门知识库\n\n总览与协作约定。')
  fs.writeFileSync(path.join(root, 'wiki', '标定.md'), '# 光路标定\n\n轮廓仪光路标定说明，先对准再采图。')
  fs.writeFileSync(path.join(root, 'wiki', 'index.md'), '# 索引\n\n光路标定 索引条目')
  fs.writeFileSync(path.join(root, 'wiki', 'log.md'), '# 日志\n\n光路标定 日志')
  fs.writeFileSync(path.join(root, 'wiki', '治理日志.md'), '# 每日整理\n\n光路标定 治理')
  fs.writeFileSync(path.join(root, 'spaces', 'space-a', 'wiki', '流程.md'), '# 流程\n\n评审与发布流程。')
  fs.writeFileSync(path.join(root, 'spaces', 'space-a', 'README.md'), '# space-a\n\n空间简介。')
  fs.writeFileSync(path.join(root, 'people', 'roster.json'), '{"people":{}}')
  fs.writeFileSync(path.join(root, 'drafts', '草稿.md'), '# 草稿\n\n未发布')
  const outside = path.join(base, 'outside.txt')
  fs.writeFileSync(outside, '# 外部\n\n光路标定 不应被读取')
  try {
    fs.symlinkSync(outside, path.join(root, 'wiki', 'escape.md'))
  } catch {
    // Symlinks may be unavailable on some filesystems; the test still covers the rest.
  }
  const personalDir = personal ? root : path.join(base, 'personal-kb')
  const previous = process.env.PERSONAL_KB_DIR
  process.env.PERSONAL_KB_DIR = personalDir
  t.after(() => {
    if (previous === undefined) delete process.env.PERSONAL_KB_DIR
    else process.env.PERSONAL_KB_DIR = previous
  })
  return { base, root, outside }
}

test('a valid department KB root passes marker validation', (t) => {
  const { root } = makeKb(t)
  assert.equal(validateKbRoot(root), fs.realpathSync(root))
})

test('missing, malformed or wrong markers fail closed', (t) => {
  const { root } = makeKb(t, { marker: null })
  assert.throws(() => validateKbRoot(root), KbError)
  fs.writeFileSync(path.join(root, '.dept-kb-root.json'), '{bad')
  assert.throws(() => validateKbRoot(root), KbError)
  fs.writeFileSync(path.join(root, '.dept-kb-root.json'), JSON.stringify({ schema_version: 2, kind: 'department-kb' }))
  assert.throws(() => validateKbRoot(root), KbError)
  fs.writeFileSync(path.join(root, '.dept-kb-root.json'), JSON.stringify({ schema_version: 1, kind: 'personal-kb' }))
  assert.throws(() => validateKbRoot(root), KbError)
  assert.throws(() => validateKbRoot(''), KbError)
  assert.throws(() => validateKbRoot(path.join(root, 'does-not-exist')), KbError)
})

test('the personal KB is refused even when it carries a valid marker', (t) => {
  const { root } = makeKb(t, { personal: true })
  assert.throws(() => validateKbRoot(root), /personal knowledge base/)
})

test('search covers wiki, spaces wiki and README files but skips index/log/governance files', (t) => {
  const { root } = makeKb(t)
  const service = createKbService({ kbRoot: root })
  const paths = service.documents.map(doc => doc.path).sort()
  assert.deepEqual(paths, ['README.md', 'spaces/space-a/README.md', 'spaces/space-a/wiki/流程.md', 'wiki/标定.md'])
  assert.ok(!paths.some(p => p.endsWith('index.md') || p.endsWith('log.md') || p.includes('治理日志')))
  assert.ok(!paths.some(p => p.startsWith('people/') || p.startsWith('drafts/') || p === 'wiki/escape.md'))

  const results = service.search('光路标定', 5)
  assert.equal(results.length, 1)
  assert.equal(results[0].path, 'wiki/标定.md')
  assert.equal(results[0].title, '光路标定')
  assert.match(results[0].snippet, /光路标定/)

  const space = service.search('评审 发布流程', 5)
  assert.equal(space[0].path, 'spaces/space-a/wiki/流程.md')
  assert.equal(service.search('完全不相关的查询词zzz', 5).length, 0)
})

test('kb_read validates paths, symlink escapes and the 64 KiB limit', async (t) => {
  const { root, outside } = makeKb(t)
  const service = createKbService({ kbRoot: root })
  const ok = await service.read('wiki/标定.md')
  assert.equal(ok.path, 'wiki/标定.md')
  assert.equal(ok.bytes, Buffer.byteLength(ok.text))
  assert.match(ok.text, /光路标定/)

  fs.mkdirSync(path.join(root, '.git'), { recursive: true })
  fs.writeFileSync(path.join(root, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n')
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules\n')
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Agent instructions\n')
  fs.mkdirSync(path.join(root, 'raw'), { recursive: true })
  fs.writeFileSync(path.join(root, 'raw', 'note.md'), '# raw note\n')
  fs.mkdirSync(path.join(root, 'templates'), { recursive: true })
  fs.writeFileSync(path.join(root, 'templates', 'template.md'), '# template\n')
  fs.writeFileSync(path.join(root, 'spaces', 'space-a', 'other.md'), '# not a wiki article\n')
  const allowed = await service.read('spaces/space-a/README.md')
  assert.match(allowed.text, /space-a/)
  for (const bad of [
    '', '/etc/passwd', '../secret.txt', 'wiki/../README.md', 'people/roster.json', 'drafts/草稿.md',
    'wiki/escape.md', 'wiki/missing.md', '.git/config', '.gitignore', 'AGENTS.md', 'raw/note.md',
    'templates/template.md', 'spaces/space-a/other.md', 'wiki/index.md', 'wiki/log.md', 'wiki/治理日志.md',
  ]) {
    await assert.rejects(() => service.read(bad), KbError, `expected rejection for ${JSON.stringify(bad)}`)
  }
  // The outside file is reachable only through the symlink, which must be refused.
  assert.equal(fs.existsSync(outside), true)

  fs.writeFileSync(path.join(root, 'wiki', 'big.md'), 'x'.repeat(64 * 1024 + 1))
  await assert.rejects(() => service.read('wiki/big.md'), /64 KiB|65536/)
})

test('tools are registered with the expected names and execute', async (t) => {
  const { root } = makeKb(t)
  const registered = []
  const ctx = { tools: { register(definition) { registered.push(definition) } } }
  apply(ctx, { kbRoot: root })
  assert.deepEqual(registered.map(tool => tool.name).sort(), ['kb_read', 'kb_search', 'read_inbound_file'])

  const search = registered.find(tool => tool.name === 'kb_search')
  const searchResult = await search.execute({ query: '光路标定', limit: 3 }, {})
  assert.equal(searchResult.results.length, 1)
  assert.deepEqual(Object.keys(searchResult.results[0]).sort(), ['path', 'snippet', 'title'])

  const read = registered.find(tool => tool.name === 'kb_read')
  const readResult = await read.execute({ path: 'README.md' }, {})
  assert.deepEqual(Object.keys(readResult).sort(), ['bytes', 'path', 'text'])
  assert.match(readResult.text, /部门知识库/)
  await assert.rejects(() => read.execute({ path: 'people/roster.json' }, {}), KbError)
})

test('read_inbound_file reads staged UTF-8 attachments under .dsh/im only', async (t) => {
  const { root } = makeKb(t)
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-inbound-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const chatDir = path.join(cwd, '.dsh', 'im', CHAT_DIR)
  const otherChatDir = path.join(cwd, '.dsh', 'im', OTHER_CHAT_DIR)
  fs.mkdirSync(chatDir, { recursive: true })
  fs.mkdirSync(otherChatDir, { recursive: true })
  fs.mkdirSync(path.join(cwd, 'outbox'), { recursive: true })
  const note = path.join(chatDir, '15.1-inbound-note.txt')
  fs.writeFileSync(note, '代号是 紫色海豚-7261，测试入站文本附件。')
  fs.writeFileSync(path.join(cwd, 'outbox', 'not-inbound.txt'), 'outbox file')
  fs.writeFileSync(path.join(chatDir, 'nul.txt'), Buffer.from('abc\u0000def'))
  fs.writeFileSync(path.join(chatDir, 'doc.pdf'), '%PDF-1.4 text-like but binary extension')
  fs.writeFileSync(path.join(chatDir, 'big.txt'), 'x'.repeat(64 * 1024 + 1))
  const otherNote = path.join(otherChatDir, '25.1-other.txt')
  fs.writeFileSync(otherNote, 'other chat secret')
  const outside = path.join(cwd, 'outside.txt')
  fs.writeFileSync(outside, 'outside')
  try {
    fs.symlinkSync(outside, path.join(chatDir, 'link.txt'))
  } catch {
    // Symlinks may be unavailable on some filesystems.
  }

  const registered = []
  apply({
    tools: { register(definition) { registered.push(definition) } },
    im: fakeIm(),
  }, { kbRoot: root, cwd })
  const tool = registered.find(definition => definition.name === 'read_inbound_file')
  assert.ok(tool)

  const byAbsolute = await tool.execute({ path: note }, CALL_EXEC)
  assert.equal(byAbsolute.path, `.dsh/im/${CHAT_DIR}/15.1-inbound-note.txt`)
  assert.equal(byAbsolute.bytes, Buffer.byteLength('代号是 紫色海豚-7261，测试入站文本附件。'))
  assert.match(byAbsolute.text, /紫色海豚-7261/)

  const byCwdRelative = await tool.execute({ path: `.dsh/im/${CHAT_DIR}/15.1-inbound-note.txt` }, CALL_EXEC)
  assert.equal(byCwdRelative.text, byAbsolute.text)
  const byRootRelative = await tool.execute({ path: '15.1-inbound-note.txt' }, CALL_EXEC)
  assert.equal(byRootRelative.text, byAbsolute.text)

  for (const bad of [
    '/etc/passwd',
    'outbox/not-inbound.txt',
    '../outside.txt',
    `.dsh/im/${CHAT_DIR}/missing.txt`,
    `.dsh/im/${CHAT_DIR}`,
    `.dsh/im/${CHAT_DIR}/nul.txt`,
    `.dsh/im/${CHAT_DIR}/doc.pdf`,
    `.dsh/im/${CHAT_DIR}/big.txt`,
    `.dsh/im/${CHAT_DIR}/link.txt`,
    `.dsh/im/${OTHER_CHAT_DIR}/25.1-other.txt`,
    otherNote,
    '',
  ]) {
    await assert.rejects(() => tool.execute({ path: bad }, CALL_EXEC), KbError, `expected rejection for ${JSON.stringify(bad)}`)
  }
  await assert.rejects(() => tool.execute({ path: `.dsh/im/${CHAT_DIR}/big.txt` }, CALL_EXEC), /64 KiB|65536/)
  await assert.rejects(() => tool.execute({ path: `.dsh/im/${CHAT_DIR}/doc.pdf` }, CALL_EXEC), /binary/)
  // A session bound to another chat directory cannot read this chat's staged file either.
  const otherSessionCtx = {
    tools: { register() {} },
    im: fakeIm([OTHER_CHAT_KEY]),
  }
  const otherRegistered = []
  otherSessionCtx.tools.register = definition => otherRegistered.push(definition)
  apply(otherSessionCtx, { kbRoot: root, cwd })
  const otherTool = otherRegistered.find(definition => definition.name === 'read_inbound_file')
  await assert.rejects(() => otherTool.execute({ path: note }, CALL_EXEC), KbError)
})

test('read_inbound_file fails when no inbound staging directory exists yet', async (t) => {
  const { root } = makeKb(t)
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-inbound-empty-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const registered = []
  apply({
    tools: { register(definition) { registered.push(definition) } },
    im: fakeIm(),
  }, { kbRoot: root, cwd })
  const tool = registered.find(definition => definition.name === 'read_inbound_file')
  await assert.rejects(() => tool.execute({ path: '.dsh/im/x.txt' }, CALL_EXEC), /no inbound attachment directory/)
})

test('plugin start fails closed when the marker is missing or the root is absent', (t) => {
  const { root } = makeKb(t, { marker: null })
  const ctx = { tools: { register() {} } }
  assert.throws(() => apply(ctx, { kbRoot: root }), KbError)
  assert.throws(() => createKbService({ kbRoot: path.join(root, 'missing') }), KbError)
})
