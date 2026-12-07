/**
 * The ONE rejection envelope for the whole stateleg-mcp commercial path
 * (AD-15).
 *
 * Every link of the pipeline (authenticate → resolve subscription → gate scope
 * → rate limit → execute → meter) rejects through this module, so later
 * stories add CHECKS, not formats. The code set is CLOSED and defined here in
 * full even though story 1.3 only raises three of the six — `scope_not_in_tier`
 * (1.5) and `rate_limited` (1.6) are reserved so the shape a client parses
 * never changes when those land.
 *
 * A rejection is never a partial success: callers emit the envelope and
 * nothing else, never a success shape with fields missing.
 *
 * ONE format, TWO ways to the wire — because the MCP SDK owns the JSON-RPC
 * response and a rejection raised inside a tool cannot become an HTTP status:
 *   1. PRE-TRANSPORT (authenticate, subscription): the envelope IS the HTTP
 *      body, with `mcpErrorStatus(code)` as the status (401/403/503).
 *   2. INSIDE a tool call (the tier gate): the envelope is JSON-stringified
 *      into an MCP tool result with `isError: true`, and the HTTP status is
 *      200 — the transport succeeded, the tool refused.
 * The shape a client parses is identical either way; only where it finds it
 * differs.
 *
 * Story 1.8 adds a WRAPPER, not a second format: a pre-transport rejection is
 * emitted inside a JSON-RPC 2.0 error response (`mcpJsonRpcRejection`) so a
 * real MCP client parses it and surfaces the message instead of discarding an
 * unrecognised body. The envelope below is preserved verbatim under
 * `error.data`, so the 1.3 contract survives intact — just nested.
 */

/** Closed set (AD-15). Nothing outside this list may reach a client. */
export const MCP_ERROR_CODES = [
  'unauthenticated',
  'credential_revoked',
  'subscription_lapsed',
  'scope_not_in_tier',
  'rate_limited',
  'service_unavailable',
  // SG-59 (HECVAT AIGN-02): the org's administrator turned AI connectors off.
  'ai_connectors_blocked',
] as const

export type McpErrorCode = (typeof MCP_ERROR_CODES)[number]

/**
 * Code → HTTP status.
 *
 * `unauthenticated` and `credential_revoked` are both 401: the caller's
 * credential is the problem in each case. `subscription_lapsed` is 403 —
 * the credential is fine, the account standing is not, so a client must not
 * retry with a different token.
 */
export const MCP_ERROR_STATUS: Record<McpErrorCode, number> = {
  unauthenticated: 401,
  credential_revoked: 401,
  subscription_lapsed: 403,
  scope_not_in_tier: 403,
  rate_limited: 429,
  service_unavailable: 503,
  ai_connectors_blocked: 403,
}

/**
 * Where a rejected caller goes to get a credential.
 *
 * Both live surfaces, not placeholders. Credentials are issued by hand, so the
 * address is the way to get one; the URL is the public StateGov site, which
 * says who we are. The old in-product Connect AI page
 * (`app.stategov.io/stateleg/connect`) died with the legacy app on 2026-10-26.
 * They are constants because the cutover (story 1.8) makes them the ONLY thing standing
 * between a caller who used to have an open endpoint and a working one — a
 * rejection that cannot be acted on is an outage with extra steps.
 */
export const MCP_CREDENTIAL_HELP_URL = 'https://stategov.io'
export const MCP_CREDENTIAL_HELP_EMAIL = 'ops@naturalstateintel.com'

/** The clause every credential-level rejection ends with. One string, so the
 *  request path cannot drift between codes.
 *
 *  The EMAIL leads: it is the only path that gets a credential. The site is
 *  named as "about StateGov", not as a setup page, because it is not one. */
const REQUEST_PATH =
  `Request one from ${MCP_CREDENTIAL_HELP_EMAIL}. ` +
  `About StateGov: ${MCP_CREDENTIAL_HELP_URL}`

/**
 * Default human-readable messages.
 *
 * `unauthenticated` is deliberately identical for "no header", "malformed
 * header" and "unknown token": distinguishing them tells an attacker whether a
 * guessed token exists. `credential_revoked` DOES differ, because that is a
 * state only a party who already held the credential can reach, and they need
 * it explained.
 *
 * Every message an UNAUTHENTICATED caller can reach names the request path
 * (story 1.8). The endpoint was open to anyone with the URL until the cutover,
 * so the 401 is the only document those callers will ever see; it has to carry
 * the whole instruction on its own. `service_unavailable` deliberately does
 * NOT — the caller's credential is not the problem there, and sending them to
 * request one would be wrong advice.
 */
