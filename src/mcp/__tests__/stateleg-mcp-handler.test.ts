import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq, sql } from 'drizzle-orm'

import { clearDbForTesting, setDbForTesting } from '../../server/db/client.js'
import {
  mcpCredentials,
  mcpRateWindows,
  mcpSubscriptions,
  mcpUsage,
  tenants,
  watchlists,
} from '../../server/db/schema.js'
import { createTestDb } from '../../server/db/test-db.js'
import { issueCredential } from '../../server/mcp-commerce/credentials.js'
import { MCP_UNAVAILABLE_RETRY_SECONDS } from '../../server/mcp-commerce/errors.js'
import { resetCapWarningsForTesting } from '../../server/mcp-commerce/rate-limit.js'
import { MCP_SCOPES } from '../../server/mcp-commerce/scopes.js'
import { SERVER_INFO, TOOL_DEFS } from '../stateleg-tools'
import {
  MCP_MAX_REQUEST_BODY_BYTES,
  URL_CREDENTIAL_HINT,
  createStatelegMcpHandler,
  redactSensitiveText,
  resetOriginWarningsForTesting,
  resetTierWarningsForTesting,
} from '../stateleg-mcp-handler'

import type { Server } from 'node:http'
import type { TestDb } from '../../server/db/test-db.js'

/**
 * Drives the REAL handler over a real socket. The point of this suite is the
 * one guarantee a function-level test cannot make: that NOTHING answers a
 * JSON-RPC method for an unauthenticated caller — not `initialize`, not
 * `tools/list`, not `tools/call`.
 */

let server: Server
let baseUrl: string
let db: TestDb
// Captured so an assertion can prove no log line carried the plaintext token.
let logged: Array<string> = []
// console.warn only, so the operator-signal assertions can't be satisfied by an
// unrelated line on another channel.
let warned: Array<string> = []

beforeAll(async () => {
  server = createServer(createStatelegMcpHandler({ path: '/mcp', port: 0 }))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  baseUrl = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  )
})

beforeEach(async () => {
  db = await createTestDb()
  setDbForTesting(db)
  logged = []
  warned = []
  // The bad-tier log damper is process-wide state, so it has to be reset or a
  // later test would silently inherit an earlier one's suppression.
  resetTierWarningsForTesting()
  // Same reason: the origin-config warnings damp process-wide state.
  resetOriginWarningsForTesting()
  // Both streams, not just stderr: the leak assertion is only worth as much as
  // the set of sinks it watches.
  for (const channel of ['error', 'warn', 'log', 'info'] as const) {
    vi.spyOn(console, channel).mockImplementation((...args: Array<unknown>) => {
      const line = args.map(String).join(' ')
      logged.push(line)
      if (channel === 'warn') warned.push(line)
    })
  }
}, 20_000)

afterEach(() => {
  clearDbForTesting()
  vi.restoreAllMocks()
})

const MCP_ACCEPT = 'application/json, text/event-stream'

async function seedCredential(
  overrides: Partial<{ tier: string; status: string; tenantId: string }> = {},
): Promise<{ token: string; credentialId: string; subscriptionId: string }> {
  const subscriptionId = randomUUID()
  await db.insert(mcpSubscriptions).values({
    id: subscriptionId,
    tenantId: overrides.tenantId ?? null,
    email: `ops+${subscriptionId}@example.com`,
    tier: overrides.tier ?? 'builder',
    status: overrides.status ?? 'active',
  })
  const issued = await issueCredential({ subscriptionId })
  return { token: issued.token, credentialId: issued.credentialId, subscriptionId }
}

/**
 * Seed a subscription whose tier the app does NOT recognize.
 *
 * `mcp_subscriptions_tier_ck` (story 2.2) makes this state unreachable through
 * an ordinary write — that constraint is now the FIRST line of defense. The
 * runtime fail-closed guard below it is the second, and still has to hold for a
 * row that predates the constraint, arrives from a restore, or is edited by
 * hand. Dropping the check on this test's own throwaway pglite database is the
 * only way to construct that row and prove the guard.
 */
async function seedCredentialWithUnrecognizedTier(tier: string) {
  await db.execute(
    sql`ALTER TABLE mcp_subscriptions DROP CONSTRAINT mcp_subscriptions_tier_ck`,
  )
  return seedCredential({ tier })
}

function rpc(method: string, params?: Record<string, unknown>) {
  return { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }
}

const INITIALIZE_PARAMS = {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'test-client', version: '0.0.0' },
}

async function post(
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string }> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: MCP_ACCEPT, ...headers },
    body: JSON.stringify(body),
  })
  return { status: res.status, text: await res.text() }
}

