/**
 * Mattermost REST failures and their mapping onto the core `PlatformError` taxonomy.
 *
 * Rules (design §6.1):
 * - 401/403 -> `permission`, 400/422 -> `invalid`, 404 -> `not-found`, 413 -> `limit`, 429 -> `rate-limit`
 *   (with Retry-After), 5xx -> `retryable` with `published: 'unknown'`.
 * - A 4xx answer proves the platform published nothing (`published: 'no'`); a 5xx or transport failure does
 *   not prove that, so `published: 'unknown'` prevents DSH from blindly re-sending.
 * - Error messages carry the HTTP status and Mattermost error id/message only, never the request headers
 *   or the bot token.
 */

import { PlatformError } from '@deepseek-ai/cordis-plugin-im-core'

/** One non-2xx (or unusable) Mattermost answer. */
export class MattermostApiError extends Error {
  /**
   * @param {number} status - HTTP status (0 for a malformed answer without a usable status).
   * @param {string} [code] - Mattermost error id (e.g. `api.post.create_post.channel_id.app_error`).
   * @param {string} [detail] - Mattermost error message (never includes request headers).
   * @param {number} [retryAfterMs] - parsed `Retry-After`, when present on a 429.
   */
  constructor(status, code, detail, retryAfterMs) {
    const parts = [`Mattermost API answered ${status}`]
    if (code) parts.push(`[${code}]`)
    if (detail) parts.push(`: ${detail}`)
    super(parts.join(' '))
    this.name = 'MattermostApiError'
    this.status = status
    this.code = code
    this.detail = detail
    this.retryAfterMs = retryAfterMs
  }
}

/** Parse `Retry-After` (seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(value, now = Date.now()) {
  if (!value) return undefined
  const trimmed = String(value).trim()
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.max(0, Math.round(Number(trimmed) * 1000))
  const at = Date.parse(trimmed)
  if (Number.isFinite(at)) return Math.max(0, at - now)
  return undefined
}

/** Map a Mattermost REST error to the core taxonomy. */
export function classifyApiError(error) {
  if (error instanceof MattermostApiError) {
    const status = error.status
    const init = {
      ...error.code === undefined ? {} : { code: error.code },
      ...error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs },
    }
    if (status === 401 || status === 403) {
      return new PlatformError('permission', error.message, { ...init, published: 'no', cause: error })
    }
    if (status === 404) {
      return new PlatformError('not-found', error.message, { ...init, published: 'no', cause: error })
    }
    if (status === 413) {
      return new PlatformError('limit', error.message, { ...init, published: 'no', cause: error })
    }
    if (status === 429) {
      return new PlatformError('rate-limit', error.message, { ...init, published: 'no', cause: error })
    }
    if (status >= 500) {
      return new PlatformError('retryable', error.message, { ...init, published: 'unknown', cause: error })
    }
    return new PlatformError('invalid', error.message, { ...init, published: 'no', cause: error })
  }
  return undefined
}

/** Map any failure the adapter can see onto `PlatformError`. */
export function classify(error) {
  if (PlatformError.is(error)) return error
  const api = classifyApiError(error)
  if (api) return api
  const message = error instanceof Error ? error.message : String(error)
  if (error && typeof error === 'object' && error.code === 'TIMEOUT') {
    return new PlatformError('retryable', `Mattermost request timed out: ${message}`, { published: 'unknown', cause: error })
  }
  if (error instanceof DOMException && error.name === 'AbortError') {
    return new PlatformError('fatal', `Mattermost request was aborted: ${message}`, { published: 'unknown', cause: error })
  }
  if (error instanceof TypeError) {
    // undici wraps connection failures in `TypeError: fetch failed`; whether a sent request reached the
    // server is unknown, so a retry is not safe without an idempotency key.
    return new PlatformError('retryable', `Mattermost request failed: ${message}`, { published: 'unknown', cause: error })
  }
  return new PlatformError('fatal', `Mattermost request failed: ${message}`, { published: 'unknown', cause: error })
}

export default classify
