/**
 * The Mattermost Satori adapter (`MattermostBot`).
 *
 * One instance runs per Mattermost bot account (created by the connector from a bot record). It owns:
 * - the Mattermost REST client and the WebSocket client (`WsClientBase` from im-core);
 * - inbound decoding (`posted` -> `InboundMessage` with `thread = root_id || post.id`), then `bot.receive`;
 * - the single `post` mode and `upload`/`sendPayload`/`resourceScope`/`classify`;
 * - the internal `satori:` resource route for inbound attachments;
 * - `getMessage` for `im_read`.
 *
 * The adapter keeps no thread -> session mapping and no durable state: the router plugin and `dsh-im` own
 * sessions and recovery. `output` is `none` for this PoC; publications only happen through `im_send` /
 * `im_reply` / `im_send_file`, which call `sendPayload`.
 */

import { Adapter, PlatformError } from '@deepseek-ai/cordis-plugin-im-core'
import { MattermostApi } from './api.js'
import { Config, DEFAULT_MAX_FILES_PER_POST } from './config.js'
import { decodePost, ignoreReason } from './decode.js'
import { classify } from './errors.js'
import { createPostMode } from './modes/post.js'
import { makeReferrer, normalizeServerUrl, resolveRootId } from './referrer.js'
import { createResourceHandler } from './resources.js'
import { uploadResource } from './upload.js'
import { MattermostWsClient } from './ws.js'

/** Cache lifetime of `GET /api/v4/posts/{id}` for decode/route validation. */
const POST_CACHE_TTL_MS = 60_000
/** Cache lifetime of `GET /api/v4/files/{id}/info`. */
const FILE_INFO_CACHE_TTL_MS = 5 * 60_000
/** Upper bound of each in-memory metadata cache. */
const META_CACHE_MAX = 500

function cacheGet(map, key, ttlMs) {
  const hit = map.get(key)
  if (hit === undefined) return undefined
  if (hit.until <= Date.now()) {
    map.delete(key)
    return undefined
  }
  return hit.value
}

function cacheSet(map, key, value, ttlMs) {
  if (map.size >= META_CACHE_MAX && !map.has(key)) {
    const oldest = map.keys().next()
    if (!oldest.done) map.delete(oldest.value)
  }
  map.set(key, { value, until: Date.now() + ttlMs })
}

/** Mattermost platform adapter (default export of this package). */
export class MattermostBot extends Adapter {
  /** Schemastery schema, so the connector/loader validates the adapter configuration. */
  static Config = Config
  /**
   * `satori` is required by every `Bot` (it registers into `ctx.bots`); `http` is the IM-isolated HTTP
   * service used for REST and WebSocket.
   */
  static inject = ['satori', 'http']

  /** Only one mode: rich GFM text plus attachments. */
  modeOrder = ['post']

  constructor(ctx, config) {
    super(ctx, config, { id: `mattermost:${config.appId}`, platform: 'mattermost', adapter: 'mattermost' })
    /** Normalized instance root (no trailing slash). */
    this.serverUrl = normalizeServerUrl(config.serverUrl)
    /** REST client; its base URL is normalized here. */
    this.api = new MattermostApi({
      http: ctx.http,
      baseUrl: this.serverUrl,
      token: config.token,
      timeoutMs: config.requestTimeoutMs,
    })
    /** Mattermost username of the bot, learned from `/users/me`; used for `@mention` recognition. */
    this.botUsername = ''
    /** WebSocket client; assigned by its constructor in `ctx.plugin(MattermostWsClient, this)`. */
    this.ws = undefined
    /** @type {Map<string, { value: any, until: number }>} */
    this.fileInfoCache = new Map()
    /** @type {Map<string, { value: any, until: number }>} */
    this.postCache = new Map()
    this._modes = undefined

    // The internal route is how `dsh-im` downloads inbound attachments without seeing the bot token.
    this.defineInternalRoute('/messages/:postId/files/:fileId', createResourceHandler(this))

    // WsClientBase drives connect/reconnect/dispose through the plugin fiber.
    ctx.plugin(MattermostWsClient, this)
  }