describe('unauthenticated requests reach no MCP machinery', () => {
  it.each([
    ['initialize', rpc('initialize', INITIALIZE_PARAMS)],
    ['tools/list', rpc('tools/list')],
    ['tools/call', rpc('tools/call', { name: 'search_bills', arguments: {} })],
  ])('rejects %s with 401 unauthenticated', async (_name, body) => {
    const res = await post(body)
    expect(res.status).toBe(401)
    const parsed = JSON.parse(res.text)
    // JSON-RPC 2.0 framing (story 1.8): a bare `{"error":…}` body is a protocol
    // violation, and a client that discards it never shows the user the one
    // sentence explaining how to get a credential. The 1.3 envelope is intact
    // under `error.data`.
    expect(parsed).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: expect.any(Number),
        message: expect.any(String),
        data: { code: 'unauthenticated', message: expect.any(String) },
      },
    })
    expect(Number.isInteger(parsed.error.code)).toBe(true)
    // Never a success shape, never partial data.
    expect(parsed.result).toBeUndefined()
    expect(res.text).not.toContain('search_bills')
  }, 20_000)

  // The whole point of the cutover rejection: a caller who has only ever seen
  // the open endpoint can act on the 401 without any other document.
  it('tells a caller how to obtain a credential', async () => {
    const res = await post(rpc('tools/list'))
    const message = JSON.parse(res.text).error.message
    expect(message).toContain('https://stategov.io')
    expect(message).not.toContain('stateleg/connect')
    expect(message).toContain('ops@naturalstateintel.com')
    expect(message).toContain('Authorization: Bearer')
  }, 20_000)

  it('sends WWW-Authenticate with RFC 9728 resource metadata', async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: MCP_ACCEPT },
      body: JSON.stringify(rpc('tools/list')),
    })
    expect(res.status).toBe(401)
    const challenge = res.headers.get('www-authenticate') ?? ''
    expect(challenge).toMatch(/^Bearer /)
    expect(challenge).toContain(
      `resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
    )
  }, 20_000)

  it('never accepts the internal tenant header as a credential', async () => {
    const res = await post(rpc('tools/list'), { 'x-stateleg-me-token': 'tenant-token' })
    expect(res.status).toBe(401)
    expect(JSON.parse(res.text).error.data.code).toBe('unauthenticated')
  }, 20_000)

  it('rejects a wrong scheme and an unknown token identically', async () => {
    const basic = await post(rpc('tools/list'), { authorization: 'Basic abc' })
    const unknown = await post(rpc('tools/list'), {
      authorization: 'Bearer sg_live_0000000000000000000000000000000000000000000',
    })
    expect(basic.status).toBe(401)
    expect(basic.text).toBe(unknown.text)
  }, 20_000)

  /**
   * Byte-identical across every probe shape, INCLUDING the missing-header case
   * — the richer help text is exactly the kind of copy that tends to get
   * specialised per branch ("your token was not found…"), and each variation
   * is a probing oracle. Compared as raw text, not parsed objects, so key
   * order counts too.
   */
  it('answers every probe shape with a byte-identical body naming no tool', async () => {
    const probes: Array<Record<string, string>> = [
      {},
      { authorization: 'Basic abc' },
      { authorization: 'Bearer' },
      { authorization: 'Bearer not-a-token' },
      { authorization: 'Bearer sg_live_0000000000000000000000000000000000000000000' },
    ]
    const bodies = await Promise.all(
      probes.map((headers) => post(rpc('tools/call', { name: 'search_bills' }), headers)),
    )
    for (const res of bodies) {
      expect(res.status).toBe(401)
      expect(res.text).toBe(bodies[0].text)
    }
    for (const tool of TOOL_DEFS) expect(bodies[0].text).not.toContain(tool.name)
  }, 30_000)
})

/**
 * RFC 9728 protected-resource discovery (story 1.8). A client fetches it
 * BECAUSE it has no credential, so it has to answer unauthenticated — and it
 * describes the resource only, never the catalogue behind it.
 */
describe('protected-resource metadata', () => {
  it('serves the document unauthenticated and correctly shaped', async () => {
    const res = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)
    expect(res.status).toBe(200)
    const doc = await res.json()
    expect(doc.resource).toBe(`${baseUrl}/mcp`)
    expect(doc.resource_documentation).toBe('https://stategov.io')
    expect(doc.bearer_methods_supported).toEqual(['header'])
    // Only scopes a tool actually declares — advertising a scope nothing serves
    // would be a fabricated capability.
    const declared = new Set(TOOL_DEFS.map((t) => t.scope))
    expect(doc.scopes_supported).toEqual(MCP_SCOPES.filter((s) => declared.has(s)))
    // Pinned LITERALLY, not re-derived: the assertion above computes its
    // expectation from `TOOL_DEFS` the same way the handler does, so it passes
    // identically whether or not a given scope is served. Story 3.3's externally
    // visible claim is that `amendments` IS, and story 3.2's is that `money` now is
    // too — the last reserved scope, so every taxonomy member is served today.
    expect(doc.scopes_supported).toContain('amendments')
    expect(doc.scopes_supported).toContain('money')
    // No assertion that the list is SHORTER than the taxonomy: the reserved
    // scopes are meant to appear the day a tool declares one, and pinning the
    // gap would turn that intended growth into a false regression here.
    for (const scope of doc.scopes_supported as Array<string>) {
      expect(TOOL_DEFS.some((t) => t.scope === scope)).toBe(true)
    }
  }, 20_000)

  // A discovery probe that 404s tells a client there is no document at all.
  it('tolerates a trailing slash and answers HEAD', async () => {
    const slash = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/`)
    expect(slash.status).toBe(200)
    const head = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`, {
      method: 'HEAD',
    })
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')
    // HEAD must answer the headers GET would, size included.
    const get = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)
    expect(head.headers.get('content-length')).toBe(get.headers.get('content-length'))
    expect(Number(head.headers.get('content-length'))).toBeGreaterThan(0)
  }, 20_000)

  // Both header values are attacker-controlled on an endpoint anyone can reach.
  it('reflects a proxy hop but discards a malformed one', async () => {
    const forwarded = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`, {
      headers: { 'x-forwarded-host': 'mcp.stategov.io', 'x-forwarded-proto': 'https' },
    })
    // Honest reflection of a proxy hop is the intended behaviour...
    expect((await forwarded.json()).resource).toBe('https://mcp.stategov.io/mcp')

    // ...but a value that would break the quoting of the `resource_metadata`
    // parameter, or a scheme that is not http/https, is discarded — and the
    // perfectly good `Host` behind it is used instead of a blind `localhost`.
    const broken = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`, {
      headers: { 'x-forwarded-host': 'evil".example', 'x-forwarded-proto': 'javascript' },
    })
    expect((await broken.json()).resource).toBe(`${baseUrl}/mcp`)

    const challenge = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: MCP_ACCEPT,
        'x-forwarded-host': 'evil".example',
      },
      body: JSON.stringify(rpc('tools/list')),
    })
    expect(challenge.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
    )
  }, 20_000)

  // A proxy chain APPENDS, so the caller writes the FIRST element and our own
  // edge writes the LAST. Reading the first hands an anonymous caller the
  // `resource` URL that every credential-less client is told to follow.
  it('takes the last forwarding hop, not the caller-supplied first one', async () => {
    const res = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`, {
      headers: {
        'x-forwarded-host': 'evil.example, mcp.stategov.io',
        'x-forwarded-proto': 'https',
      },
    })
    expect((await res.json()).resource).toBe('https://mcp.stategov.io/mcp')
  }, 20_000)

  // The metadata document varies with caller-influenced headers whenever
  // MCP_PUBLIC_ORIGIN is unset, so a shared cache must never replay one
  // caller's derived origin to another.
  it('marks the metadata document uncacheable', async () => {
    const res = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('vary')).toContain('x-forwarded-host')
  }, 20_000)

  // 404 tells a discovery probe "no metadata document exists here", which is a
  // materially different (and wrong) conclusion from "wrong method".
  it('answers 405 for a non-GET method on the metadata route', async () => {
    const res = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`, {
      method: 'POST',
    })
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toBe('GET, HEAD')
  }, 20_000)

  // Header derivation is a fallback, not a deployment plan: the runbook sets
  // this before the flip and nothing else enforces that it was set.
  it('warns once when MCP_PUBLIC_ORIGIN is unset', async () => {
    await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)
    await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)
    expect(warned.filter((l) => l.includes('MCP_PUBLIC_ORIGIN is not set'))).toHaveLength(1)
  }, 20_000)

  // Damped per value: an operator who replaces one typo with another has to
  // see the second one.
  it('warns again when a DIFFERENT invalid MCP_PUBLIC_ORIGIN is configured', async () => {
    try {
      for (const value of ['mcp.stategov.io', 'also-not-an-origin']) {
        process.env.MCP_PUBLIC_ORIGIN = value
        await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)
        await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)
      }
    } finally {
      delete process.env.MCP_PUBLIC_ORIGIN
    }
    expect(warned.filter((l) => l.includes('ignoring invalid MCP_PUBLIC_ORIGIN'))).toHaveLength(2)
  }, 20_000)

  // The configured origin is the honest production answer and outranks headers.
  it('prefers MCP_PUBLIC_ORIGIN over the forwarding headers', async () => {
    process.env.MCP_PUBLIC_ORIGIN = 'https://mcp.stategov.io/'
    try {
      const res = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`, {
        headers: { 'x-forwarded-host': 'evil.example' },
      })
      expect((await res.json()).resource).toBe('https://mcp.stategov.io/mcp')
    } finally {
      delete process.env.MCP_PUBLIC_ORIGIN
    }
  }, 20_000)

  // Operator input gets the same validation as a forged header: a value with no
  // scheme, a stray quote, or a path is a typo, and publishing it would emit an
  // unusable `resource` and an unparseable challenge.
  it.each([
    'mcp.stategov.io',
    'https://mcp".stategov.io',
    'javascript://mcp.stategov.io',
    'not an origin',
  ])('discards an invalid MCP_PUBLIC_ORIGIN (%s)', async (value) => {
    process.env.MCP_PUBLIC_ORIGIN = value
    try {
      const res = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)
      expect((await res.json()).resource).toBe(`${baseUrl}/mcp`)
    } finally {
      delete process.env.MCP_PUBLIC_ORIGIN
    }
  }, 20_000)

  // A configured origin is an ORIGIN: any path it carries is dropped rather
  // than concatenated in front of the resource path.
  it('reduces a configured origin to scheme and authority', async () => {
    process.env.MCP_PUBLIC_ORIGIN = 'https://mcp.stategov.io/some/path?x=1'
    try {
      const res = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)
      expect((await res.json()).resource).toBe('https://mcp.stategov.io/mcp')
    } finally {
      delete process.env.MCP_PUBLIC_ORIGIN
    }
  }, 20_000)

  // Passes the character class, is not an authority. Reflected verbatim it
  // would publish a resource URL no client can parse.
  it.each(['::::', '[[[[', 'a'.repeat(300)])(
    'discards a forwarded host that is not a real authority (%s)',
    async (host) => {
      const res = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`, {
        headers: { 'x-forwarded-host': host },
      })
      // Falls through to the `Host` this request actually arrived on.
      expect((await res.json()).resource).toBe(`${baseUrl}/mcp`)
    },
    20_000,
  )

  // Absent ON PURPOSE: we run no authorization server, and advertising one
  // would send every compliant client into a discovery flow that dead-ends.
  it('advertises no authorization server and no tool', async () => {
    const text = await (
      await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)
    ).text()
    expect(JSON.parse(text)).not.toHaveProperty('authorization_servers')
    for (const tool of TOOL_DEFS) expect(text).not.toContain(tool.name)
  }, 20_000)

  // Clients derive the path either way (RFC 9728 inserts the resource path).
  it('answers the path-inserted form too', async () => {
    const res = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`)
    expect(res.status).toBe(200)
    expect((await res.json()).resource).toBe(`${baseUrl}/mcp`)
  }, 20_000)
})

