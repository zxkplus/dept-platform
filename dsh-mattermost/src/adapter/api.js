/**
 * Minimal Mattermost v4 REST client used by the adapter.
 *
 * Every request carries `Authorization: Bearer <token>`; the token is never placed in a URL, log line or
 * error message. Requests go through the injected `ctx.http` service so the IM-isolated HTTP configuration
 * (proxy, timeout defaults, satori file handling) applies.
 */

import { MattermostApiError, parseRetryAfter } from './errors.js'

/** Encode one path segment. */
export function seg(value) {
  return encodeURIComponent(String(value))
}

/** Parse error metadata from a Mattermost JSON error body. */
function errorFromBody(status, text) {
  let code
  let detail
  if (text) {
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.id === 'string') code = parsed.id
        if (typeof parsed.message === 'string') detail = parsed.message
      }
    } catch {
      detail = String(text).slice(0, 200)
    }
    if (!detail && !code) detail = String(text).slice(0, 200)
  }
  return { code, detail }
}

/** One Mattermost REST client bound to a server and bot token. */
export class MattermostApi {
  /**
   * @param {object} options
   * @param {Function} options.http - `ctx.http` (callable `(url, config) => Promise<Response>`).
   * @param {string} options.baseUrl - instance root without trailing slash.
   * @param {string} options.token - bot token.
   * @param {number} [options.timeoutMs] - per-request timeout in milliseconds.
   */
  constructor({ http, baseUrl, token, timeoutMs = 30_000 }) {
    this.http = http
    this.baseUrl = String(baseUrl ?? '').replace(/\/+$/, '')
    this.token = token
    this.timeoutMs = timeoutMs
  }

  /** Authorization header for a request. */
  authHeaders(extra = {}) {
    return { Authorization: `Bearer ${this.token}`, ...extra }
  }

  /**
   * Perform one request and return the raw `Response`, throwing `MattermostApiError` on a non-2xx answer.
   * 3xx responses are not followed (`redirect: 'error'`), so a redirect cannot carry the bot token elsewhere.
   */
  async rawRequest(method, path, { json, form, signal, timeoutMs = this.timeoutMs, headers = {}, redirect = 'error' } = {}) {
    const url = this.baseUrl + path
    const requestHeaders = this.authHeaders(headers)
    let data
    if (json !== undefined) {
      requestHeaders['Content-Type'] = 'application/json'
      data = JSON.stringify(json)
    } else if (form !== undefined) {
      data = form
    }
    let response
    try {
      response = await this.http(url, {
        method,
        headers: requestHeaders,
        ...data === undefined ? {} : { data },
        signal,
        timeout: timeoutMs,
        redirect,
      })
    } catch (error) {
      // Connection failures / timeouts are classified by errors.js; do not wrap them here.
      throw error
    }
    if (!response.ok) {
      let text = ''
      try {
        text = await response.text()
      } catch {
        // The status is enough to classify the failure.
      }
      const { code, detail } = errorFromBody(response.status, text)
      const retryAfterMs = response.status === 429
        ? parseRetryAfter(response.headers.get('retry-after'))
        : undefined
      throw new MattermostApiError(response.status, code, detail, retryAfterMs)
    }
    return response
  }

