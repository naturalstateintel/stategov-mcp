import { describe, expect, it } from 'vitest'

import {
  MCP_CREDENTIAL_HELP_EMAIL,
  MCP_CREDENTIAL_HELP_URL,
  MCP_ERROR_CODES,
  MCP_ERROR_MESSAGES,
  MCP_JSONRPC_ERROR_CODES,
  mcpErrorEnvelope,
  mcpJsonRpcRejection,
} from '../errors.js'

import type { McpErrorCode } from '../errors.js'

/**
 * The envelope module is the ONE place the rejection shape is decided, so this
 * suite guards the two properties a client depends on and a human depends on:
 * the framing parses as JSON-RPC 2.0, and the message alone is enough to get a
 * credential (story 1.8 — the endpoint was open until the cutover, so the 401
 * is the only document some callers will ever read).
 */

/** Codes whose fix IS obtaining a credential, so the message has to carry the
 *  whole request path. `service_unavailable` deliberately does not send them to
 *  request a credential: it would be wrong advice. Neither does
 *  `subscription_lapsed` — that caller's credential is fine. */
const CREDENTIAL_CODES: Array<McpErrorCode> = ['unauthenticated', 'credential_revoked']

/** Every code an unauthenticated caller can reach names a way to reach a human,
 *  whatever the specific ask is. */
const REACHABLE_UNAUTHENTICATED: Array<McpErrorCode> = [...CREDENTIAL_CODES, 'subscription_lapsed']

describe('rejection messages name the request path', () => {
  it.each(CREDENTIAL_CODES)('%s tells the caller where to get a credential', (code) => {
    const message = MCP_ERROR_MESSAGES[code]
    expect(message).toContain(MCP_CREDENTIAL_HELP_URL)
    expect(message).toContain(MCP_CREDENTIAL_HELP_EMAIL)
  })

  it.each(REACHABLE_UNAUTHENTICATED)('%s names a contact', (code) => {
    expect(MCP_ERROR_MESSAGES[code]).toContain(MCP_CREDENTIAL_HELP_EMAIL)
  })

  // A holder of a VALID credential whose subscription lapsed must not be told
  // to request a credential — that is the one action that cannot help them.
  it('does not tell a lapsed subscriber to request a credential', () => {
    expect(MCP_ERROR_MESSAGES.subscription_lapsed).not.toMatch(/request (one|a credential)/i)
    expect(MCP_ERROR_MESSAGES.subscription_lapsed).toContain('Restore it')
  })

  // Real surfaces, not invented ones: the address is the one early-access
  // published and the URL is the live public site (the old Connect AI route
  // died with the legacy app).
  it('uses only the real contact and the real connect page', () => {
    expect(MCP_CREDENTIAL_HELP_EMAIL).toBe('ops@naturalstateintel.com')
    expect(MCP_CREDENTIAL_HELP_URL).toBe('https://stategov.io')
  })

  it('tells an unauthenticated caller which header to send', () => {
    expect(MCP_ERROR_MESSAGES.unauthenticated).toContain('Authorization: Bearer')
  })

  // No availability promise anywhere in customer-visible copy until uptime is
  // measured in production.
  it.each(MCP_ERROR_CODES)('%s publishes no availability percentage', (code) => {
    expect(MCP_ERROR_MESSAGES[code]).not.toMatch(/\d+(\.\d+)?\s*%/)
  })
})

describe('mcpJsonRpcRejection', () => {
  it.each(MCP_ERROR_CODES)('wraps %s as a valid JSON-RPC 2.0 error response', (code) => {
    const rejection = mcpJsonRpcRejection(mcpErrorEnvelope(code))

    expect(rejection.jsonrpc).toBe('2.0')
    // Null, not omitted and not an id: the request was refused before its body
    // was parsed, so there is nothing to echo. JSON-RPC 2.0 mandates null there.
    expect(rejection.id).toBeNull()
    // JSON-RPC requires an INTEGER code, which is exactly why the stable string
    // code had to move to `data`.
    expect(Number.isInteger(rejection.error.code)).toBe(true)
    // The implementation-defined server-error range.
    expect(rejection.error.code).toBeLessThanOrEqual(-32000)
    expect(rejection.error.code).toBeGreaterThanOrEqual(-32099)
    expect(rejection.error.message).toBe(MCP_ERROR_MESSAGES[code])
    expect(MCP_ERROR_CODES).toContain(rejection.error.data.code)
    expect(rejection.error.data.code).toBe(code)
  })

  it('gives each code its own integer, so a client can switch on it', () => {
    const numbers = Object.values(MCP_JSONRPC_ERROR_CODES)
    expect(new Set(numbers).size).toBe(numbers.length)
  })

  it('preserves the envelope verbatim under error.data', () => {
    const envelope = mcpErrorEnvelope('rate_limited', {
      retryAfter: 42,
      scope: 'commodity',
      message: 'Call limit reached.',
    })
    const rejection = mcpJsonRpcRejection(envelope)
    // Same object contract as story 1.3, one level down — nothing dropped,
    // nothing renamed.
    expect(rejection.error.data).toEqual(envelope.error)
  })

  it('round-trips through JSON without losing the machine-readable code', () => {
    const parsed = JSON.parse(
      JSON.stringify(mcpJsonRpcRejection(mcpErrorEnvelope('unauthenticated'))),
    )
    expect(parsed.error.data.code).toBe('unauthenticated')
  })

  // A rejection carries instructions, never a secret: nothing that looks like
  // an issued token may ever be echoed back in one.
  it('carries no credential material', () => {
    for (const code of MCP_ERROR_CODES) {
      const text = JSON.stringify(mcpJsonRpcRejection(mcpErrorEnvelope(code)))
      expect(text).not.toMatch(/sg_live_[A-Za-z0-9]/)
    }
  })
})
