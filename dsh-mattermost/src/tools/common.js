/**
 * Shared schema/render helpers for the Mattermost business tools.
 */

/** Permissive object schema for `{ ok: true, ... }` / `{ ok: false, error: { code, message } }` results. */
export const RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean', required: true },
    error: {
      type: 'object',
      additionalProperties: false,
      properties: {
        code: { type: 'string', required: true },
        message: { type: 'string', required: true },
      },
    },
  },
}

/** Return a structured tool error (never throws from a wrapper). */
export function errorResult(code, message) {
  return { ok: false, error: { code, message } }
}

/** Render one JSON tool result as a single text block. */
export function renderResult(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

/**
 * Exact hosted session record for the calling agent, if any.  Read-only tools use this for the
 * session cwd; write tools (t14) use the same exact lookup plus the identity tracker.
 * @param {object | undefined} im - `ctx.im`.
 * @param {object | undefined} exec - tool execution context.
 */
export function hostedRecord(im, exec) {
  const sessionId = exec?.agent?.session?.id
  if (typeof sessionId !== 'string' || !sessionId) return undefined
  return im?.sessions?.get?.(sessionId)
}

/** Session working directory of a hosted session record. */
export function sessionCwdOf(record) {
  const cwd = record?.composition?.cwd
  return typeof cwd === 'string' && cwd ? cwd : undefined
}
