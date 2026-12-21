/**
 * F1 regression: upload a real `file:` resource through the real `cordis-plugin-http` service.
 *
 * DSH 0.3.0-rc.2's core resource fetcher calls `ctx.http.get(src)`, which passes the lower-case method
 * `'get'` into the `http/fetch` hook; the file handler requires `init.method === 'GET'` and answers 405.
 * The old adapter path (`ctx.fetch(file:)`) therefore failed every `im_send_file` upload. This test mounts
 * the real Http service, wires `ctx.fetch` to the same failing path to prove it is not used, and performs a
 * genuine multipart upload to a local HTTP server acting as Mattermost.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { ResourceRef } from '@deepseek-ai/cordis-plugin-im-core'
import { MattermostApi } from '../src/adapter/api.js'
import { classify } from '../src/adapter/errors.js'
import { uploadResource } from '../src/adapter/upload.js'

test('uploadResource sends a real file: source through real Http and returns the Mattermost file id', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-f1-'))
  const fileBytes = Buffer.from('F1-real-file-bytes-\u0000\u0001\u00ff')
  const filePath = path.join(dir, 'sample.png')
  fs.writeFileSync(filePath, fileBytes)

  let received
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      received = { method: req.method, url: req.url, headers: req.headers, body }
      if (req.method === 'POST' && req.url === '/api/v4/files') {
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          file_infos: [{
            id: 'file-f1-42',
            name: 'sample.png',
            mime_type: 'image/png',
            size: fileBytes.length,
          }],
        }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{"id":"not_found","message":"not found"}')
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}`

  const ctx = new Context()
  await ctx.plugin(Http)
  t.after(async () => {
    await ctx.fiber.dispose()
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const api = new MattermostApi({
    http: ctx.http,
    baseUrl,
    token: 'secret-token',
    timeoutMs: 10_000,
  })
  const bot = {
    id: 'mattermost:bot-id',
    config: { maxUploadBytes: 1024 * 1024, outboxDir: dir },
    api,
    classify,
  }
  let fetchCalls = 0
  const prepareCtx = {
    target: { chat: { id: 'chan-1', type: 'group' } },
    signal: new AbortController().signal,
    cache: { get() {}, set() {} },
    // Mirror the DSH 0.3.0-rc.2 core path that used to break uploads: http.get(file:) answers 405.
    fetch: async (src) => {
      fetchCalls++
      let response
      try {
        response = await ctx.http.get(src, { responseType: raw => raw })
      } catch (error) {
        throw new Error(`ctx.fetch path failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!response.ok) throw new Error(`ctx.fetch path failed: HTTP ${response.status}`)
      return { data: new Uint8Array(await response.arrayBuffer()) }
    },
  }

  const resolved = await uploadResource(
    bot,
    new ResourceRef('image', pathToFileURL(filePath).href, { mime: 'image/png' }),
    'chan-1',
    prepareCtx,
  )

  assert.equal(resolved.key, 'file-f1-42')
  assert.equal(fetchCalls, 0, 'uploadResource must not call ctx.fetch (DSH 0.3.0-rc.2 http.get file: returns 405)')
  assert.ok(received, 'the local Mattermost stand-in received an upload request')
  assert.equal(received.method, 'POST')
  assert.equal(received.url, '/api/v4/files')
  assert.equal(received.headers.authorization, 'Bearer secret-token')
  assert.match(String(received.headers['content-type']), /^multipart\/form-data; boundary=/)
  const bodyText = received.body.toString('latin1')
  assert.match(bodyText, /name="channel_id"\r\n\r\nchan-1/)
  assert.match(bodyText, /name="files"; filename="sample\.png"/)
  assert.match(bodyText, /Content-Type: image\/png/)
  assert.ok(received.body.includes(fileBytes), 'the exact file bytes reached the upload endpoint')

})
