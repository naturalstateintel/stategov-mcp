import { createServer } from 'node:http'
import { connect } from 'node:net'
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearDbForTesting, setDbForTesting } from '../../server/db/client.js'
import { eq } from 'drizzle-orm'

import { mcpCredentials, mcpRateWindows, mcpSubscriptions, mcpUsage, tenants } from '../../server/db/schema.js'
import { createTestDb } from '../../server/db/test-db.js'
import { issueCredential } from '../../server/mcp-commerce/credentials.js'
import { resetOrgAiPolicyWarningsForTesting } from '../../server/org-ai-policy.js'
import {
  REFUSAL_DRAIN_MAX_BYTES,
  REFUSAL_DRAIN_TIMEOUT_MS,
  createStatelegMcpHandler,
  orgAiPolicyKeyFor,
  resetOriginWarningsForTesting,
  resetTierWarningsForTesting,
} from '../stateleg-mcp-handler'

import type { IncomingMessage, Server } from 'node:http'
import type { McpPrincipal } from '../../server/mcp-commerce/authenticate.js'
import type { TestDb } from '../../server/db/test-db.js'

/**
 * SG-59 / HECVAT AIGN-02 over the real handler and a real socket.
 *
 * Two fakes stand in for the services the MCP asks: the entitlements service
 * (who the caller is) and platform-api (the org's AI connector switch, and the
 * substrate a tool would read). Every request either fake sees is recorded, so
 * a test can prove a refused call reached no tool: no substrate read and no
 * rate-limit consume.
 */

const POLICY_TOKEN = 'p'.repeat(40)
const ORG_ID = 'org_policyTestFirm000000'
const MCP_ACCEPT = 'application/json, text/event-stream'

type PolicyAnswer = { status: number; body: unknown } | 'hang' | 'garbage'

let mcp: Server
let service: Server
let platform: Server
let mcpUrl: string
let serviceUrl: string
let platformUrl: string
let db: TestDb

let principal: McpPrincipal
let serviceCalls: Array<string> = []
let reports: Record<string, any>[] = []
let platformCalls: Array<{ path: string; token: string | undefined }> = []
let platformHeaders: IncomingMessage['headers'][] = []
let policy: Record<string, PolicyAnswer> = {}
/** Extra top-level fields on the fake service's authenticate answer. */
let authExtra: Record<string, unknown> = {}
const saved = { ...process.env }

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return `http://127.0.0.1:${address.port}`
}

function drain(req: IncomingMessage): Promise<void> {
  return new Promise((resolve) => {
    req.on('data', () => undefined)
    req.on('end', () => resolve())
  })
}

const POLICY_PREFIX = '/api/service/org-ai-policy/'

beforeAll(async () => {
  mcp = createServer(createStatelegMcpHandler({ path: '/mcp', port: 0 }))
  service = createServer((req, res) => {
    void (async () => {
      if (req.url === '/v1/mcp/feedback' || req.url === '/v1/mcp/usage') {
        let body = ''
        for await (const chunk of req) body += chunk
        reports.push(JSON.parse(body))
      } else await drain(req)
      serviceCalls.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url === '/v1/mcp/authenticate') res.end(JSON.stringify({ ok: true, principal, ...authExtra }))
      else if (req.url === '/v1/mcp/consume') res.end(JSON.stringify({ allowed: true }))
      else if (req.url === '/v1/mcp/feedback') res.end(JSON.stringify({ recorded: true }))
      else res.end('{}')
    })()
  })
  platform = createServer((req, res) => {
    const path = req.url ?? ''
    platformHeaders.push(req.headers)
    const token = req.headers['x-stategov-service-token']
    platformCalls.push({ path, token: Array.isArray(token) ? token[0] : token })
    if (path.startsWith(POLICY_PREFIX)) {
      const key = decodeURIComponent(path.slice(POLICY_PREFIX.length))
      const answer = policy[key] ?? { status: 200, body: { tenant_key: key, ai_connectors_enabled: true, ai_summaries_enabled: true } }
      if (answer === 'hang') return // never answers: the MCP's own 2s timeout decides
      if (answer === 'garbage') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{not json')
        return
      }
      res.writeHead(answer.status, { 'content-type': 'application/json', 'cache-control': 'private, no-store' })
      res.end(JSON.stringify(answer.body))
      return
    }
    if (path.startsWith('/api/bills/HB9876')) {
      res.writeHead(503).end()
      return
    }
    // Any substrate read a tool makes.
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(path === '/api/service/follows'
      ? { owner: principal.clerkUserId, groups: [] }
      : { bills: [], total: 0 }))
  })
  mcpUrl = await listen(mcp)
  serviceUrl = await listen(service)
  platformUrl = await listen(platform)
})