  /**
   * Reveal one long text post progressively.  The post already exists (and is quoted/threaded like
   * any other publication); this only edits its message until the full content is visible.  A
   * failed edit falls back to one final full-content patch and never throws into the tool result.
   */
  scheduleTypewriter(postId, fullText, signal) {
    const total = fullText.length
    const steps = Math.max(6, Math.min(18, Math.ceil(total / 80)))
    const intervalMs = 120
    let step = 1
    let timer
    const tick = async () => {
      timer = undefined
      if (signal?.aborted) return
      step += 1
      const text = step >= steps ? fullText : fullText.slice(0, Math.ceil(total * step / steps))
      try {
        await this.api.patchPost(postId, { message: text })
      } catch (error) {
        this.ctx.logger?.debug?.('[mattermost] typewriter update failed: %s', error instanceof Error ? error.message : String(error))
        if (text !== fullText) {
          try {
            await this.api.patchPost(postId, { message: fullText })
          } catch {
            // The answer tool already reported the post as published; keep the failure best-effort.
          }
        }
        return
      }
      if (step >= steps) return
      timer = setTimeout(tick, intervalMs)
      timer.unref?.()
    }
    timer = setTimeout(tick, intervalMs)
    timer.unref?.()
  }

  /** The single `post` mode, built lazily so a bot that never sends needs no mode. */
  get modes() {
    if (this._modes === undefined) {
      this._modes = {
        post: createPostMode({ maxFilesPerPost: this.config.maxFilesPerPost ?? DEFAULT_MAX_FILES_PER_POST }),
      }
    }
    return this._modes
  }

  // -------------------------------------------------------------------------------------------------------------
  // Lifecycle

  /**
   * Learn the bot's own Mattermost identity. Called before every WebSocket connection attempt, so a reconnect
   * refreshes the username used for mention recognition.
   * @param {AbortSignal} [signal] - connection cancellation.
   */
  async refreshIdentity(signal) {
    const me = await this.api.getMe(signal)
    if (!me || typeof me.id !== 'string' || !me.id) {
      throw new Error('mattermost: /users/me returned no user id')
    }
    if (me.id !== this.config.appId) {
      throw new Error(`mattermost: token identity ${me.id} does not match configured appId ${this.config.appId}`)
    }
    this.selfId = me.id
    this.botUsername = typeof me.username === 'string' ? me.username : ''
    const user = { id: me.id, isBot: true }
    if (this.botUsername) user.name = this.botUsername
    this.user = user
  }

  connect() {
    if (!this.ws) throw new Error('mattermost: the WebSocket client is not installed')
    return this.ws.connect()
  }

  disconnect() {
    return this.ws?.disconnect() ?? Promise.resolve()
  }

  // -------------------------------------------------------------------------------------------------------------
  // Adapter hooks

  /** Uploads belong to the target channel's file space. */
  resourceScope(target, _kind) {
    return target.chat.id
  }

  upload(ref, scope, ctx) {
    return uploadResource(this, ref, scope, ctx)
  }

  classify(error) {
    return classify(error)
  }

  /**
   * Publish a Mattermost typing event for the bot itself.  This is a best-effort UX hint: a
   * missing identity, a lost permission or a transport error must never affect the answer.
   * @param {{ channelId?: string, parentId?: string }} target
   * @returns {Promise<boolean>} whether the request was accepted.
   */
  async sendTyping({ channelId, parentId } = {}) {
    if (typeof this.selfId !== 'string' || !this.selfId) return false
    if (typeof channelId !== 'string' || !channelId) return false
    const body = { channel_id: channelId }
    if (typeof parentId === 'string' && parentId) body.parent_id = parentId
    try {
      await this.api.sendTyping(this.selfId, body)
      return true
    } catch (error) {
      this.ctx.logger?.debug?.('[mattermost] typing indicator failed: %s', error instanceof Error ? error.message : String(error))
      return false
    }
  }