describe('credential state', () => {
  it('rejects a revoked credential with 401 credential_revoked', async () => {
    const { token, credentialId } = await seedCredential()
    await db
      .update(mcpCredentials)
      .set({ revokedAt: new Date() })
      .where(eq(mcpCredentials.id, credentialId))
    const res = await post(rpc('tools/list'), { authorization: `Bearer ${token}` })
    expect(res.status).toBe(401)
    expect(JSON.parse(res.text).error.data.code).toBe('credential_revoked')
    // A revoked holder is the one caller who needs the request path most.
    expect(JSON.parse(res.text).error.message).toContain('ops@naturalstateintel.com')
  }, 20_000)

  it('rejects a lapsed subscription with 403 subscription_lapsed', async () => {
    const { token } = await seedCredential({ status: 'past_due' })
    const res = await post(rpc('tools/list'), { authorization: `Bearer ${token}` })
    expect(res.status).toBe(403)
    expect(JSON.parse(res.text).error.data.code).toBe('subscription_lapsed')
    expect(JSON.parse(res.text).error.message).toContain('ops@naturalstateintel.com')
  }, 20_000)
})

describe('a valid credential reaches the MCP transport', () => {
  it('answers tools/list and stamps last_used_at', async () => {
    const { token, credentialId } = await seedCredential()
    const res = await post(rpc('tools/list'), { authorization: `Bearer ${token}` })

    expect(res.status).toBe(200)
    // Streamable HTTP replies as an SSE frame; the JSON-RPC payload is inline.
    expect(res.text).toContain('"tools"')
    expect(res.text).toContain('search_bills')
    // Scope is server-side pricing metadata (AD-7) and must not appear on any
    // listed tool. Asserted structurally, per tool, rather than as a substring
    // over the whole frame: a substring check goes red the first time a tool
    // takes an input parameter named `scope`, which is legitimate and would
    // read as a pricing leak. The guard that actually catches a `...def`
    // spread lives in stateleg-tools.test.ts, at the registerTool boundary —
    // the MCP SDK rebuilds tools/list from a fixed allowlist, so a leak is
    // invisible here by the time it reaches the wire.
    // Parse the SSE `data:` line rather than slicing from the first `{`: an
    // `id:`/`event:` field or a second frame would otherwise turn this into a
    // JSON parse error and take the surrounding tools/list regression down
    // with it.
    const frame = res.text.split('\n').find((line) => line.startsWith('data:'))
    const listed = JSON.parse(frame!.slice('data:'.length)).result.tools
    expect(listed.length).toBeGreaterThan(0)
    for (const tool of listed) expect(tool).not.toHaveProperty('scope')
    const byName = Object.fromEntries(listed.map((t: { name: string }) => [t.name, t]))
    expect(byName.get_today_pulse.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    })
    // Assert the actual tools/list response independently of TOOL_DEFS.
    for (const name of [
      'remove_from_watch_list',
      'clip_delete',
      'clip_publish',
      'clip_moments_settings',
      'alerts_settings_update',
      'whip_record_position',
      'whip_assign_legislator',
    ]) {
      expect(byName[name].annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: true })
    }
    for (const name of ['add_to_watch_list', 'whip_add_note']) {
      expect(byName[name].annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: false })
    }

    const rows = await db
      .select({ lastUsedAt: mcpCredentials.lastUsedAt })
      .from(mcpCredentials)
      .where(eq(mcpCredentials.id, credentialId))
    expect(rows[0].lastUsedAt).toBeInstanceOf(Date)
  }, 20_000)

  it('answers prompts/list and prompts/get for a valid credential and refuses unauthenticated', async () => {
    const unauth = await post(rpc('prompts/list'))
    expect(unauth.status).toBe(401)

    const { token } = await seedCredential()
    const listedRes = await post(rpc('prompts/list'), { authorization: `Bearer ${token}` })
    expect(listedRes.status).toBe(200)
    const listFrame = listedRes.text.split('\n').find((line) => line.startsWith('data:'))
    const promptNames = JSON.parse(listFrame!.slice('data:'.length)).result.prompts.map(
      (p: { name: string }) => p.name,
    )
    expect(promptNames).toEqual([
      'morning-briefing',
      'friday-client-report',
      'hearing-prep',
      'capitol-menubar-app',
      'hearing-quote-desk-app',
      'which-room',
      'tracked-amendment-radar',
      'campus-review-matrix',
      'association-bill-triage',
    ])

    const gotRes = await post(
      rpc('prompts/get', { name: 'capitol-menubar-app', arguments: { poll_minutes: '10' } }),
      { authorization: `Bearer ${token}` },
    )
    expect(gotRes.status).toBe(200)
    expect(gotRes.text).toContain('get_today_pulse')
    expect(gotRes.text).toContain('10 minutes')
  }, 20_000)

  it('completes initialize', async () => {
    const { token } = await seedCredential()
    const res = await post(rpc('initialize', INITIALIZE_PARAMS), {
      authorization: `Bearer ${token}`,
    })
    expect(res.status).toBe(200)
    expect(res.text).toContain('serverInfo')
  }, 20_000)

  it('delivers the envelope instructions and the registry version on the wire', async () => {
    // Asserting the CONSTANT's contents (stateleg-tools.test.ts) proves the
    // words are written, not that the SDK still ships them. An SDK bump that
    // renames or drops `ServerOptions.instructions` would silently remove the
    // one model-facing statement of the AD-9 envelope with every other test
    // green, so this reads the real `initialize` response.
    const { token } = await seedCredential()
    const res = await post(rpc('initialize', INITIALIZE_PARAMS), {
      authorization: `Bearer ${token}`,
    })
    expect(res.status).toBe(200)
    const body = res.text
    expect(body).toContain('instructions')
    expect(body).toContain('provenance')
    // Pinned to the CONSTANT, not to a hard-coded major: a deliberate wire-
    // contract bump (3.0.0 at story 3.6) must not red-test an unrelated file.
    // What this asserts is that the SDK still puts OUR version on the wire.
    expect(body).toMatch(
      new RegExp(`"version":\\s*"${SERVER_INFO.version.replace(/\./g, '\\.')}"`),
    )
  }, 20_000)

  it('leaks the token in no response body and no log line', async () => {
    const { token } = await seedCredential()
    const ok = await post(rpc('tools/list'), { authorization: `Bearer ${token}` })
    const bad = await post(rpc('tools/list'), { authorization: 'Bearer nope' })
    expect(ok.text).not.toContain(token)
    expect(bad.text).not.toContain('nope')
    expect(logged.join('\n')).not.toContain(token)
  }, 20_000)

  it('refuses a body over the SDK request cap before validating it', async () => {
    const { token } = await seedCredential()
    const res = await post(
      rpc('tools/call', {
        name: 'search_bills',
        arguments: { query: 'x'.repeat(MCP_MAX_REQUEST_BODY_BYTES + 1) },
      }),
      { authorization: `Bearer ${token}` },
    )
    expect(res.status).toBe(413)
  }, 20_000)
})

/**
 * URL-carried credential (claude.ai / Claude Desktop custom connectors send no
 * custom headers). Same credential, same hashed lookup, different place.
 */
