/**
 * Mattermost WebSocket long connection (`/api/v4/websocket`).
 *
 * `WsClientBase` (im-core) owns reconnect/backoff and status events; this client only:
 * - re-learns the bot identity (`GET /api/v4/users/me`) before every connection attempt, so a reconnected
 *   socket always knows the real username (for `@mention` recognition) and user id;
 * - opens the socket through `ctx.http.ws(url, { headers: { Authorization: 'Bearer …' } })`;
 * - decodes text frames in arrival order and awaits `bot.receive(session)` for each `posted` event.
 *
 * Mattermost does not replay `posted` events missed while disconnected and has no per-message ACK: the PoC
 * has a message gap on reconnect and does no backfill (design §6.1).
 */

import { Status, WsClientBase } from '@deepseek-ai/cordis-plugin-im-core'

/** Build the WebSocket URL of a Mattermost server root. */
export function websocketUrl(serverUrl) {
  const url = new URL(serverUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const base = url.toString().replace(/\/+$/, '')
  return `${base}/api/v4/websocket`
}

/** Decode one WebSocket frame body into text. */
export async function frameText(data) {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data)
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data)
  if (typeof Blob !== 'undefined' && data instanceof Blob) return await data.text()
  if (data && typeof data.text === 'function') return await data.text()
  if (data instanceof Uint8Array) return new TextDecoder().decode(data)
  return undefined
}

/** WebSocket client of one Mattermost bot. */
export class MattermostWsClient extends WsClientBase {
  constructor(ctx, bot) {
    super(ctx, bot, bot.config.ws)
    /** @type {import('./bot.js').MattermostBot} */
    this.bot = bot
    bot.ws = this
  }

  async connect() {
    await this.start()
  }

  async disconnect() {
    await this.stop()
  }

  getActive() {
    return this.bot.isActive
  }

  setStatus(status, error) {
    this.bot.status = status
    this.bot.error = error
  }

  /** Re-learn the identity and open one socket. */
  async prepare(signal) {
    await this.bot.refreshIdentity(signal)
    signal.throwIfAborted()
    const url = websocketUrl(this.bot.serverUrl)
    const socket = this.bot.ctx.http.ws(url, {
      headers: { Authorization: `Bearer ${this.bot.config.token}` },
    })
    return socket
  }

  /** Wire event decoding onto one open socket; `WsClientBase` handles reconnects. */
  async accept(socket, signal) {
    let chain = Promise.resolve()
    const onMessage = (event) => {
      const task = chain.then(async () => {
        if (signal.aborted) return
        const text = await frameText(event.data)
        if (!text) return
        await this.bot.handleWebSocketFrame(text, signal)
      }).catch((error) => {
        this.bot.ctx.logger.warn('[%s] websocket event handling failed: %s', this.bot.id, error instanceof Error ? error.message : String(error))
      })
      chain = task
      this.track(task)
    }
    socket.addEventListener('message', onMessage)
    signal.addEventListener('abort', () => {
      socket.removeEventListener('message', onMessage)
    }, { once: true })
    this.bot.online()
  }
}

export default MattermostWsClient