  /**
   * Create the temporary "agent is working" message.  The message is posted directly (not through
   * the session's reply tools) so it can be edited and removed without becoming part of the answer.
   * @param {{ channelId?: string, parentId?: string, message?: string }} target
   * @returns {Promise<string | null>} created post id, or null when the hint is unavailable.
   */
  async createProgressMessage({ channelId, parentId, message } = {}) {
    if (typeof channelId !== 'string' || !channelId) return null
    if (typeof message !== 'string' || !message.trim()) return null
    const body = { channel_id: channelId, message }
    if (typeof parentId === 'string' && parentId) body.root_id = parentId
    try {
      const post = await this.api.createPost(body)
      return typeof post?.id === 'string' && post.id ? post.id : null
    } catch (error) {
      this.ctx.logger?.debug?.('[mattermost] progress message create failed: %s', error instanceof Error ? error.message : String(error))
      return null
    }
  }

  /** Update one temporary progress message; returns false on failure. */
  async patchProgressMessage(postId, message) {
    if (typeof postId !== 'string' || !postId || typeof message !== 'string') return false
    try {
      await this.api.patchPost(postId, { message })
      return true
    } catch (error) {
      this.ctx.logger?.debug?.('[mattermost] progress message update failed: %s', error instanceof Error ? error.message : String(error))
      return false
    }
  }

  /** Remove one temporary progress message; returns false on failure. */
  async deleteProgressMessage(postId) {
    if (typeof postId !== 'string' || !postId) return false
    try {
      await this.api.deletePost(postId)
      return true
    } catch (error) {
      this.ctx.logger?.debug?.('[mattermost] progress message delete failed: %s', error instanceof Error ? error.message : String(error))
      return false
    }
  }

  /**
   * Publish one serialized `post` payload.
   *
   * Thread placement: explicit `target.thread` string > matching `Target.referrer` > `ctx.quote` fallback
   * (see `referrer.js`). The body sent is `{ channel_id, message, root_id?, file_ids? }` to
   * `POST /api/v4/posts`. The returned `SentPart` reports the actual thread and a fresh referrer for the
   * new post, so a later reply can stay in this thread.
   *
   * @param {{ kind?: string, message?: string, file_ids?: string[] }} payload - serialized post.
   * @param {import('@deepseek-ai/cordis-plugin-im-core').Target} target - target chat/thread.
   * @param {import('@deepseek-ai/cordis-plugin-im-core').SendContext} ctx - send context.
   */
  async sendPayload(payload, target, ctx) {
    if (!payload || typeof payload !== 'object' || (payload.kind !== undefined && payload.kind !== 'post')) {
      throw new PlatformError('invalid', `${this.id}: sendPayload expects one { kind: 'post' } payload`, { published: 'no' })
    }
    const message = typeof payload.message === 'string' ? payload.message : ''
    const fileIds = Array.isArray(payload.file_ids)
      ? payload.file_ids.filter(id => typeof id === 'string' && id.length > 0)
      : []
    if (fileIds.length > this.config.maxFilesPerPost) {
      throw new PlatformError('limit', `${this.id}: ${fileIds.length} attachments exceed the ${this.config.maxFilesPerPost}-per-post limit`, {
        published: 'no',
      })
    }
    if (!message && fileIds.length === 0) {
      throw new PlatformError('invalid', `${this.id}: refusing to send an empty post`, { published: 'no' })
    }
    const channelId = target?.chat?.id
    if (typeof channelId !== 'string' || !channelId) {
      throw new PlatformError('invalid', `${this.id}: target chat id is missing`, { published: 'no' })
    }
    const rootId = resolveRootId(this, target, ctx)
    const typewriter = this.config.typewriter !== false && fileIds.length === 0 && message.length >= 80
    const steps = Math.max(6, Math.min(18, Math.ceil(message.length / 80)))
    const initialText = typewriter ? message.slice(0, Math.ceil(message.length / steps)) : message
    const body = { channel_id: channelId, message: initialText }
    if (rootId !== undefined) body.root_id = rootId
    if (fileIds.length > 0) body.file_ids = fileIds

    const post = await this.api.createPost(body, ctx.options?.signal)
    if (typewriter && post.id) this.scheduleTypewriter(post.id, message, ctx.options?.signal)
    const threadRootId = rootId ?? post.id
    /** @type {import('@deepseek-ai/cordis-plugin-im-core').SentPart} */
    const part = {
      id: post.id,
      kind: 'post',
      time: Number.isFinite(post.create_at) ? post.create_at : Date.now(),
      referrer: makeReferrer({
        serverUrl: this.serverUrl,
        channelId,
        postId: post.id,
        threadRootId,
      }),
      raw: post,
    }
    if (rootId !== undefined) part.thread = { id: rootId, root: rootId }
    return part
  }

