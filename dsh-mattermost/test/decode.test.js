import test from 'node:test'
import assert from 'node:assert/strict'
import { toText } from '@deepseek-ai/satori-element'
import { decodePost, ignoreReason, mentionsUser, threadRootOf } from '../src/adapter/decode.js'

const baseOptions = {
  selfId: 'bot-id',
  username: 'super-agent',
  serverUrl: 'http://mm.example',
  resourceUrl: (postId, fileId) => `satori:mattermost/bot-id/messages/${postId}/files/${fileId}`,
  now: () => 999,
}

function infoMap(entries) {
  return async (fileId) => entries[fileId]
}

test('mention recognition matches the existing Super-agent rules', () => {
  assert.equal(mentionsUser('@super-agent 请回答', 'super-agent'), true)
  assert.equal(mentionsUser('hi @Super-Agent!', 'super-agent'), true)
  assert.equal(mentionsUser('@super-agent2 hi', 'super-agent'), false)
  assert.equal(mentionsUser('mail a@super-agent.example', 'super-agent'), false)
  assert.equal(mentionsUser('no mention here', 'super-agent'), false)
  assert.equal(mentionsUser('', 'super-agent'), false)
})

test('thread root is root_id for replies and the post itself for top-level posts', () => {
  assert.equal(threadRootOf({ id: 'p1', root_id: '' }), 'p1')
  assert.equal(threadRootOf({ id: 'p2', root_id: 'root-1' }), 'root-1')
})

test('ignoreReason skips self, from_bot and system posts', () => {
  assert.equal(ignoreReason({ id: 'p', channel_id: 'c', user_id: 'bot-id' }, 'bot-id'), 'self')
  assert.equal(ignoreReason({ id: 'p', channel_id: 'c', user_id: 'u', props: { from_bot: 'true' } }, 'bot-id'), 'from-bot')
  assert.equal(ignoreReason({ id: 'p', channel_id: 'c', user_id: 'u', props: { from_bot: true } }, 'bot-id'), 'from-bot')
  assert.equal(ignoreReason({ id: 'p', channel_id: 'c', user_id: 'u', type: 'system_join_channel' }, 'bot-id'), 'system-post')
  assert.equal(ignoreReason({ id: 'p', channel_id: 'c', user_id: 'u', type: '', props: {} }, 'bot-id'), undefined)
  assert.equal(ignoreReason({ channel_id: 'c', user_id: 'u' }, 'bot-id'), 'missing-post-id')
})

test('top-level mention starts a thread keyed by the post itself', async () => {
  const post = {
    id: 'post-1',
    channel_id: 'chan-1',
    user_id: 'user-1',
    root_id: '',
    message: '@super-agent 这个平台怎么用',
    file_ids: [],
    create_at: 12345,
  }
  const message = await decodePost(post, {
    ...baseOptions,
    fileInfo: infoMap({}),
    channelType: 'O',
    channelName: 'town-square',
    senderName: 'alice',
  })
  assert.deepEqual(message.chat, { id: 'chan-1', type: 'group', name: 'town-square' })
  assert.deepEqual(message.thread, { id: 'post-1', root: 'post-1' })
  assert.deepEqual(message.sender, { id: 'user-1', name: 'alice' })
  assert.equal(message.mentions.self, true)
  assert.equal(message.mentions.all, false)
  assert.equal(message.time, 12345)
  assert.deepEqual(message.referrer, {
    v: 1,
    serverUrl: 'http://mm.example',
    channelId: 'chan-1',
    postId: 'post-1',
    threadRootId: 'post-1',
  })
  assert.equal(toText(message.content), '@super-agent 这个平台怎么用')
  assert.equal(message.raw, post)
})

test('a reply inside a thread carries the thread root and keeps mentions.all false', async () => {
  const post = {
    id: 'post-2',
    channel_id: 'chan-1',
    user_id: 'user-2',
    root_id: 'root-1',
    message: '@super-agent follow-up @all',
    file_ids: [],
    create_at: 2,
  }
  const message = await decodePost(post, {
    ...baseOptions,
    fileInfo: infoMap({}),
    channelType: 'O',
  })
  assert.deepEqual(message.thread, { id: 'root-1', root: 'root-1' })
  assert.equal(message.mentions.self, true)
  assert.equal(message.mentions.all, false)
  assert.equal(message.referrer.threadRootId, 'root-1')
})

test('a direct chat is addressed without a mention', async () => {
  const post = { id: 'dm-1', channel_id: 'dm', user_id: 'user-1', message: 'hello', file_ids: [], create_at: 1 }
  const message = await decodePost(post, {
    ...baseOptions,
    fileInfo: infoMap({}),
    channelType: 'D',
  })
  assert.equal(message.chat.type, 'direct')
  assert.equal(message.mentions.self, true)
})

test('only the triggering post file_ids are mapped, with internal satori URLs', async () => {
  const post = {
    id: 'post-3',
    channel_id: 'chan-1',
    user_id: 'user-1',
    message: '@super-agent 看图',
    file_ids: ['f-img', 'f-pdf', 'f-mp3', 'f-mp4', 'f-missing', 'f-other-channel'],
    create_at: 5,
  }
  const infos = {
    'f-img': { id: 'f-img', channel_id: 'chan-1', name: 'shot.png', mime_type: 'image/png', size: 10 },
    'f-pdf': { id: 'f-pdf', channel_id: 'chan-1', name: 'report.pdf', mime_type: 'application/pdf', size: 20 },
    'f-mp3': { id: 'f-mp3', channel_id: 'chan-1', name: 'voice.mp3', mime_type: 'audio/mpeg', size: 30 },
    'f-mp4': { id: 'f-mp4', channel_id: 'chan-1', name: 'clip.mp4', mime_type: 'video/mp4', size: 40 },
    'f-missing': undefined,
    'f-other-channel': { id: 'f-other-channel', channel_id: 'chan-2', name: 'secret.png', mime_type: 'image/png', size: 5 },
  }
  const message = await decodePost(post, {
    ...baseOptions,
    fileInfo: async (id) => {
      if (id === 'f-missing') throw new Error('file gone')
      return infos[id]
    },
    channelType: 'O',
  })
  const children = message.content.children
  const tags = children.map(child => child.type)
  assert.deepEqual(tags, ['p', 'img', 'file', 'audio', 'video', 'file'])
  const img = children.find(child => child.type === 'img')
  assert.equal(img.attrs.src, 'satori:mattermost/bot-id/messages/post-3/files/f-img')
  assert.equal(img.attrs.alt, 'shot.png')
  const file = children.find(child => child.type === 'file' && child.attrs.name === 'report.pdf')
  assert.equal(file.attrs.size, 20)
  const missing = children.filter(child => child.type === 'file' && child.attrs.name === 'file')
  assert.equal(missing.length, 1)
  assert.ok(!children.some(child => child.attrs?.name === 'secret.png'))
})

test('an empty post still produces non-empty content', async () => {
  const post = { id: 'post-4', channel_id: 'chan-1', user_id: 'user-1', message: '', file_ids: [], create_at: 1 }
  const message = await decodePost(post, { ...baseOptions, fileInfo: infoMap({}), channelType: 'O' })
  assert.equal(message.mentions.self, false)
  assert.ok(message.content.children.length > 0)
  assert.equal(toText(message.content), '[空消息]')
})
