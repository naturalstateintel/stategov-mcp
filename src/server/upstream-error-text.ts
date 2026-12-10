/**
 * Bounds what an upstream refusal body can put into a sentence we show a
 * person or a model. A 4xx body is upstream-controlled text: its `error` /
 * `code` field is only trusted when it looks like a code, and a free-text
 * `detail` is stripped of control and format characters and cut short.
 */

/** A machine code: letters, digits, `_`, space, `.`, `-`; at most 64 characters. */
const ERROR_CODE_RE = /^[a-z0-9_ .-]{1,64}$/i

/** Longest upstream detail sentence relayed verbatim. */
export const MAX_ERROR_DETAIL_CHARS = 200

/** The upstream error code when it has the shape of one, else null. */
export function safeErrorCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim()
  return ERROR_CODE_RE.test(v) ? v : null
}

/**
 * Upstream free text made safe to quote: control and invisible format
 * characters (bidi overrides, zero-width) become spaces, runs of whitespace
 * collapse, and the result is cut to `MAX_ERROR_DETAIL_CHARS`. Null when
 * nothing printable is left.
 */
export function safeErrorDetail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return null
  return cleaned.length > MAX_ERROR_DETAIL_CHARS ? `${cleaned.slice(0, MAX_ERROR_DETAIL_CHARS - 1)}…` : cleaned
}