  // -------------------------------------------------------------------------------------------------------------
  // Reads

  /** `satori:` URL of one attachment of a post (served by the internal resource route). */
  getResourceUrl(postId, fileId) {
    return this.getInternalUrl(
      `/messages/${encodeURIComponent(postId)}/files/${encodeURIComponent(fileId)}`,
    )
  }

  /** Cached `GET /api/v4/files/{id}/info`. */
  async fileInfo(fileId, signal) {
    const cached = cacheGet(this.fileInfoCache, fileId, FILE_INFO_CACHE_TTL_MS)
    if (cached !== undefined) return cached
    const info = await this.api.getFileInfo(fileId, signal)
    if (info && typeof info === 'object') cacheSet(this.fileInfoCache, fileId, info, FILE_INFO_CACHE_TTL_MS)
    return info
  }

  /** Cached `GET /api/v4/posts/{id}` for decode and the resource route. */
  async getPostCached(postId, signal) {
    const cached = cacheGet(this.postCache, postId, POST_CACHE_TTL_MS)
    if (cached !== undefined) return cached
    const post = await this.api.getPost(postId, signal)
    if (post && typeof post === 'object') cacheSet(this.postCache, postId, post, POST_CACHE_TTL_MS)
    return post
  }

  /**
   * Read one post back as an `InboundMessage` (`im_read` / reference lookup). The post must belong to the
   * chat the caller is authorized for.
   */
  async getMessage(chat, id) {
    const post = await this.api.getPost(id)
    if (!post || typeof post !== 'object' || post.channel_id !== chat.id) {
      throw new Error(`Mattermost post ${id} is absent or belongs to another chat`)
    }
    return await this.decodePost(post, {
      channelType: chat.type === 'direct' ? 'D' : 'G',
      channelName: chat.name,
    })
  }

  /** Decode one post with this adapter's identity, caches and resource URL builder. */
  decodePost(post, meta = {}) {
    return decodePost(post, {
      selfId: this.selfId,
      username: this.botUsername,
      serverUrl: this.serverUrl,
      fileInfo: fileId => this.fileInfo(fileId),
      resourceUrl: (postId, fileId) => this.getResourceUrl(postId, fileId),
      channelType: meta.channelType,
      channelName: meta.channelName,
      senderName: meta.senderName,
    })
  }

  // -------------------------------------------------------------------------------------------------------------
  // Inbound WebSocket events

  /**
   * Handle one text frame from `/api/v4/websocket`. Only `posted` events are relevant; `user_added`, status
   * changes and other events are ignored. Each decoded message is awaited through `bot.receive(session)` so
   * `dsh-im` stores it (and deduplicates by post id) before the next frame is processed.
   *
   * @param {string} text - raw frame text.
   * @param {AbortSignal} [signal] - socket cancellation.
   */
  async handleWebSocketFrame(text, signal) {
    let event
    try {
      event = JSON.parse(text)
    } catch {
      return
    }
    if (!event || event.event !== 'posted') return
    const data = event.data && typeof event.data === 'object' ? event.data : {}
    let post = data.post
    if (typeof post === 'string') {
      try {
        post = JSON.parse(post)
      } catch {
        return
      }
    }
    if (!post || typeof post !== 'object') return
    const reason = ignoreReason(post, this.selfId)
    if (reason !== undefined) return
    const message = await this.decodePost(post, {
      channelType: typeof data.channel_type === 'string' ? data.channel_type : undefined,
      channelName: typeof data.channel_name === 'string' ? data.channel_name : undefined,
      senderName: typeof data.sender_name === 'string' ? data.sender_name : undefined,
    })
    if (signal?.aborted) return
    const session = this.session({
      type: 'message',
      id: post.id,
      timestamp: message.time,
      message,
    })
    await this.receive(session)
  }
}

export default MattermostBot