  /** Perform one request and decode a JSON body (`null` for an empty body). */
  async jsonRequest(method, path, options = {}) {
    const response = await this.rawRequest(method, path, options)
    const text = await response.text()
    if (!text) return null
    try {
      return JSON.parse(text)
    } catch (error) {
      throw new Error(`Mattermost API returned invalid JSON for ${method} ${path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** `GET /api/v4/users/me` — the bot account behind the token. */
  getMe(signal) {
    return this.jsonRequest('GET', '/api/v4/users/me', { signal })
  }

  /**
   * `POST /api/v4/users/{userId}/typing` — publish a Mattermost "is typing…" event.
   * The endpoint returns an empty body; callers treat failures as best-effort hints.
   * @param {string} userId - bot user id.
   * @param {{ channel_id: string, parent_id?: string }} body
   * @param {AbortSignal} [signal]
   */
  async sendTyping(userId, body, signal) {
    if (typeof userId !== 'string' || !userId) {
      throw new Error('Mattermost typing requires a user id')
    }
    await this.rawRequest('POST', `/api/v4/users/${seg(userId)}/typing`, {
      json: body,
      signal,
      timeoutMs: Math.max(this.timeoutMs, 10_000),
    })
  }

  /** `GET /api/v4/posts/{postId}`. */
  getPost(postId, signal) {
    return this.jsonRequest('GET', `/api/v4/posts/${seg(postId)}`, { signal })
  }

  /** `GET /api/v4/files/{fileId}/info`. */
  getFileInfo(fileId, signal) {
    return this.jsonRequest('GET', `/api/v4/files/${seg(fileId)}/info`, { signal })
  }

  /** `GET /api/v4/files/{fileId}` — returns the raw streaming `Response`. */
  async downloadFile(fileId, signal) {
    return await this.rawRequest('GET', `/api/v4/files/${seg(fileId)}`, {
      signal,
      timeoutMs: Math.max(this.timeoutMs, 60_000),
    })
  }

  /** `POST /api/v4/posts` with a JSON body; returns the created post object. */
  async createPost(body, signal) {
    const post = await this.jsonRequest('POST', '/api/v4/posts', {
      json: body,
      signal,
      timeoutMs: Math.max(this.timeoutMs, 30_000),
    })
    if (!post || typeof post.id !== 'string' || !post.id) {
      throw new Error('Mattermost createPost returned no post id')
    }
    return post
  }

  /**
   * `PUT /api/v4/posts/{postId}/patch` — update a post's message.  Used by the temporary progress
   * message; callers treat failures as best-effort.
   * @param {string} postId
   * @param {{ message: string }} body
   * @param {AbortSignal} [signal]
   */
  async patchPost(postId, body, signal) {
    if (typeof postId !== 'string' || !postId) throw new Error('Mattermost patch requires a post id')
    await this.jsonRequest('PUT', `/api/v4/posts/${seg(postId)}/patch`, {
      json: body,
      signal,
      timeoutMs: Math.max(this.timeoutMs, 20_000),
    })
  }

  /**
   * `POST /api/v4/reactions` — add one reaction to a post as the given user.
   * @param {{ userId: string, postId: string, emojiName: string }} body
   * @param {AbortSignal} [signal]
   */
  async addReaction(body, signal) {
    if (!body?.userId || !body?.postId || !body?.emojiName) {
      throw new Error('Mattermost reaction requires user, post and emoji')
    }
    await this.rawRequest('POST', '/api/v4/reactions', {
      json: { user_id: body.userId, post_id: body.postId, emoji_name: body.emojiName },
      signal,
      timeoutMs: Math.max(this.timeoutMs, 20_000),
    })
  }

  /**
   * `DELETE /api/v4/users/{userId}/posts/{postId}/reactions/{emojiName}`.
   * @param {{ userId: string, postId: string, emojiName: string }} body
   * @param {AbortSignal} [signal]
   */
  async removeReaction(body, signal) {
    if (!body?.userId || !body?.postId || !body?.emojiName) {
      throw new Error('Mattermost reaction requires user, post and emoji')
    }
    await this.rawRequest('DELETE', `/api/v4/users/${seg(body.userId)}/posts/${seg(body.postId)}/reactions/${seg(body.emojiName)}`, {
      signal,
      timeoutMs: Math.max(this.timeoutMs, 20_000),
    })
  }

  /**
   * `POST /api/v4/files` multipart upload (`channel_id`, `files`). Returns the first `file_infos[0]`.
   *
   * @param {object} options
   * @param {string} options.channelId - channel the file belongs to (the resource scope).
   * @param {Uint8Array} options.data - file bytes.
   * @param {string} options.filename - uploaded file name.
   * @param {string} [options.mimeType] - content type.
   * @param {AbortSignal} [options.signal] - cancellation.
   */
  async uploadFile({ channelId, data, filename, mimeType, signal }) {
    if (!channelId) throw new Error('Mattermost upload requires a channel id')
    const form = new FormData()
    form.append('channel_id', channelId)
    form.append('files', new Blob([data], { type: mimeType || 'application/octet-stream' }), filename)
    const body = await this.jsonRequest('POST', '/api/v4/files', {
      form,
      signal,
      timeoutMs: Math.max(this.timeoutMs, 90_000),
    })
    const infos = body && Array.isArray(body.file_infos) ? body.file_infos : []
    const first = infos[0]
    if (!first || typeof first.id !== 'string' || !first.id) {
      throw new Error('Mattermost upload returned no file id')
    }
    return first
  }
}

export default MattermostApi
