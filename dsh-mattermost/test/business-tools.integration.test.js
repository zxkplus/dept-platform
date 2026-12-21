import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { apply } from '../src/tools/index.js'
import { inboundChatDirectory } from '../src/kb-tools.js'

const packageDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const repoDir = path.dirname(packageDir)
const bridgeScript = path.join(repoDir, 'bot', 'dsh_tool_bridge.py')

test('code and attachment tools work end-to-end through the real Python bridge', async (t) => {
  if (spawnSync('git', ['--version']).status !== 0) return t.skip('git is not installed')
  if (spawnSync('python3', ['--version']).status !== 0) return t.skip('python3 is not installed')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-business-e2e-'))
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }))
  const mirror = path.join(temp, 'mirror')
  const repo = path.join(mirror, 'measure_project')
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'a.py'), 'def needle():\n    return 42\n')
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo })
  execFileSync('git', ['add', '.'], { cwd: repo })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo })

  const cwd = path.join(temp, 'work')
  const chatDir = inboundChatDirectory('mattermost:bot|chan-1')
  fs.mkdirSync(path.join(cwd, '.dsh', 'im', chatDir), { recursive: true })
  fs.writeFileSync(path.join(cwd, '.dsh', 'im', chatDir, 'note.txt'), '附件正文 橙色狐狸-5521')
  const previous = process.env.DEPT_CODE_DIR
  process.env.DEPT_CODE_DIR = mirror
  t.after(() => {
    if (previous === undefined) delete process.env.DEPT_CODE_DIR
    else process.env.DEPT_CODE_DIR = previous
  })

  const tools = []
  const im = {
    sessions: {
      get(sessionId) {
        return sessionId === 'session-1'
          ? { sessionId, bindings: [{ chat: 'mattermost:bot|chan-1', home: true }], composition: { cwd } }
          : undefined
      },
      of(sessionId) { return this.get(sessionId) },
    },
  }
  const ctx = { tools: { register(definition) { tools.push(definition) } }, im, on() {}, effect(factory) { return factory() } }
  apply(ctx, {
    bridgeScript,
    bridgeCwd: repoDir,
    outboxDir: path.join(cwd, 'outbox'),
    maxAttachmentBytes: 1024 * 1024,
  }, {})
  const tool = name => tools.find(definition => definition.name === name)
  const exec = { agent: { session: { id: 'session-1' } } }

  const info = await tool('repo_info').execute({}, exec)
  assert.equal(info.ok, true)
  assert.deepEqual(info.repos.map(item => item.repo), ['measure_project'])
  const commit = info.repos[0].commit

  const search = await tool('search_code').execute({ query: 'needle', repo: 'measure_project' }, exec)
  assert.equal(search.ok, true)
  assert.equal(search.results[0].path, 'src/a.py')
  assert.equal(search.results[0].line, 1)

  const read = await tool('read_code').execute({ repo: 'measure_project', path: 'src/a.py', start_line: 1, end_line: 1 }, exec)
  assert.equal(read.ok, true)
  assert.equal(read.commit, commit)
  assert.match(read.text, /^1: def needle\(\):/)

  const attachment = await tool('read_attachment').execute({ path: `.dsh/im/${chatDir}/note.txt` }, exec)
  assert.equal(attachment.ok, true)
  assert.equal(attachment.text, '附件正文 橙色狐狸-5521')
  assert.equal(attachment.path, `.dsh/im/${chatDir}/note.txt`)

  const unavailable = await tool('search_code').execute({ query: 'needle', repo: 'srv-profilometer-measurement' }, exec)
  assert.equal(unavailable.error.code, 'unavailable')
})
