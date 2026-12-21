/**
 * Internal `satori:` resource route for inbound Mattermost attachments.
 *
 * Decode turns a post's `file_ids` into `img` / `file` / `audio` / `video` elements whose `src` is
 * `satori:mattermost/<selfId>/messages/<postId>/files/<fileId>`. `dsh-im` fetches that URL (media delivery,
 * `im_read_image`, `im_read_file`) through the core `http/fetch` hook, which reaches this handler.
 *
 * Authorization (design §4.3/§7.2): the file is served only when
 * - the post exists and its `file_ids` contains the requested file, and
 * - the file's `channel_id` equals the post's `channel_id`.
 *
 * The Mattermost token stays inside the adapter; the response forwards the upstream content type/name and
 * never a URL the model could use to read arbitrary files.
 */

import { MattermostApiError } from './errors.js'

function plainResponse(status, text) {
  return new Response(text, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

/**
 * Create the route handler bound to one bot.
 * @param {import('./bot.js').MattermostBot} bot - adapter with `api`, `getPostCached`, `fileInfo`.
 */
export function createResourceHandler(bot) {
  return async function handleResource(request) {
    const postId = request.params?.postId
    const fileId = request.params?.fileId
    if (!postId || !fileId) return plainResponse(404, 'not found')
    let post
    try {
      post = await bot.getPostCached(postId, request.signal)
    } catch (error) {
      if (error instanceof MattermostApiError) {
        if (error.status === 404 || error.status === 403) return plainResponse(error.status, 'not available')
        return plainResponse(502, 'upstream unavailable')
      }
      return plainResponse(502, 'upstream unavailable')
    }
    if (!post || typeof post !== 'object') return plainResponse(404, 'not found')
    const fileIds = Array.isArray(post.file_ids) ? post.file_ids : []
    if (!fileIds.includes(fileId)) return plainResponse(403, 'forbidden')
    if (typeof post.channel_id !== 'string' || !post.channel_id) return plainResponse(403, 'forbidden')

    let info
    try {
      info = await bot.fileInfo(fileId, request.signal)
    } catch (error) {
      if (error instanceof MattermostApiError && (error.status === 404 || error.status === 403)) {
        return plainResponse(error.status, 'not available')
      }
      return plainResponse(502, 'upstream unavailable')
    }
    if (!info || typeof info !== 'object') return plainResponse(404, 'not found')
    if (info.channel_id !== post.channel_id) return plainResponse(403, 'forbidden')
    if (Number.isFinite(info.delete_at) && info.delete_at > 0) return plainResponse(404, 'not found')

    let upstream
    try {
      upstream = await bot.api.downloadFile(fileId, request.signal)
    } catch (error) {
      if (error instanceof MattermostApiError && (error.status === 404 || error.status === 403)) {
        return plainResponse(error.status, 'not available')
      }
      return plainResponse(502, 'upstream unavailable')
    }
    const headers = new Headers()
    const contentType = upstream.headers.get('content-type') || info.mime_type || 'application/octet-stream'
    headers.set('Content-Type', contentType)
    const disposition = upstream.headers.get('content-disposition')
    if (disposition) {
      headers.set('Content-Disposition', disposition)
    } else if (typeof info.name === 'string' && info.name) {
      const encoded = encodeURIComponent(info.name)
      const kind = contentType.startsWith('image/') ? 'inline' : 'attachment'
      headers.set('Content-Disposition', `${kind}; filename*=UTF-8''${encoded}`)
    }
    if (Number.isFinite(info.size)) headers.set('Content-Length', String(info.size))
    headers.set('Cache-Control', 'no-store')
    headers.set('X-Content-Type-Options', 'nosniff')
    return new Response(upstream.body, { status: 200, headers })
  }
}

export default createResourceHandler