export const MCP_ERROR_MESSAGES: Record<McpErrorCode, string> = {
  unauthenticated:
    'Missing or invalid credential. Send an issued token as `Authorization: Bearer <token>`. ' +
    REQUEST_PATH,
  credential_revoked: `This credential has been revoked. ${REQUEST_PATH}`,
  // NOT the request path: this caller's credential is fine, and telling them to
  // request a new one sends them down a path that cannot fix a lapsed
  // subscription. They need the same address, for a different ask.
  subscription_lapsed:
    'This subscription is not active. Restore it to continue using the StateLeg MCP. ' +
    `Contact ${MCP_CREDENTIAL_HELP_EMAIL}.`,
  scope_not_in_tier:
    'This tool is not included in your tier.',
  rate_limited:
    'Call limit reached for the current window.',
  service_unavailable:
    'The StateLeg MCP is temporarily unavailable. Retry shortly.',
  // Not a credential problem and not retryable: only the org's administrator
  // can turn AI connectors back on.
  ai_connectors_blocked:
    'AI connectors are disabled by your organization administrator.',
}

/**
 * What a caller is told to wait after a `service_unavailable` refusal.
 *
 * Lives here rather than in `rate-limit.ts` because the DB-free tools layer
 * emits this code too and must not import the limiter's runtime. Short and
 * finite ON PURPOSE: an envelope with no `retry_after` at all invites a tight
 * retry loop against the very dependency that is already failing.
 */
export const MCP_UNAVAILABLE_RETRY_SECONDS = 5

/** The wire shape. `retry_after`/`scope` are present only where meaningful. */
export type McpErrorEnvelope = {
  error: {
    code: McpErrorCode
    message: string
    /** Seconds until the caller may retry (rate limiting, story 1.6). */
    retry_after?: number
    /** The declared scope that was refused (tier gating, story 1.5). */
    scope?: string
  }
}

export type McpErrorOptions = {
  /** Override the default message. Never put a credential in here. */
  message?: string
  retryAfter?: number
  scope?: string
}

/** Build the envelope for a code. The only sanctioned way to shape a rejection. */
export function mcpErrorEnvelope(
  code: McpErrorCode,
  options: McpErrorOptions = {},
): McpErrorEnvelope {
  const error: McpErrorEnvelope['error'] = {
    code,
    message: options.message ?? MCP_ERROR_MESSAGES[code],
  }
  // Only a usable retry hint ships: NaN serializes to null and a negative or
  // fractional value tells a client to retry immediately, which is worse than
  // saying nothing (story 1.6 is the consumer).
  if (Number.isFinite(options.retryAfter) && (options.retryAfter as number) > 0) {
    error.retry_after = Math.ceil(options.retryAfter as number)
  }
  if (options.scope) error.scope = options.scope
  return { error }
}

/** HTTP status for a code. */
export function mcpErrorStatus(code: McpErrorCode): number {
  return MCP_ERROR_STATUS[code]
}

/**
 * Code → JSON-RPC 2.0 error number.
 *
 * JSON-RPC requires `error.code` to be an INTEGER, so the stable string code
 * cannot live there; it moves to `error.data.code` and these numbers exist only
 * to satisfy the framing. Values sit in -32000..-32099, the range JSON-RPC 2.0
 * reserves for implementation-defined server errors (-32768..-32000 as a whole
 * is reserved, and the pre-defined codes are all at or below -32600).
 *
 * `scope_not_in_tier` and `rate_limited` are mapped for completeness only —
 * both are raised INSIDE a tool call, where the SDK owns the JSON-RPC response
 * and the envelope rides in a 200 tool result (1.5/1.6). Nothing here changes
 * that.
 */
export const MCP_JSONRPC_ERROR_CODES: Record<McpErrorCode, number> = {
  unauthenticated: -32001,
  credential_revoked: -32002,
  subscription_lapsed: -32003,
  scope_not_in_tier: -32004,
  rate_limited: -32005,
  service_unavailable: -32006,
  ai_connectors_blocked: -32007,
}

/** A JSON-RPC 2.0 error response carrying one envelope. */
export type McpJsonRpcRejection = {
  jsonrpc: '2.0'
  /** Always null: the request was refused before its body was parsed, so there
   *  is no request id to echo. JSON-RPC 2.0 mandates null in exactly that case. */
  id: null
  error: {
    code: number
    message: string
    data: McpErrorEnvelope['error']
  }
}

/**
 * Wrap a pre-transport rejection so an MCP client can actually read it.
 *
 * Only for rejections raised BEFORE the transport exists (authenticate,
 * subscription). A bare `{"error":{…}}` body is not JSON-RPC, so a compliant
 * client treats it as a protocol violation and shows the user a transport
 * error instead of the sentence telling them how to get a credential — which
 * is the entire point of the cutover rejection. The envelope itself is
 * unchanged and preserved verbatim under `error.data`, so anything parsing the
 * 1.3 contract keeps working one level down.
 */
export function mcpJsonRpcRejection(envelope: McpErrorEnvelope): McpJsonRpcRejection {
  return {
    jsonrpc: '2.0',
    id: null,
    error: {
      code: MCP_JSONRPC_ERROR_CODES[envelope.error.code],
      message: envelope.error.message,
      data: envelope.error,
    },
  }
}