describe('a credential carried in the URL', () => {
  async function postTo(
    pathAndQuery: string,
    body: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; text: string; headers: Headers }> {
    const res = await fetch(`${baseUrl}${pathAndQuery}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: MCP_ACCEPT, ...headers },
      body: JSON.stringify(body),
    })
    return { status: res.status, text: await res.text(), headers: res.headers }
  }

  it('rejects /mcp/<key> with 401 and Authorization: Bearer header hint', async () => {
    const { token } = await seedCredential()
    const res = await postTo(`/mcp/${token}`, rpc('initialize', INITIALIZE_PARAMS))
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toContain('Bearer')
    expect(res.headers.get('cache-control')).toContain('no-store')
    const body = JSON.parse(res.text)
    expect(body.error.data.code).toBe('unauthenticated')
    expect(body.error.message).toBe(URL_CREDENTIAL_HINT)
    expect(res.text).not.toContain(token)
    expect(logged.join('\n')).not.toContain(token)
  }, 20_000)

  it('rejects ?key=<token> with 401 and Authorization: Bearer header hint', async () => {
    const { token } = await seedCredential()
    const res = await postTo(`/mcp?key=${encodeURIComponent(token)}`, rpc('tools/list'))
    expect(res.status).toBe(401)
    expect(JSON.parse(res.text).error.message).toBe(URL_CREDENTIAL_HINT)
    expect(res.text).not.toContain(token)
    expect(logged.join('\n')).not.toContain(token)
  }, 20_000)

  it('rejects URL path credentials even when a valid Bearer header is also present', async () => {
    const { token } = await seedCredential()
    const res = await postTo(`/mcp/${token}`, rpc('tools/list'), {
      authorization: `Bearer ${token}`,
    })
    expect(res.status).toBe(401)
    expect(JSON.parse(res.text).error.message).toBe(URL_CREDENTIAL_HINT)
    expect(res.text).not.toContain(token)
  }, 20_000)

  it('rejects unknown, malformed, and revoked URL path tokens uniformly without leaking them', async () => {
    const { token, credentialId } = await seedCredential()
    await db
      .update(mcpCredentials)
      .set({ revokedAt: new Date() })
      .where(eq(mcpCredentials.id, credentialId))
    for (const p of [
      '/mcp/sg_live_0000000000000000000000000000000000000000000',
      '/mcp/not-a-token',
      '/mcp/%E0%A4%A',
      `/mcp/${token}`,
    ]) {
      const res = await postTo(p, rpc('tools/list'))
      expect(res.status).toBe(401)
      expect(JSON.parse(res.text).error.data.code).toBe('unauthenticated')
      expect(JSON.parse(res.text).error.message).toBe(URL_CREDENTIAL_HINT)
      expect(res.text).not.toContain(token)
    }
    expect(logged.join('\n')).not.toContain(token)
  }, 20_000)

  it('404s deeper paths and trailing slash, and 401s GET on a URL key path', async () => {
    const { token } = await seedCredential()
    const deeper = await postTo(`/mcp/${token}/extra`, rpc('tools/list'))
    expect(deeper.status).toBe(404)
    const empty = await postTo('/mcp/', rpc('tools/list'))
    expect(empty.status).toBe(404)
    const get = await fetch(`${baseUrl}/mcp/${token}`)
    expect(get.status).toBe(401)
    expect((await get.json()).error.message).toBe(URL_CREDENTIAL_HINT)
  }, 20_000)

  it('redacts sg_live_, Bearer tokens, ?key=, and /mcp/<segment> from diagnostic strings', () => {
    const sample =
      'POST https://mcp.stategov.io/mcp/sg_live_abc123XYZ999?key=secret99 Authorization: Bearer eyJhbGciOi.payload.sig /mcp/session_opaque_tok_12345'
    const safe = redactSensitiveText(sample)
    expect(safe).not.toContain('abc123XYZ999')
    expect(safe).not.toContain('secret99')
    expect(safe).not.toContain('eyJhbGciOi')
    expect(safe).not.toContain('session_opaque_tok_12345')
    expect(safe).toContain('/mcp/[REDACTED]')
    expect(safe).toContain('key=[REDACTED]')
    expect(safe).toContain('Bearer [REDACTED]')
  })
})

describe('fail closed', () => {
  it('returns 503 service_unavailable when the credential store is unreachable', async () => {
    // Inject a store that cannot answer. Fail CLOSED: never a served request,
    // never a success shape, and no `WWW-Authenticate` (the credential is not
    // the problem, so re-authenticating would be the wrong advice).
    setDbForTesting({
      select: () => {
        throw new Error('connection terminated unexpectedly')
      },
    } as unknown as Parameters<typeof setDbForTesting>[0])

    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: MCP_ACCEPT,
        authorization: 'Bearer sg_live_0000000000000000000000000000000000000000000',
      },
      body: JSON.stringify(rpc('tools/list')),
    })

    expect(res.status).toBe(503)
    expect(res.headers.get('www-authenticate')).toBeNull()
    const parsed = JSON.parse(await res.text())
    expect(parsed.error.data.code).toBe('service_unavailable')
    expect(parsed.result).toBeUndefined()
    // The customer guide tells a client to retry per `retry_after`, so this is
    // the one pre-transport refusal that has to carry one — in the envelope and
    // in the header a generic HTTP client already honours.
    expect(parsed.error.data.retry_after).toBe(MCP_UNAVAILABLE_RETRY_SECONDS)
    expect(res.headers.get('retry-after')).toBe(String(MCP_UNAVAILABLE_RETRY_SECONDS))
  }, 20_000)

  it('refuses to start without DATABASE_URL rather than serve an open endpoint', async () => {
    const env = { ...process.env }
    delete env.DATABASE_URL
    const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url))
    const entrypoint = fileURLToPath(new URL('../stateleg-mcp.ts', import.meta.url))
    const result = await new Promise<{ code: number; stderr: string }>((done) => {
      const child = execFile(
        tsx,
        [entrypoint],
        { env, timeout: 20_000 },
        (err, _stdout, stderr) => {
          done({ code: (err as { code?: number } | null)?.code ?? 0, stderr })
        },
      )
      child.stdin?.end()
    })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('DATABASE_URL is not set')
  }, 30_000)
})

describe('open surfaces stay open', () => {
  it('serves GET /health unauthenticated (the Connect page polls it)', async () => {
    const res = await fetch(`${baseUrl}/health`)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true })
  }, 20_000)

  it('answers CORS preflight unauthenticated and allows the authorization header', async () => {
    const res = await fetch(`${baseUrl}/mcp`, { method: 'OPTIONS' })
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-headers')).toContain('authorization')
  }, 20_000)

  it('still 404s an unknown path and 405s a GET on the MCP path', async () => {
    expect((await fetch(`${baseUrl}/nope`)).status).toBe(404)
    expect((await fetch(`${baseUrl}/mcp`)).status).toBe(405)
    expect((await fetch(`${baseUrl}/.well-known/openai-apps-challenge`)).status).toBe(404)

    const prev = process.env.OPENAI_APPS_CHALLENGE_TOKEN
    process.env.OPENAI_APPS_CHALLENGE_TOKEN = 'openai-verify-token-123'
    try {
      const challenge = await fetch(`${baseUrl}/.well-known/openai-apps-challenge`)
      expect(challenge.status).toBe(200)
      expect(await challenge.text()).toBe('openai-verify-token-123')
    } finally {
      if (prev === undefined) delete process.env.OPENAI_APPS_CHALLENGE_TOKEN
      else process.env.OPENAI_APPS_CHALLENGE_TOKEN = prev
    }
  }, 20_000)
})

/**
 * The tier gate (story 1.5) over the REAL pipeline: a seeded credential, a real
 * socket, and the tier resolved server-side from `mcp_subscriptions` — never
 * from anything the caller sent. A function-level test cannot prove that link.
 */
describe('tier gate over the real endpoint', () => {
  // HERMETIC BY CONSTRUCTION: every substrate base — platform AND media — is
  // pointed at a dead port, so no test in this block can reach a real service
  // even if a tool is allowed through. An ALLOWED call therefore fails at the
  // substrate, and that failure surface is the POSITIVE proof the gate opened:
  // only a tool that actually ran can produce it.
  const originalApiBase = process.env.STATELEG_API_BASE
  const originalMediaBase = process.env.STATELEG_MEDIA_API_BASE
  beforeAll(() => {
    process.env.STATELEG_API_BASE = 'http://127.0.0.1:1'
    process.env.STATELEG_MEDIA_API_BASE = 'http://127.0.0.1:1'
  })
  afterAll(() => {
    if (originalApiBase === undefined) delete process.env.STATELEG_API_BASE
    else process.env.STATELEG_API_BASE = originalApiBase
    if (originalMediaBase === undefined) delete process.env.STATELEG_MEDIA_API_BASE
    else process.env.STATELEG_MEDIA_API_BASE = originalMediaBase
  })

  /**
   * Pull the JSON-RPC payload out of the streamable-HTTP SSE frame.
   *
   * Throws with the RAW body when there is no frame. A regression that turns
   * these into a 401/503/500 answers JSON, not SSE, and a bare `line!.slice()`
   * would bury the real status under `Cannot read properties of undefined` —
   * the most expensive kind of red to diagnose.
   */
  function frame(text: string): any {
    const line = text.split('\n').find((l) => l.startsWith('data:'))
    if (!line) throw new Error(`no SSE data frame in response body: ${text}`)
    return JSON.parse(line.slice('data:'.length))
  }

  function toolResult(text: string): { isError?: boolean; body: any } {
    const result = frame(text).result
    if (!result?.content?.[0]?.text) {
      throw new Error(`no tool-result content in frame: ${JSON.stringify(frame(text))}`)
    }
    return { isError: result.isError, body: JSON.parse(result.content[0].text) }
  }

  async function call(token: string, name: string, args: Record<string, unknown> = {}) {
    return post(rpc('tools/call', { name, arguments: args }), {
      authorization: `Bearer ${token}`,
    })
  }

  it.each([
    ['list_upcoming_hearings', 'calendars'],
    ['get_anomalies', 'changes'],
  ])(
    'refuses a free credential on %s and records exactly one usage row',
    async (tool, scope) => {
      const { token, credentialId } = await seedCredential({ tier: 'free' })
      const res = await call(token, tool)

      // Transport-level 200; the refusal rides in the tool result, which is
      // where an MCP client reads it.
      expect(res.status).toBe(200)
      const { isError, body } = toolResult(res.text)
      expect(isError).toBe(true)
      expect(body).toEqual({
        error: { code: 'scope_not_in_tier', message: expect.any(String), scope },
      })
      // A refusal returns no data, so it carries no citations either — the AD-9
      // envelope describes what came back, and nothing did.
      expect(body).not.toHaveProperty('provenance')
      expect(body).not.toHaveProperty('result')

      const rows = await db
        .select()
        .from(mcpUsage)
        .where(eq(mcpUsage.credentialId, credentialId))
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        tool,
        scope,
        outcome: 'rejected',
        errorCode: 'scope_not_in_tier',
      })
    },
    20_000,
  )

  /**
   * The surface only a tool that ACTUALLY RAN can produce: the per-tool catch
   * in `registerStatelegTools` wraps the substrate failure as
   * `Tool "<name>" failed: …`. A gated call never gets there — it returns the
   * `scope_not_in_tier` envelope — so this is a positive proof the gate opened,
   * not the absence of a string.
   */
  function ranAndFailedAtSubstrate(text: string, tool: string): void {
    const result = frame(text).result
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain(`Tool "${tool}" failed:`)
    expect(result.content[0].text).not.toContain('scope_not_in_tier')
  }

  it('allows a free credential on its own scopes and meters the settled call', async () => {
    const { token, credentialId } = await seedCredential({ tier: 'free' })
    const res = await call(token, 'get_bill', { bill_id: 'b1' })

    expect(res.status).toBe(200)
    ranAndFailedAtSubstrate(res.text, 'get_bill')
    // The gate opened, so the SETTLED outcome is what gets metered (story 2.3),
    // not a tier rejection. The substrate is dead here, so the tool threw and
    // the row is `service_unavailable` — one row either way, never zero and
    // never two.
    const rows = await db
      .select()
      .from(mcpUsage)
      .where(eq(mcpUsage.credentialId, credentialId))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      tool: 'get_bill',
      scope: 'commodity',
      outcome: 'rejected',
      errorCode: 'service_unavailable',
    })
  }, 20_000)

  it('lets a builder credential reach a paid scope', async () => {
    const { token, credentialId } = await seedCredential({ tier: 'builder' })
    const res = await call(token, 'list_upcoming_hearings')

    expect(res.status).toBe(200)
    ranAndFailedAtSubstrate(res.text, 'list_upcoming_hearings')
    const rows = await db
      .select()
      .from(mcpUsage)
      .where(eq(mcpUsage.credentialId, credentialId))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      tool: 'list_upcoming_hearings',
      scope: 'calendars',
      outcome: 'rejected',
      errorCode: 'service_unavailable',
    })
  }, 20_000)

  // Fail closed: a subscription row carrying a tier nobody recognizes must lock
  // its holder out, not fall back to the free catalog.
  it('refuses even a free-tier scope when the tier is unrecognized', async () => {
    const { token } = await seedCredentialWithUnrecognizedTier('enterprise')
    const res = await call(token, 'get_bill', { bill_id: 'b1' })
    const { isError, body } = toolResult(res.text)
    expect(isError).toBe(true)
    expect(body.error.code).toBe('scope_not_in_tier')
    expect(body.error.scope).toBe('commodity')
  }, 20_000)

  // …but a locked-out PAYING customer must not look like a plan boundary to the
  // only people who can fix it. The client sees the same refusal either way;
  // the operator gets a warning naming the credential and the bad value.
  it('warns an operator when the subscription tier is unrecognized', async () => {
    const { token, credentialId } = await seedCredentialWithUnrecognizedTier('enterprsie')
    await call(token, 'get_bill', { bill_id: 'b1' })

    const line = warned.find((l) => /unrecognized subscription tier/i.test(l))
    expect(line).toBeDefined()
    expect(line).toContain('enterprsie')
    expect(line).toContain(credentialId)
    // Credential id (a non-secret uuid) only — never the token.
    expect(warned.join('\n')).not.toContain(token)
  }, 20_000)

  // …and warns ONCE. The warning fires on every authenticated POST, including
  // `initialize`/`tools/list` which gate nothing, and story 1.6's rate limiter
  // does not exist yet — undamped, one misconfigured credential polled by an
  // MCP client buries the `[mcp-auth]` lines an operator actually needs.
  it('warns once per credential, not once per request', async () => {
    const { token } = await seedCredentialWithUnrecognizedTier('enterprsie')
    for (let i = 0; i < 5; i += 1) await call(token, 'get_bill', { bill_id: 'b1' })
    await post(rpc('tools/list'), { authorization: `Bearer ${token}` })

    expect(warned.filter((l) => /unrecognized subscription tier/i.test(l))).toHaveLength(1)
  }, 20_000)

  /**
   * Per-request isolation, on ONE live server: the handler builds a fresh
   * McpServer + context per POST, and nothing else asserts that. A regression
   * that hoisted `buildServer` or the ctx to module scope would leave the tests
   * above green — each seeds its own credential, and most expect a rejection
   * anyway, so the first tier to run would simply win. Two tiers back to back
   * on the same socket is what closes it.
   */
  it('resolves the tier per request, so one caller cannot inherit another’s', async () => {
    const builder = await seedCredential({ tier: 'builder' })
    const free = await seedCredential({ tier: 'free' })

    // Builder first: if the tier were cached process-wide, free would inherit it.
    ranAndFailedAtSubstrate(
      (await call(builder.token, 'list_upcoming_hearings')).text,
      'list_upcoming_hearings',
    )
    expect(toolResult((await call(free.token, 'list_upcoming_hearings')).text).body.error.code)
      .toBe('scope_not_in_tier')

    // …and back, so a stale FREE context cannot lock the paying caller out either.
    ranAndFailedAtSubstrate(
      (await call(builder.token, 'list_upcoming_hearings')).text,
      'list_upcoming_hearings',
    )

    // One row per call (three calls, three rows), and the only SCOPE rejection
    // among them belongs to the free credential — the builder's two rows are
    // settled-path rows from the dead substrate.
    const rows = await db.select().from(mcpUsage)
    expect(rows).toHaveLength(3)
    const gated = rows.filter((r) => r.errorCode === 'scope_not_in_tier')
    expect(gated).toHaveLength(1)
    expect(gated[0].credentialId).toBe(free.credentialId)
    expect(
      rows.filter((r) => r.credentialId === builder.credentialId).map((r) => r.errorCode),
    ).toEqual(['service_unavailable', 'service_unavailable'])
  }, 30_000)

  it('does NOT warn on a legitimate free-tier refusal', async () => {
    const { token } = await seedCredential({ tier: 'free' })
    const res = await call(token, 'get_anomalies')
    expect(toolResult(res.text).body.error.code).toBe('scope_not_in_tier')
    expect(warned.filter((l) => /unrecognized subscription tier/i.test(l))).toEqual([])
  }, 20_000)

  // Every credential still sees the full catalog (no tools/list filtering), so
  // an out-of-tier call answers `scope_not_in_tier` rather than "unknown tool".
  it('still lists all tools to a free credential', async () => {
    const { token } = await seedCredential({ tier: 'free' })
    const res = await post(rpc('tools/list'), { authorization: `Bearer ${token}` })
    const listed = frame(res.text).result.tools.map((t: { name: string }) => t.name)
    expect(listed).toContain('get_anomalies')
    expect(listed).toContain('list_upcoming_hearings')
  }, 20_000)
})

/**
 * The rate limiter (story 1.6) over the REAL pipeline. Same hermetic posture as
 * the tier block: every substrate base points at a dead port, so an ADMITTED
 * call proves itself by failing at the substrate — the one surface only a tool
 * that actually ran can produce.
 */
describe('rate limiting over the real endpoint', () => {
  const originalApiBase = process.env.STATELEG_API_BASE
  const originalMediaBase = process.env.STATELEG_MEDIA_API_BASE
  beforeAll(() => {
    process.env.STATELEG_API_BASE = 'http://127.0.0.1:1'
    process.env.STATELEG_MEDIA_API_BASE = 'http://127.0.0.1:1'
  })
  afterAll(() => {
    if (originalApiBase === undefined) delete process.env.STATELEG_API_BASE
    else process.env.STATELEG_API_BASE = originalApiBase
    if (originalMediaBase === undefined) delete process.env.STATELEG_MEDIA_API_BASE
    else process.env.STATELEG_MEDIA_API_BASE = originalMediaBase
  })

  // A tiny cap so a test can reach it in a couple of calls instead of 250.
  beforeEach(() => {
    process.env.MCP_FREE_DAILY_CALL_CAP = '2'
    resetCapWarningsForTesting()
  })
  afterEach(() => {
    delete process.env.MCP_FREE_DAILY_CALL_CAP
  })

  function frame(text: string): any {
    const line = text.split('\n').find((l) => l.startsWith('data:'))
    if (!line) throw new Error(`no SSE data frame in response body: ${text}`)
    return JSON.parse(line.slice('data:'.length))
  }

  function toolResult(text: string): { isError?: boolean; body: any } {
    const result = frame(text).result
    if (!result?.content?.[0]?.text) {
      throw new Error(`no tool-result content in frame: ${JSON.stringify(frame(text))}`)
    }
    return { isError: result.isError, body: JSON.parse(result.content[0].text) }
  }

  async function call(token: string, name: string, args: Record<string, unknown> = {}) {
    return post(rpc('tools/call', { name, arguments: args }), {
      authorization: `Bearer ${token}`,
    })
  }

  /** SUM across windows, not today's row: the credential is seeded fresh per
   *  case, so every row belongs to this test — and a run that straddles UTC
   *  midnight splits its calls across two rows, which a single-day read would
   *  under-count (and an unfiltered `.at(0)` would read arbitrarily). */
  async function windowCount(credentialId: string): Promise<number> {
    const rows = await db
      .select({ callCount: mcpRateWindows.callCount })
      .from(mcpRateWindows)
      .where(eq(mcpRateWindows.credentialId, credentialId))
    return rows.reduce((total, row) => total + row.callCount, 0)
  }

  /** Rejection metering is fire-and-forget (it must never delay or change the
   *  decision), so the row lands just after the response the test awaited.
   *  Polls until `atLeast` rows exist rather than sleeping a guessed interval:
   *  a fixed sleep is a coin flip under the parallel load this suite runs in. */
  async function usageRows(credentialId: string, atLeast = 1): Promise<Array<any>> {
    return await vi.waitFor(
      async () => {
        const rows = await db
          .select()
          .from(mcpUsage)
          .where(eq(mcpUsage.credentialId, credentialId))
        if (rows.length < atLeast) {
          throw new Error(`want ${atLeast} usage rows, have ${rows.length}`)
        }
        return rows
      },
      { timeout: 5_000, interval: 25 },
    )
  }

  /** "Exactly once" cannot be read off the poll that first sees the expected
   *  count — a double-write would land just after it and still pass. Wait for
   *  the count, let the sink settle, then read again, so a surplus row shows up
   *  as a failure instead of hiding behind the read that raced it. */
  async function settledUsageRows(
    credentialId: string,
    expected: number,
  ): Promise<Array<any>> {
    await usageRows(credentialId, expected)
    await new Promise((resolve) => setTimeout(resolve, 250))
    return await db.select().from(mcpUsage).where(eq(mcpUsage.credentialId, credentialId))
  }

  it('refuses a free credential past its cap with an actionable envelope', async () => {
    const { token, credentialId } = await seedCredential({ tier: 'free' })
    // Two admitted calls (they fail at the dead substrate, which still counts).
    await call(token, 'get_bill', { bill_id: 'b1' })
    await call(token, 'get_bill', { bill_id: 'b2' })

    const res = await call(token, 'get_bill', { bill_id: 'b3' })
    expect(res.status).toBe(200)
    const { isError, body } = toolResult(res.text)
    expect(isError).toBe(true)
    expect(body.error.code).toBe('rate_limited')
    expect(body.error.scope).toBe('commodity')
    expect(body.error.retry_after).toBeGreaterThan(0)
    // Names the cap and the UTC reset instant so an agent backs off to a real
    // moment instead of retrying blindly.
    expect(body.error.message).toContain('2')
    expect(body.error.message).toMatch(/Resets \d{4}-\d{2}-\d{2}T00:00:00\.000Z \(UTC\)/)
    // Never partial data, never a success shape with fields missing — and no
    // `provenance` key, because a refusal returns nothing to cite.
    expect(Object.keys(body)).toEqual(['error'])
    expect(res.text).not.toContain('Tool "get_bill" failed')

    // Exactly one row per call: the two admitted calls metered their settled
    // outcome (dead substrate → `service_unavailable`), the refused one metered
    // its refusal, and the refusal did not consume quota.
    const rows = await settledUsageRows(credentialId, 3)
    expect(rows).toHaveLength(3)
    const rateLimited = rows.filter((r) => r.errorCode === 'rate_limited')
    expect(rateLimited).toHaveLength(1)
    expect(rateLimited[0]).toMatchObject({
      tool: 'get_bill',
      scope: 'commodity',
      outcome: 'rejected',
      errorCode: 'rate_limited',
    })
    expect(await windowCount(credentialId)).toBe(2)
  }, 30_000)

  /**
   * NO REFUND (AD-14). The substrate is dead, so this admitted call throws
   * after admission — and the window must still show it. A refund path would
   * let a caller mine failures for free quota.
   */
  it('keeps an admitted call counted even when it fails at the substrate', async () => {
    const { token, credentialId } = await seedCredential({ tier: 'free' })
    const res = await call(token, 'get_bill', { bill_id: 'b1' })
    expect(frame(res.text).result.content[0].text).toContain('Tool "get_bill" failed:')
    expect(await windowCount(credentialId)).toBe(1)
  }, 20_000)

  // The limiter sits AFTER the scope gate, so probing a scope you do not own
  // cannot burn your own quota — and cannot be used to discover the cap.
  it('never consults the limiter for an out-of-tier tool', async () => {
    const { token, credentialId } = await seedCredential({ tier: 'free' })
    const res = await call(token, 'list_upcoming_hearings')
    expect(toolResult(res.text).body.error.code).toBe('scope_not_in_tier')
    expect(await windowCount(credentialId)).toBe(0)
  }, 20_000)

  it('meters a builder credential without ever refusing it', async () => {
    const { token, credentialId } = await seedCredential({ tier: 'builder' })
    for (let i = 0; i < 4; i += 1) await call(token, 'list_upcoming_hearings')
    expect(await windowCount(credentialId)).toBe(4)
    // One usage row per call and no rate-limit rejection among them: the window
    // counts an uncapped tier, the usage table records what each call did.
    const rows = await db
      .select()
      .from(mcpUsage)
      .where(eq(mcpUsage.credentialId, credentialId))
    expect(rows).toHaveLength(4)
    expect(rows.every((r) => r.errorCode === 'service_unavailable')).toBe(true)
  }, 30_000)
})

/**
 * Link 6 of AD-8 (the last link) over the real endpoint: exactly one
 * `mcp_usage` row per authenticated tool call, whatever the call did.
 *
 * The other blocks in this file point the substrate at a dead port, which can
 * only ever prove the THROWN half. This one stands up a stub substrate so a
 * tool genuinely succeeds — the `outcome='ok'` row has no other way to be
 * produced end to end.
 */
describe('per-call metering over the real endpoint (AD-8 link 6)', () => {
  let substrate: Server
  let substrateBase: string
  const originalApiBase = process.env.STATELEG_API_BASE
  const originalMediaBase = process.env.STATELEG_MEDIA_API_BASE
  const DEAD_BASE = 'http://127.0.0.1:1'

  // Every path the stub was asked for. Answering 200 to ANY url would let a
  // wrong-endpoint regression still produce an `ok` row, so the success test
  // asserts the tool actually asked the substrate for the bill it was given.
  const substrateHits: Array<string> = []

  beforeAll(async () => {
    substrate = createServer((req, res) => {
      substrateHits.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ bill_id: 'HB1001', bill_number: 'HB1001', actions: [] }))
    })
    await new Promise<void>((resolve) => substrate.listen(0, '127.0.0.1', resolve))
    const address = substrate.address()
    if (!address || typeof address === 'string') throw new Error('no substrate port')
    substrateBase = `http://127.0.0.1:${address.port}`
    process.env.STATELEG_MEDIA_API_BASE = DEAD_BASE
  })

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      substrate.close((err) => (err ? reject(err) : resolve())),
    )
    if (originalApiBase === undefined) delete process.env.STATELEG_API_BASE
    else process.env.STATELEG_API_BASE = originalApiBase
    if (originalMediaBase === undefined) delete process.env.STATELEG_MEDIA_API_BASE
    else process.env.STATELEG_MEDIA_API_BASE = originalMediaBase
  })

  // Live by default; the throw case points at the dead port for itself. The
  // base is re-read on every substrate call, so this is per-test state.
  beforeEach(() => {
    process.env.STATELEG_API_BASE = substrateBase
  })

  function frame(text: string): any {
    const line = text.split('\n').find((l) => l.startsWith('data:'))
    if (!line) throw new Error(`no SSE data frame in response body: ${text}`)
    return JSON.parse(line.slice('data:'.length))
  }

  async function call(token: string, name: string, args: Record<string, unknown> = {}) {
    return post(rpc('tools/call', { name, arguments: args }), {
      authorization: `Bearer ${token}`,
    })
  }

  /** The settled-path write is awaited by the tools layer, so it has landed by
   *  the time the response has. The rate-limit rejection is deliberately
   *  fire-and-forget from the handler, though, so this waits before reading.
   *  It CANNOT prove "exactly once" against a write that lands later still —
   *  that invariant is structural (the three terminal paths return early past
   *  one another), and this only checks the count at a moment after settle. */
  async function settledRows(credentialId: string): Promise<Array<any>> {
    await new Promise((resolve) => setTimeout(resolve, 250))
    return await db.select().from(mcpUsage).where(eq(mcpUsage.credentialId, credentialId))
  }

  it('writes exactly one ok row for a call that succeeds', async () => {
    const { token, credentialId, subscriptionId } = await seedCredential({ tier: 'builder' })
    substrateHits.length = 0
    const res = await call(token, 'get_bill', { bill_id: 'HB1001' })

    expect(res.status).toBe(200)
    const result = frame(res.text).result
    expect(result.isError).toBeFalsy()
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      // The AD-9 envelope: the tool's data under `result`, its citations beside it.
      result: { bill_id: 'HB1001' },
      provenance: [{ source_id: 'HB1001', source_type: 'bill' }],
    })
    // A real substrate read happened, for the bill that was asked for — not a
    // stub answering 200 to whatever url the client happened to build.
    expect(substrateHits.some((u) => u.includes('HB1001'))).toBe(true)

    const rows = await settledRows(credentialId)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      credentialId,
      subscriptionId,
      tool: 'get_bill',
      scope: 'commodity',
      outcome: 'ok',
      errorCode: null,
    })
    expect(rows[0].createdAt).toBeInstanceOf(Date)
  }, 20_000)

  it('writes exactly one service_unavailable row when the tool throws, response unchanged', async () => {
    process.env.STATELEG_API_BASE = DEAD_BASE
    const { token, credentialId } = await seedCredential({ tier: 'builder' })
    const res = await call(token, 'get_bill', { bill_id: 'HB1001' })

    // The caller-facing failure text is deliberately untouched by metering.
    const result = frame(res.text).result
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('Tool "get_bill" failed:')

    const rows = await settledRows(credentialId)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      tool: 'get_bill',
      scope: 'commodity',
      outcome: 'rejected',
      errorCode: 'service_unavailable',
    })
  }, 20_000)

  // The three terminal paths are mutually exclusive: a scope rejection never
  // runs the tool, so it can never also produce a settled-path row.
  it('writes exactly one scope_not_in_tier row and never runs the tool', async () => {
    const { token, credentialId } = await seedCredential({ tier: 'free' })
    const res = await call(token, 'list_upcoming_hearings')

    expect(JSON.parse(frame(res.text).result.content[0].text).error.code).toBe(
      'scope_not_in_tier',
    )
    const rows = await settledRows(credentialId)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ outcome: 'rejected', errorCode: 'scope_not_in_tier' })
  }, 20_000)

  it('writes exactly one rate_limited row and no settled-path row for the refused call', async () => {
    process.env.MCP_FREE_DAILY_CALL_CAP = '1'
    resetCapWarningsForTesting()
    try {
      const { token, credentialId } = await seedCredential({ tier: 'free' })
      await call(token, 'get_bill', { bill_id: 'HB1001' })
      await call(token, 'get_bill', { bill_id: 'HB1002' })

      const rows = await settledRows(credentialId)
      // One admitted call (metered `ok`) + one refusal (metered `rate_limited`).
      expect(rows).toHaveLength(2)
      expect(rows.filter((r) => r.outcome === 'ok')).toHaveLength(1)
      expect(rows.filter((r) => r.errorCode === 'rate_limited')).toHaveLength(1)
    } finally {
      delete process.env.MCP_FREE_DAILY_CALL_CAP
      // The damper is process-wide: leaving it primed would silence the cap
      // warning for whatever test runs next, the same leakage the tier and
      // origin dampers are reset for.
      resetCapWarningsForTesting()
    }
  }, 30_000)

  // Metering is best-effort and must never change an outcome: a sink that
  // cannot write costs a log line, not the answer the caller already earned.
  it('returns the tool result unchanged when the usage sink fails', async () => {
    const { token, credentialId } = await seedCredential({ tier: 'builder' })
    const real = db.insert.bind(db)
    const spy = vi
      .spyOn(db, 'insert')
      .mockImplementation((table: any) =>
        table === mcpUsage
          ? (() => {
              throw new Error('connection terminated unexpectedly')
            })()
          : real(table),
      )
    try {
      const res = await call(token, 'get_bill', { bill_id: 'HB1001' })
      const result = frame(res.text).result
      expect(result.isError).toBeFalsy()
      expect(JSON.parse(result.content[0].text)).toMatchObject({ result: { bill_id: 'HB1001' } })
      expect(logged.join('\n')).toContain('usage insert failed')
    } finally {
      spy.mockRestore()
    }
    expect(await settledRows(credentialId)).toHaveLength(0)
  }, 20_000)
})