afterAll(async () => {
  platform.closeAllConnections()
  for (const server of [mcp, service, platform]) {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

beforeEach(async () => {
  db = await createTestDb()
  setDbForTesting(db)
  serviceCalls = []
  reports = []
  platformCalls = []
  platformHeaders = []
  policy = {}
  authExtra = {}
  principal = {
    credentialId: randomUUID(),
    subscriptionId: randomUUID(),
    tokenPrefix: 'sg_live_orgkey',
    tier: 'builder',
    tenantId: null,
    clerkOrgId: ORG_ID,
    clerkUserId: 'user_policyTester00000000',
    clerkInstance: 'example-app.clerk.example',
  }
  resetTierWarningsForTesting()
  resetOriginWarningsForTesting()
  resetOrgAiPolicyWarningsForTesting()
  for (const channel of ['error', 'warn', 'log', 'info'] as const) {
    vi.spyOn(console, channel).mockImplementation(() => undefined)
  }
  process.env.MCP_ENTITLEMENTS_MODE = 'entitlements'
  process.env.ENTITLEMENTS_API_URL = serviceUrl
  process.env.ENTITLEMENTS_SERVICE_TOKEN = 't'.repeat(48)
  process.env.ORG_AI_POLICY_API_BASE = platformUrl
  process.env.ORG_AI_POLICY_SERVICE_TOKEN = POLICY_TOKEN
  process.env.STATELEG_API_BASE = platformUrl
  process.env.STATELEG_MEDIA_API_BASE = platformUrl
  delete process.env.STATELEG_FOLLOWS_SERVICE_TOKEN
  delete process.env.MCP_REQUIRE_ORG_AI_POLICY
  process.env.MCP_PUBLIC_ORIGIN = 'https://mcp.example.test'
}, 20_000)

afterEach(() => {
  clearDbForTesting()
  vi.restoreAllMocks()
  process.env = { ...saved }
})

function rpc(method: string, params?: Record<string, unknown>) {
  return { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }
}

const TOOL_CALL = rpc('tools/call', { name: 'search_bills', arguments: { q: 'water' } })

async function post(body: unknown, token = 'sg_live_policytestkey0000000000', headers: Record<string, string> = {}) {
  const res = await fetch(`${mcpUrl}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: MCP_ACCEPT, authorization: `Bearer ${token}`, ...headers },
    body: JSON.stringify(body),
  })
  return { status: res.status, headers: res.headers, text: await res.text() }
}

const policyCalls = () => platformCalls.filter((c) => c.path.startsWith(POLICY_PREFIX))
const toolCalls = () => platformCalls.filter((c) => !c.path.startsWith(POLICY_PREFIX))

function blocked(key: string): PolicyAnswer {
  return { status: 200, body: { tenant_key: key, ai_connectors_enabled: false, ai_summaries_enabled: true } }
}

function expectBlocked(res: { status: number; headers: Headers; text: string }) {
  expect(res.status).toBe(403)
  expect(res.headers.get('cache-control')).toBe('private, no-store')
  const body = JSON.parse(res.text)
  expect(body.code).toBe('ai_connectors_blocked')
  expect(body.error_description).toBe('AI connectors are disabled by your organization administrator.')
  // Still JSON-RPC framed, like every other pre-transport refusal.
  expect(body.jsonrpc).toBe('2.0')
  expect(body.error.data.code).toBe('ai_connectors_blocked')
  expect(body.result).toBeUndefined()
}

describe('orgAiPolicyKeyFor', () => {
  it('prefers the Clerk org, then the legacy tenant link, else none', () => {
    expect(orgAiPolicyKeyFor({ ...principal, tenantId: 'tenant-1' })).toBe(`org:${ORG_ID}`)
    expect(orgAiPolicyKeyFor({ ...principal, clerkOrgId: null, tenantId: 'tenant-1' })).toBe('tenant-1')
    expect(orgAiPolicyKeyFor({ ...principal, clerkOrgId: null, tenantId: null })).toBeUndefined()
  })
})

describe('org AI policy over the real MCP endpoint (entitlements mode)', () => {
  it('serves an org whose AI connectors are on, after a live policy read', async () => {
    const res = await post(rpc('tools/list'))
    expect(res.status).toBe(200)
    expect(res.text).toContain('search_bills')
    expect(policyCalls()).toEqual([{ path: `${POLICY_PREFIX}${encodeURIComponent(`org:${ORG_ID}`)}`, token: POLICY_TOKEN }])
  }, 20_000)

  it('blocks a previously issued token on the very next call, then serves it again once re-enabled', async () => {
    const key = `org:${ORG_ID}`
    expect((await post(rpc('tools/list'))).status).toBe(200)

    // The admin turns AI connectors off. Same token, no re-issue, no cache.
    policy[key] = blocked(key)
    platformCalls = []
    serviceCalls = []
    const refused = await post(TOOL_CALL)
    expectBlocked(refused)
    // No tool ran: no substrate read and no rate-limit consume.
    expect(toolCalls()).toEqual([])
    expect(serviceCalls).toEqual(['/v1/mcp/authenticate'])
    expect(refused.text).not.toContain('search_bills')

    // Initialize is refused too, so the client cannot even open a session.
    expectBlocked(await post(rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '0.0.0' },
    })))

    // The admin turns them back on: the next call serves.
    delete policy[key]
    const served = await post(rpc('tools/list'))
    expect(served.status).toBe(200)
    expect(served.text).toContain('search_bills')
  }, 20_000)

  it('blocks a legacy tenant-linked key served by the entitlements service', async () => {
    const tenantId = randomUUID()
    principal = { ...principal, clerkOrgId: null, clerkUserId: null, clerkInstance: null, tenantId }
    policy[tenantId] = blocked(tenantId)
    const res = await post(TOOL_CALL)
    expectBlocked(res)
    expect(policyCalls().map((c) => c.path)).toEqual([`${POLICY_PREFIX}${tenantId}`])
    expect(toolCalls()).toEqual([])
  }, 20_000)

  it.each([
    ['a 503 settings-store outage', { status: 503, body: { detail: 'settings store unavailable' } } as PolicyAnswer],
    ['a 500', { status: 500, body: {} } as PolicyAnswer],
    ['a 401 (wrong service token)', { status: 401, body: { detail: 'bad token' } } as PolicyAnswer],
    ['malformed JSON', 'garbage' as PolicyAnswer],
    ['a body with no boolean flag', { status: 200, body: { tenant_key: 'x', ai_connectors_enabled: 'yes' } } as PolicyAnswer],
  ])('fails closed with 503 on %s, running no tool', async (_label, answer) => {
    policy[`org:${ORG_ID}`] = answer
    const res = await post(TOOL_CALL)
    expect(res.status).toBe(503)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('retry-after')).toBe('5')
    const body = JSON.parse(res.text)
    expect(body.error.data.code).toBe('service_unavailable')
    expect(body.result).toBeUndefined()
    expect(toolCalls()).toEqual([])
    expect(serviceCalls).toEqual(['/v1/mcp/authenticate'])
  }, 20_000)

  it('fails closed with 503 when the policy read times out', async () => {
    policy[`org:${ORG_ID}`] = 'hang'
    const started = Date.now()
    const res = await post(TOOL_CALL)
    expect(res.status).toBe(503)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(Date.now() - started).toBeLessThan(6_000)
    expect(toolCalls()).toEqual([])
  }, 20_000)

  it('serves solo Pro public and personal data and refuses firm reads', async () => {
    principal = { ...principal, clerkOrgId: null, clerkUserId: 'user_solo000001' }
    process.env.STATELEG_FOLLOWS_SERVICE_TOKEN = POLICY_TOKEN
    process.env.STATELEG_ME_TOKEN = 'legacy-test-token'
    const headers = { 'x-stategov-acting-org': ORG_ID, 'x-stateleg-me-token': 'legacy-header' }
    const call = (name: string, args = {}) => post(rpc('tools/call', { name, arguments: args }), undefined, headers)

    const search = await call('search_bills', { q: 'solo water' })
    expect(search.status).toBe(200)
    expect(search.text).not.toMatch(/"isError":true|"error":/)
    expect(toolCalls().length).toBeGreaterThan(0)
    const reads = platformCalls.length
    expect((await call('whip_list_counts')).text).toContain('not linked to a firm')
    expect((await call('get_recent_changes')).text).toContain('not linked to a firm')
    expect(platformCalls).toHaveLength(reads)

    expect((await call('list_watch_lists')).text).toContain('No watch lists yet')
    expect((await call('get_today_pulse', { recent_hearings_limit: 0 })).text).toContain('not linked to a firm')
    const follows = platformHeaders.filter((_, index) => platformCalls[index].path === '/api/service/follows')
    expect(follows.length).toBeGreaterThan(0)
    for (const header of follows) expect(header['x-stategov-acting-user']).toBe(principal.clerkUserId)
    for (const header of platformHeaders) expect(header['x-stategov-acting-org']).toBeUndefined()
    expect(policyCalls()).toEqual([])
    expect(serviceCalls).toContain('/v1/mcp/consume')
    expect(serviceCalls).toContain('/v1/mcp/usage')
  }, 20_000)

  it('never asks about a key that belongs to no org or tenant', async () => {
    principal = { ...principal, clerkOrgId: null, clerkUserId: null, clerkInstance: null, tenantId: null }
    const res = await post(rpc('tools/list'))
    expect(res.status).toBe(200)
    expect(policyCalls()).toEqual([])
  }, 20_000)

  it('skips the check when no policy token is configured and enforcement is not required', async () => {
    delete process.env.ORG_AI_POLICY_SERVICE_TOKEN
    policy[`org:${ORG_ID}`] = blocked(`org:${ORG_ID}`)
    const res = await post(rpc('tools/list'))
    expect(res.status).toBe(200)
    expect(policyCalls()).toEqual([])
  }, 20_000)

  it('uses STATELEG_FOLLOWS_SERVICE_TOKEN when the policy token is unset', async () => {
    delete process.env.ORG_AI_POLICY_SERVICE_TOKEN
    process.env.STATELEG_FOLLOWS_SERVICE_TOKEN = 'f'.repeat(40)
    policy[`org:${ORG_ID}`] = blocked(`org:${ORG_ID}`)
    expectBlocked(await post(TOOL_CALL))
    expect(policyCalls()[0].token).toBe('f'.repeat(40))
  }, 20_000)

  it('refuses every org call with 503 when enforcement is required but no token is set', async () => {
    delete process.env.ORG_AI_POLICY_SERVICE_TOKEN
    process.env.MCP_REQUIRE_ORG_AI_POLICY = '1'
    const res = await post(TOOL_CALL)
    expect(res.status).toBe(503)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(platformCalls).toEqual([])
  }, 20_000)

  it('passes the entitlements service\'s own ai_connectors_blocked 403 through as 403', async () => {
    const blockedService = createServer((req, res) => {
      void (async () => {
        await drain(req)
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 'ai_connectors_blocked', error: 'ai_connectors_blocked' }))
      })()
    })
    process.env.ENTITLEMENTS_API_URL = await listen(blockedService)
    try {
      const res = await post(TOOL_CALL)
      expectBlocked(res)
      expect(platformCalls).toEqual([])
    } finally {
      await new Promise<void>((resolve) => blockedService.close(() => resolve()))
    }
  }, 20_000)

  it('leaks the policy service token in no response', async () => {
    policy[`org:${ORG_ID}`] = { status: 503, body: {} }
    const res = await post(TOOL_CALL)
    expect(res.text).not.toContain(POLICY_TOKEN)
  }, 20_000)
})

describe('org AI policy in legacy mode (Postgres credentials)', () => {
  beforeEach(() => {
    process.env.MCP_ENTITLEMENTS_MODE = 'legacy'
  })

  async function seedLegacyKey(tenantId: string | null) {
    if (tenantId) {
      await db.insert(tenants).values({ id: tenantId, clerkOrgId: `org_legacy_${tenantId}`, slug: `t-${tenantId}`, name: 'Legacy Firm' })
    }
    const subscriptionId = randomUUID()
    await db.insert(mcpSubscriptions).values({
      id: subscriptionId,
      tenantId,
      email: `ops+${subscriptionId}@example.com`,
      tier: 'builder',
      status: 'active',
    })
    return (await issueCredential({ subscriptionId })).token
  }

  it('blocks a legacy key linked to a tenant whose org turned AI connectors off', async () => {
    const tenantId = randomUUID()
    const token = await seedLegacyKey(tenantId)
    policy[tenantId] = blocked(tenantId)
    const res = await post(TOOL_CALL, token)
    expectBlocked(res)
    expect(policyCalls().map((c) => c.path)).toEqual([`${POLICY_PREFIX}${tenantId}`])
    expect(toolCalls()).toEqual([])
    // Nothing metered: the tool never ran.
    expect(await db.select().from(mcpUsage)).toHaveLength(0)
  }, 20_000)

  it('serves the same legacy key once the org re-enables AI connectors', async () => {
    const tenantId = randomUUID()
    const token = await seedLegacyKey(tenantId)
    policy[tenantId] = blocked(tenantId)
    expect((await post(rpc('tools/list'), token)).status).toBe(403)
    delete policy[tenantId]
    const res = await post(rpc('tools/list'), token)
    expect(res.status).toBe(200)
    expect(res.text).toContain('search_bills')
  }, 20_000)

  it('fails closed on a policy outage for a legacy tenant key', async () => {
    const tenantId = randomUUID()
    const token = await seedLegacyKey(tenantId)
    policy[tenantId] = { status: 503, body: {} }
    const res = await post(TOOL_CALL, token)
    expect(res.status).toBe(503)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(toolCalls()).toEqual([])
  }, 20_000)

  it('blocks a tenant-linked key in shadow mode too', async () => {
    process.env.MCP_ENTITLEMENTS_MODE = 'shadow'
    const tenantId = randomUUID()
    const token = await seedLegacyKey(tenantId)
    policy[tenantId] = blocked(tenantId)
    const res = await post(TOOL_CALL, token)
    expectBlocked(res)
    expect(toolCalls()).toEqual([])
  }, 20_000)

  it('does not consult the policy for a standalone legacy key', async () => {
    const token = await seedLegacyKey(null)
    const res = await post(rpc('tools/list'), token)
    expect(res.status).toBe(200)
    expect(policyCalls()).toEqual([])
  }, 20_000)
})

describe('a policy the entitlements service already read (orgAiPolicyChecked)', () => {
  it('skips the duplicate local read when the service answers orgAiPolicyChecked: true', async () => {
    authExtra = { orgAiPolicyChecked: true }
    // Even a blocked answer here is never read: the service already decided.
    policy[`org:${ORG_ID}`] = blocked(`org:${ORG_ID}`)
    const res = await post(rpc('tools/list'))
    expect(res.status).toBe(200)
    expect(res.text).toContain('search_bills')
    expect(policyCalls()).toEqual([])
  }, 20_000)

  it.each([
    ['omitted', undefined],
    ['false', false],
    ['the string "true"', 'true'],
    ['1', 1],
  ])('still reads the policy locally when orgAiPolicyChecked is %s', async (_label, value) => {
    authExtra = value === undefined ? {} : { orgAiPolicyChecked: value }
    policy[`org:${ORG_ID}`] = blocked(`org:${ORG_ID}`)
    expectBlocked(await post(TOOL_CALL))
    expect(policyCalls()).toHaveLength(1)
  }, 20_000)

  it('ignores orgAiPolicyChecked outside entitlements mode', async () => {
    // Shadow mode: Postgres decides, so the service's flag is not ours to trust.
    process.env.MCP_ENTITLEMENTS_MODE = 'shadow'
    authExtra = { orgAiPolicyChecked: true }
    const tenantId = randomUUID()
    await db.insert(tenants).values({ id: tenantId, clerkOrgId: `org_shadow_${tenantId}`, slug: `s-${tenantId}`, name: 'Shadow Firm' })
    const subscriptionId = randomUUID()
    await db.insert(mcpSubscriptions).values({
      id: subscriptionId,
      tenantId,
      email: `ops+${subscriptionId}@example.com`,
      tier: 'builder',
      status: 'active',
    })
    const { token } = await issueCredential({ subscriptionId })
    policy[tenantId] = blocked(tenantId)
    expectBlocked(await post(TOOL_CALL, token))
    expect(policyCalls()).toHaveLength(1)
  }, 20_000)
})

describe.each(['legacy', 'shadow'] as const)('a refused %s call leaves no trace of use', (mode) => {
  beforeEach(() => {
    process.env.MCP_ENTITLEMENTS_MODE = mode
  })

  async function seedTenantKey() {
    const tenantId = randomUUID()
    await db.insert(tenants).values({ id: tenantId, clerkOrgId: `org_trace_${tenantId}`, slug: `r-${tenantId}`, name: 'Trace Firm' })
    const subscriptionId = randomUUID()
    await db.insert(mcpSubscriptions).values({
      id: subscriptionId,
      tenantId,
      email: `ops+${subscriptionId}@example.com`,
      tier: 'builder',
      status: 'active',
    })
    const { token, credentialId } = await issueCredential({ subscriptionId })
    return { tenantId, token, credentialId }
  }

  async function lastUsedAt(credentialId: string) {
    const [row] = await db
      .select({ lastUsedAt: mcpCredentials.lastUsedAt })
      .from(mcpCredentials)
      .where(eq(mcpCredentials.id, credentialId))
    return row.lastUsedAt
  }

  it.each([
    ['403 ai_connectors_blocked', 403, (key: string) => blocked(key)],
    ['503 policy outage', 503, (): PolicyAnswer => ({ status: 503, body: {} })],
  ])('a %s stamps no last_used_at and writes no rate window', async (_label, status, answer) => {
    const { tenantId, token, credentialId } = await seedTenantKey()
    policy[tenantId] = answer(tenantId)
    const res = await post(TOOL_CALL, token)
    expect(res.status).toBe(status)
    expect(await lastUsedAt(credentialId)).toBeNull()
    expect(await db.select().from(mcpRateWindows)).toHaveLength(0)
    expect(await db.select().from(mcpUsage)).toHaveLength(0)
  }, 20_000)

  it('an allowed call stamps last_used_at', async () => {
    const { token, credentialId } = await seedTenantKey()
    const before = Date.now()
    const res = await post(rpc('tools/list'), token)
    expect(res.status).toBe(200)
    const stamped = await lastUsedAt(credentialId)
    expect(stamped).toBeInstanceOf(Date)
    expect(stamped!.getTime()).toBeGreaterThanOrEqual(before - 1_000)
  }, 20_000)
})

/**
 * A refused request's body is drained before the refusal is written, within a
 * byte cap and a deadline. Past either, the connection is closed instead of
 * kept alive. These talk raw HTTP/1.1 over a socket, because fetch would hide
 * exactly the connection behaviour under test.
 */
describe('refused request bodies over a raw socket', () => {
  type RawResult = { text: string; closed: boolean; elapsedMs: number }

  function rawPost(
    contentLength: number,
    send: (write: (chunk: string | Buffer) => void) => void,
    options: { waitMs?: number; lingerAfterRefusalMs?: number } = {},
  ): Promise<RawResult> {
    const waitMs = options.waitMs ?? 10_000
    const { hostname, port } = new URL(mcpUrl)
    return new Promise((resolve) => {
      const started = Date.now()
      const chunks: Array<Buffer> = []
      const socket = connect({ host: hostname, port: Number(port) })
      let settled = false
      const settle = (closed: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        resolve({ text: Buffer.concat(chunks).toString('utf8'), closed, elapsedMs: Date.now() - started })
      }
      const timer = setTimeout(() => settle(false), waitMs)
      let lingering = false
      socket.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
        // Once the whole refusal is in, wait a moment to see whether the
        // server closes the connection.
        const linger = options.lingerAfterRefusalMs
        if (linger !== undefined && !lingering && Buffer.concat(chunks).toString('utf8').includes('error_description')) {
          lingering = true
          setTimeout(() => settle(false), linger)
        }
      })
      // A reset after the refusal is acceptable; what matters is that the
      // refusal arrived and the server ended the connection.
      socket.on('error', () => settle(true))
      socket.on('close', () => settle(true))
      socket.on('connect', () => {
        socket.write(
          'POST /mcp HTTP/1.1\r\n' +
            `host: ${hostname}:${port}\r\n` +
            'content-type: application/json\r\n' +
            `accept: ${MCP_ACCEPT}\r\n` +
            'authorization: Bearer sg_live_policytestkey0000000000\r\n' +
            `content-length: ${contentLength}\r\n` +
            '\r\n',
        )
        send((chunk) => {
          if (!socket.destroyed) socket.write(chunk)
        })
      })
    })
  }

  beforeEach(() => {
    policy[`org:${ORG_ID}`] = blocked(`org:${ORG_ID}`)
  })

  it('answers a slow refused body at the deadline, then closes the connection', async () => {
    // Promise 10 KB, send 10 bytes, then stall.
    const res = await rawPost(10_000, (write) => write('{"jsonrpc"'))
    expect(res.text.startsWith('HTTP/1.1 403')).toBe(true)
    expect(res.text.toLowerCase()).toContain('connection: close')
    expect(res.text).toContain('ai_connectors_blocked')
    expect(res.closed).toBe(true)
    expect(res.elapsedMs).toBeGreaterThanOrEqual(REFUSAL_DRAIN_TIMEOUT_MS - 50)
    expect(res.elapsedMs).toBeLessThan(REFUSAL_DRAIN_TIMEOUT_MS + 8_000)
    expect(toolCalls()).toEqual([])
  }, 20_000)

  it('answers an oversized refused body past the byte cap, then closes the connection', async () => {
    const total = REFUSAL_DRAIN_MAX_BYTES * 4
    const res = await rawPost(total, (write) => {
      // Complete oversized body: verifies the byte cap triggers immediately without relying on the deadline.
      write(Buffer.alloc(total, 0x20))
    })
    expect(res.text.startsWith('HTTP/1.1 403')).toBe(true)
    expect(res.text.toLowerCase()).toContain('connection: close')
    expect(res.closed).toBe(true)
    // Decided by the byte cap well before the slow-body deadline could fire.
    expect(res.elapsedMs).toBeLessThan(REFUSAL_DRAIN_TIMEOUT_MS)
    expect(toolCalls()).toEqual([])
  }, 20_000)

  it('keeps the connection open after a complete small refused body', async () => {
    const body = JSON.stringify(TOOL_CALL)
    const res = await rawPost(Buffer.byteLength(body), (write) => write(body), { lingerAfterRefusalMs: 500 })
    expect(res.text.startsWith('HTTP/1.1 403')).toBe(true)
    expect(res.text.toLowerCase()).not.toContain('connection: close')
    // Still open half a second after the refusal: keep-alive was honoured.
    expect(res.closed).toBe(false)
  }, 20_000)
})

describe('hosted feedback over Streamable HTTP', () => {
  function result(text: string) {
    const data = text.split('\n').find(line => line.startsWith('data:'))?.slice(5) ?? text
    return JSON.parse(data).result
  }

  it('advertises intent on reads, keeps queries private and reports once outside the quota path', async () => {
    const list = result((await post(rpc('tools/list'))).text).tools
    expect(list.find((tool: any) => tool.name === 'send_feedback').annotations.readOnlyHint).toBe(false)
    for (const tool of list) {
      expect('intent' in tool.inputSchema.properties).toBe(tool.annotations.readOnlyHint)
      expect(tool.inputSchema.required ?? []).not.toContain('intent')
    }
    const search = await post(rpc('tools/call', { name: 'search_bills', arguments: { q: 'private-search', intent: 'discover' } }))
    const { feedback_id } = JSON.parse(result(search.text).content[0].text).result
    expect(feedback_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(reports[0].quality).toEqual({ id: feedback_id, signal: 'empty', intent: 'discover', runtimeMs: expect.any(Number) })
    expect(JSON.stringify(toolCalls())).not.toContain('discover')
    const payload = { feedback_id, issue: 'missing_capability', impact: 'workaround', need: 'topic_search' }
    const call = rpc('tools/call', { name: 'send_feedback', arguments: { ...payload, credentialId: randomUUID(), note: 'private-note' } })
    const response = result((await post(call)).text)
    expect(JSON.parse(response.content[0].text)).toEqual({ result: { recorded: true }, provenance: [] })
    expect(reports[1]).toEqual({ ...payload, credentialId: principal.credentialId, subscriptionId: principal.subscriptionId })
    expect(JSON.stringify(reports)).not.toContain('private-')
    expect(serviceCalls.filter(path => path.endsWith('/consume'))).toHaveLength(1)
    expect(serviceCalls.filter(path => path.endsWith('/usage'))).toHaveLength(1)
    policy['org:' + ORG_ID] = blocked('org:' + ORG_ID)
    expectBlocked(await post(call))
    expect(reports).toHaveLength(2)
  })

  it('rejects free text and distinguishes missing data from an execution failure', async () => {
    const invalid = await post(rpc('tools/call', { name: 'search_bills', arguments: { intent: 'private-note' } }))
    expect(invalid.text).toContain('intent')
    expect(reports).toHaveLength(0)
    const unavailable = await post(rpc('tools/call', { name: 'get_legislator_quotes', arguments: { legislator_id: '123' } }))
    expect(unavailable.text).toContain('feedback_id')
    expect(reports[0]).toMatchObject({ outcome: 'ok', quality: { signal: 'unavailable' } })
    const failure = await post(rpc('tools/call', { name: 'get_bill', arguments: { bill_id: 'HB9876' } }))
    expect(failure.text).toContain('feedback_id')
    expect(reports[1]).toMatchObject({ outcome: 'rejected', quality: { signal: 'failed', diagnostic: 'upstream_failure' } })
  })
})