/**
 * The firm change feed over the real endpoint. A fake substrate records every
 * request, so the test can prove WHICH firm the MCP asked about: the one the
 * credential's subscription links to, whatever the client put in the call.
 */
describe('get_recent_changes reads only the credential\'s firm', () => {
  const FEED_TOKEN = 'feed-token-for-tests'
  let substrate: Server
  let seen: Array<{ url: string; token: string | undefined }> = []
  let reply: unknown = null
  const saved = {
    api: process.env.STATELEG_API_BASE,
    media: process.env.STATELEG_MEDIA_API_BASE,
    feed: process.env.STATELEG_FEED_TOKEN,
  }

  beforeAll(async () => {
    substrate = createServer((req, res) => {
      const token = req.headers['x-stateleg-feed-token']
      seen.push({ url: req.url ?? '', token: Array.isArray(token) ? token[0] : token })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(typeof reply === 'function' ? reply(req.url ?? '') : reply))
    })
    await new Promise<void>((resolve) => substrate.listen(0, '127.0.0.1', resolve))
    const address = substrate.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    process.env.STATELEG_API_BASE = `http://127.0.0.1:${address.port}`
    process.env.STATELEG_MEDIA_API_BASE = 'http://127.0.0.1:1'
    process.env.STATELEG_FEED_TOKEN = FEED_TOKEN
  })
  afterAll(async () => {
    await new Promise<void>((resolve) => substrate.close(() => resolve()))
    for (const [key, value] of [
      ['STATELEG_API_BASE', saved.api],
      ['STATELEG_MEDIA_API_BASE', saved.media],
      ['STATELEG_FEED_TOKEN', saved.feed],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  beforeEach(() => {
    seen = []
  })

  function result(text: string): any {
    const line = text.split('\n').find((l) => l.startsWith('data:'))
    if (!line) throw new Error(`no SSE data frame in response body: ${text}`)
    return JSON.parse(JSON.parse(line.slice('data:'.length)).result.content[0].text)
  }

  it('asks the substrate for the linked firm only, and names only its own lists', async () => {
    const firmA = randomUUID()
    const firmB = randomUUID()
    await db.insert(tenants).values([
      { id: firmA, clerkOrgId: `org_a_${firmA}`, slug: `a-${firmA}`, name: 'Firm A' },
      { id: firmB, clerkOrgId: `org_b_${firmB}`, slug: `b-${firmB}`, name: 'Firm B' },
    ])
    const listA = randomUUID()
    const listB = randomUUID()
    await db.insert(watchlists).values([
      { id: listA, tenantId: firmA, name: 'Firm A list' },
      { id: listB, tenantId: firmB, name: 'Firm B list' },
    ])
    const { token } = await seedCredential({ tenantId: firmA })
    const event = (id: string, watchlist: string) => ({
      id,
      seq: 1,
      event_type: 'topic_match',
      bill: null,
      committee: null,
      watchlist_id: watchlist,
      payload: {},
      created_at: '2026-10-20T12:00:00Z',
      source_links: { arkleg_bill_url: null, document_url: null, platform_bill_api: null },
    })
    reply = {
      watching: { bills: 1, committees: 0, topics: 1, hearings: 0, total: 2 },
      // A list id from another firm must not resolve to that firm's name.
      events: [event(randomUUID(), listA), event(randomUUID(), listB)],
      next_cursor: null,
      has_more: false,
    }

    const res = await post(
      rpc('tools/call', {
        name: 'get_recent_changes',
        arguments: { tenant_key: firmB, firmKey: firmB },
      }),
      { authorization: `Bearer ${token}`, 'x-stateleg-me-token': 'someone-else' },
    )
    const body = result(res.text)
    expect(seen).toHaveLength(1)
    expect(seen[0].url.startsWith(`/api/tenants/${firmA}/changes`)).toBe(true)
    expect(seen[0].token).toBe(FEED_TOKEN)
    const out = body.result
    expect(out.connected).toBe(true)
    expect(out.events.map((e: { watch_list: string | null }) => e.watch_list)).toEqual([
      'Firm A list',
      null,
    ])
    expect(res.text).not.toContain(FEED_TOKEN)
  }, 20_000)

  // Production runs in `entitlements` mode, where the principal comes from the
  // entitlements service and list names come from the substrate. The
  // hand-issued Lobby Arkansas key answers there with its firm (tenant) link and
  // no Clerk org or member. That must keep exactly the firm feed and list names
  // it reads today, and ask the substrate about its own firm only.
  it('keeps the firm reads of a hand-issued firm key served by the entitlements service', async () => {
    const firmA = randomUUID()
    const firmB = randomUUID()
    const listA = randomUUID()
    const listB = randomUUID()
    const principal = {
      credentialId: randomUUID(),
      subscriptionId: randomUUID(),
      tokenPrefix: 'sg_live_lobbya',
      tier: 'builder',
      tenantId: firmA,
      clerkOrgId: null,
      clerkUserId: null,
      clerkInstance: null,
    }
    const calls: Array<string> = []
    const service = createServer((req, res) => {
      calls.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url === '/v1/mcp/authenticate') res.end(JSON.stringify({ ok: true, principal }))
      else if (req.url === '/v1/mcp/consume') res.end(JSON.stringify({ allowed: true }))
      else res.end('{}')
    })
    await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve))
    const address = service.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    const savedEnv = {
      MCP_ENTITLEMENTS_MODE: process.env.MCP_ENTITLEMENTS_MODE,
      ENTITLEMENTS_API_URL: process.env.ENTITLEMENTS_API_URL,
      ENTITLEMENTS_SERVICE_TOKEN: process.env.ENTITLEMENTS_SERVICE_TOKEN,
    }
    process.env.MCP_ENTITLEMENTS_MODE = 'entitlements'
    process.env.ENTITLEMENTS_API_URL = `http://127.0.0.1:${address.port}`
    process.env.ENTITLEMENTS_SERVICE_TOKEN = 'service-token-for-tests'
    const event = (watchlist: string) => ({
      id: randomUUID(),
      seq: 1,
      event_type: 'topic_match',
      bill: null,
      committee: null,
      watchlist_id: watchlist,
      payload: {},
      created_at: '2026-10-20T12:00:00Z',
      source_links: { arkleg_bill_url: null, document_url: null, platform_bill_api: null },
    })
    reply = (url: string) =>
      url.startsWith('/api/follows/labels')
        ? { labels: { [listA]: 'Firm A list' } }
        : {
            watching: { bills: 0, committees: 0, topics: 1, hearings: 0, total: 1 },
            // A list id from another firm must not resolve to that firm's name.
            events: [event(listA), event(listB)],
            next_cursor: null,
            has_more: false,
          }
    try {
      const res = await post(
        rpc('tools/call', {
          name: 'get_recent_changes',
          arguments: { tenant_key: firmB, firmKey: firmB },
        }),
        { authorization: 'Bearer sg_live_lobbyarkansasstandin' },
      )
      const out = result(res.text).result
      expect(calls).toContain('/v1/mcp/authenticate')
      expect(seen.map((s) => s.url.split('?')[0])).toEqual([
        `/api/tenants/${firmA}/changes`,
        '/api/follows/labels',
      ])
      expect(new URL(seen[1].url, 'http://x').searchParams.get('tenant')).toBe(firmA)
      expect(seen.every((s) => !s.url.includes(firmB))).toBe(true)
      expect(out.connected).toBe(true)
      expect(out.events.map((e: { watch_list: string | null }) => e.watch_list)).toEqual([
        'Firm A list',
        null,
      ])
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await new Promise<void>((resolve) => service.close(() => resolve()))
    }
  }, 20_000)

  it('never reads a firm feed for a credential with no firm link', async () => {
    const { token } = await seedCredential()
    const res = await post(
      rpc('tools/call', { name: 'get_recent_changes', arguments: {} }),
      { authorization: `Bearer ${token}` },
    )
    const body = result(res.text)
    const out = body.result
    expect(seen).toHaveLength(0)
    expect(out.connected).toBe(false)
    expect(out.detail).toMatch(/not linked to a firm/i)
  }, 20_000)
})
