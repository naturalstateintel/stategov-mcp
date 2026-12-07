import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearDbForTesting, setDbForTesting } from '../../server/db/client.js'
import { mcpSubscriptions, mcpUsage } from '../../server/db/schema.js'
import { createTestDb } from '../../server/db/test-db.js'
import { issueCredential } from '../../server/mcp-commerce/credentials.js'
import {
  describeAuth,
  entitlementsMode,
  gateAuthenticate,
  gateConsume,
  gateUsage,
} from '../entitlements-gate'

import type { TestDb } from '../../server/db/test-db.js'

let db: TestDb
const saved = { ...process.env }
const fetchMock = vi.fn()

beforeEach(async () => {
  db = await createTestDb()
  setDbForTesting(db)
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  process.env.ENTITLEMENTS_API_URL = 'http://entitlements.test/'
  process.env.ENTITLEMENTS_SERVICE_TOKEN = 't'.repeat(48)
}, 20_000)

afterEach(() => {
  clearDbForTesting()
  vi.unstubAllGlobals()
  process.env = { ...saved }
})

async function seedBuilder() {
  const subscriptionId = randomUUID()
  await db.insert(mcpSubscriptions).values({
    id: subscriptionId,
    email: `ops+${subscriptionId}@example.com`,
    tier: 'builder',
    status: 'active',
  })
  const issued = await issueCredential({ subscriptionId })
  return { ...issued, subscriptionId }
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** Let the fire-and-forget shadow work run to completion. */
async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
}

describe('entitlementsMode', () => {
  it('defaults to legacy and refuses to guess on a typo', () => {
    expect(entitlementsMode({})).toBe('legacy')
    expect(entitlementsMode({ MCP_ENTITLEMENTS_MODE: 'Shadow' })).toBe('shadow')
    expect(entitlementsMode({ MCP_ENTITLEMENTS_MODE: 'entitlements' })).toBe('entitlements')
    expect(entitlementsMode({ MCP_ENTITLEMENTS_MODE: 'entitlement' })).toBe('legacy')
  })
})

describe('legacy mode', () => {
  it('decides from Postgres and never calls the service', async () => {
    const cred = await seedBuilder()
    const auth = await gateAuthenticate(`Bearer ${cred.token}`)
    expect(auth.ok).toBe(true)
    await settle()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('shadow mode', () => {
  beforeEach(() => {
    process.env.MCP_ENTITLEMENTS_MODE = 'shadow'
  })

  it('returns the legacy answer and records both decisions', async () => {
    const cred = await seedBuilder()
    const legacyPrincipal = {
      credentialId: cred.credentialId,
      subscriptionId: cred.subscriptionId,
      tokenPrefix: cred.tokenPrefix,
      tier: 'builder',
      tenantId: null,
      clerkOrgId: null,
      clerkUserId: null,
      clerkInstance: null,
    }
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/v1/mcp/authenticate')
        ? jsonResponse({ ok: true, principal: legacyPrincipal })
        : jsonResponse({ ok: true, match: true }),
    )

    const auth = await gateAuthenticate(`Bearer ${cred.token}`)
    expect(auth.ok && auth.principal.credentialId).toBe(cred.credentialId)
    await settle()

    const calls = fetchMock.mock.calls.map(([url]) => String(url))
    expect(calls).toEqual([
      'http://entitlements.test/v1/mcp/authenticate',
      'http://entitlements.test/v1/shadow',
    ])
    const shadow = JSON.parse(String(fetchMock.mock.calls[1][1].body))
    expect(shadow).toMatchObject({
      kind: 'authenticate',
      credentialId: cred.credentialId,
      tokenPrefix: cred.tokenPrefix,
      legacy: describeAuth({ ok: true, principal: legacyPrincipal }),
      candidate: describeAuth({ ok: true, principal: legacyPrincipal }),
    })
    // The token is only ever sent to the authenticate route, never to shadow.
    expect(String(fetchMock.mock.calls[1][1].body)).not.toContain(cred.token)
  })

  it('records a service failure as a mismatch and still answers from legacy', async () => {
    const cred = await seedBuilder()
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/v1/mcp/authenticate')
        ? jsonResponse({ error: 'boom' }, 500)
        : jsonResponse({ ok: true, match: false }),
    )
    const auth = await gateAuthenticate(`Bearer ${cred.token}`)
    expect(auth.ok).toBe(true)
    await settle()
    const shadow = JSON.parse(String(fetchMock.mock.calls[1][1].body))
    expect(shadow.candidate).toMatch(/^error:/)
  })

  it('shadows the rate decision too', async () => {
    const cred = await seedBuilder()
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith('/v1/mcp/consume')
        ? jsonResponse({ allowed: true })
        : jsonResponse({ ok: true, match: true }),
    )
    const decision = await gateConsume(
      { credentialId: cred.credentialId, tier: 'builder', scope: 'commodity' },
      cred.tokenPrefix,
    )
    expect(decision).toEqual({ allowed: true })
    await settle()
    const shadow = JSON.parse(String(fetchMock.mock.calls[1][1].body))
    expect(shadow).toMatchObject({ kind: 'rate_limit', legacy: 'allow', candidate: 'allow' })
  })

  it('meters to Postgres only', async () => {
    const cred = await seedBuilder()
    await gateUsage({
      credentialId: cred.credentialId,
      subscriptionId: cred.subscriptionId,
      tool: 'search_bills',
      scope: 'commodity',
      outcome: 'ok',
    })
    expect(await db.select().from(mcpUsage)).toHaveLength(1)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('entitlements mode', () => {
  beforeEach(() => {
    process.env.MCP_ENTITLEMENTS_MODE = 'entitlements'
  })

  it('takes the service answer', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        ok: false,
        code: 'credential_revoked',
        status: 401,
        body: { error: { code: 'credential_revoked', message: 'x' } },
      }),
    )
    const auth = await gateAuthenticate('Bearer sg_live_x')
    expect(auth.ok).toBe(false)
    expect(!auth.ok && auth.code).toBe('credential_revoked')
  })

  it('carries the firm and member of a per-person key', async () => {
    const principal = {
      credentialId: randomUUID(),
      subscriptionId: randomUUID(),
      tokenPrefix: 'sg_live_abcdef',
      tier: 'builder',
      tenantId: null,
      clerkOrgId: 'org_testFirmA0000000000',
      clerkUserId: 'user_2aaaaaaaaaaaaaaaaaaaaaaaaaa',
      clerkInstance: 'example-app.clerk.example',
    }
    fetchMock.mockResolvedValue(jsonResponse({ ok: true, principal }))
    const auth = await gateAuthenticate('Bearer sg_live_x')
    expect(auth).toEqual({ ok: true, principal })
  })

  it('keeps the tenant link of a hand-issued firm key, with no member', async () => {
    // The Lobby Arkansas shape: linked to its firm, no Clerk org or user.
    const tenantId = randomUUID()
    fetchMock.mockResolvedValue(
      jsonResponse({
        ok: true,
        principal: {
          credentialId: randomUUID(),
          subscriptionId: randomUUID(),
          tokenPrefix: 'sg_live_abcdef',
          tier: 'builder',
          tenantId,
          clerkOrgId: null,
          clerkUserId: null,
          clerkInstance: null,
        },
      }),
    )
    const auth = await gateAuthenticate('Bearer sg_live_x')
    expect(auth.ok && auth.principal).toMatchObject({
      tenantId,
      clerkOrgId: null,
      clerkUserId: null,
      clerkInstance: null,
    })
  })

  it('reads missing firm fields from an older service as null', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        ok: true,
        principal: {
          credentialId: randomUUID(),
          subscriptionId: randomUUID(),
          tokenPrefix: 'sg_live_abcdef',
          tier: 'builder',
          tenantId: null,
        },
      }),
    )
    const auth = await gateAuthenticate('Bearer sg_live_x')
    expect(auth.ok && auth.principal).toMatchObject({
      clerkOrgId: null,
      clerkUserId: null,
      clerkInstance: null,
    })
  })

  it('fails closed when the service is down', async () => {
    fetchMock.mockRejectedValue(new Error('connect ECONNREFUSED'))
    const auth = await gateAuthenticate('Bearer sg_live_x')
    expect(!auth.ok && auth.code).toBe('service_unavailable')
    const decision = await gateConsume({
      credentialId: randomUUID(),
      tier: 'free',
      scope: 'commodity',
    })
    expect(decision).toMatchObject({ allowed: false, code: 'service_unavailable' })
  })

  // SG-59: an org admin turned AI connectors off. A decided answer, so it is
  // neither a credential failure (401) nor an outage (503).
  it('surfaces a 403 ai_connectors_blocked from the service as its own refusal', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          code: 'ai_connectors_blocked',
          error: 'ai_connectors_blocked',
          error_description: 'AI connectors are disabled by your organization administrator.',
        },
        403,
      ),
    )
    const auth = await gateAuthenticate('Bearer sg_live_x')
    expect(auth.ok).toBe(false)
    expect(!auth.ok && auth.code).toBe('ai_connectors_blocked')
    expect(!auth.ok && auth.status).toBe(403)
    expect(!auth.ok && auth.body.error.code).toBe('ai_connectors_blocked')
  })

  it('recognizes the blocked code when the service sends it as `error` only', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'ai_connectors_blocked' }, 403))
    const auth = await gateAuthenticate('Bearer sg_live_x')
    expect(!auth.ok && auth.code).toBe('ai_connectors_blocked')
  })

  it('recognizes a 200 auth result that carries the blocked code', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        ok: false,
        code: 'ai_connectors_blocked',
        status: 403,
        body: { error: { code: 'ai_connectors_blocked', message: 'x' } },
      }),
    )
    const auth = await gateAuthenticate('Bearer sg_live_x')
    expect(!auth.ok && auth.code).toBe('ai_connectors_blocked')
    expect(!auth.ok && auth.status).toBe(403)
  })

  it('still fails closed on any other 403', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    fetchMock.mockResolvedValue(jsonResponse({ error: 'forbidden' }, 403))
    const auth = await gateAuthenticate('Bearer sg_live_x')
    expect(!auth.ok && auth.code).toBe('service_unavailable')
  })

  it('fails closed when the service is not configured', async () => {
    delete process.env.ENTITLEMENTS_API_URL
    const auth = await gateAuthenticate('Bearer sg_live_x')
    expect(!auth.ok && auth.code).toBe('service_unavailable')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('meters to the service, not Postgres', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
    await gateUsage({
      credentialId: randomUUID(),
      subscriptionId: randomUUID(),
      tool: 't',
      scope: 'commodity',
      outcome: 'ok',
    })
    expect(String(fetchMock.mock.calls[0][0])).toBe('http://entitlements.test/v1/mcp/usage')
    expect(await db.select().from(mcpUsage)).toHaveLength(0)
  })
})

describe('entitlements authenticate answer validation (SG-59)', () => {
  beforeEach(() => {
    process.env.MCP_ENTITLEMENTS_MODE = 'entitlements'
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function principal(extra: Record<string, unknown> = {}) {
    return {
      credentialId: randomUUID(),
      subscriptionId: randomUUID(),
      tokenPrefix: 'sg_live_abcdef',
      tier: 'builder',
      tenantId: null,
      clerkOrgId: 'org_testFirmA0000000000',
      clerkUserId: 'user_2aaaaaaaaaaaaaaaaaaaaaaaaaa',
      clerkInstance: 'example-app.clerk.example',
      ...extra,
    }
  }

  it.each([
    ['clerkOrgId', 123],
    ['clerkOrgId', ''],
    ['clerkOrgId', '   '],
    ['clerkOrgId', {}],
    ['clerkOrgId', true],
    ['clerkOrgId', 'not an org'],
    ['clerkOrgId', ' org_testFirmA0000000000'],
    ['tenantId', 123],
    ['tenantId', ''],
    ['tenantId', {}],
    ['tenantId', true],
    ['clerkUserId', 42],
    ['clerkUserId', ''],
    ['clerkInstance', []],
  ])('fails closed when %s is %j, instead of reading it as no org', async (field, value) => {
    fetchMock.mockResolvedValue(jsonResponse({ ok: true, principal: principal({ [field]: value }) }))
    const auth = await gateAuthenticate('Bearer sg_live_x')
    expect(auth.ok).toBe(false)
    expect(!auth.ok && auth.code).toBe('service_unavailable')
  })

  it.each([
    ['credentialId', ''],
    ['subscriptionId', 7],
    ['tokenPrefix', null],
    ['tier', undefined],
  ])('fails closed when the required %s is %j', async (field, value) => {
    fetchMock.mockResolvedValue(jsonResponse({ ok: true, principal: principal({ [field]: value }) }))
    const auth = await gateAuthenticate('Bearer sg_live_x')
    expect(!auth.ok && auth.code).toBe('service_unavailable')
  })

  it('still accepts an older answer: a tenant link and no Clerk fields at all', async () => {
    const tenantId = randomUUID()
    const p = principal({ tenantId })
    delete (p as Record<string, unknown>).clerkOrgId
    delete (p as Record<string, unknown>).clerkUserId
    delete (p as Record<string, unknown>).clerkInstance
    fetchMock.mockResolvedValue(jsonResponse({ ok: true, principal: p }))
    const auth = await gateAuthenticate('Bearer sg_live_x')
    expect(auth.ok && auth.principal).toEqual({
      ...p,
      tenantId,
      clerkOrgId: null,
      clerkUserId: null,
      clerkInstance: null,
    })
  })

  it('accepts Clerk org ids with underscores and hyphens', async () => {
    const p = principal({ clerkOrgId: 'org_a_7f1b9a52-1d2c' })
    fetchMock.mockResolvedValue(jsonResponse({ ok: true, principal: p }))
    const auth = await gateAuthenticate('Bearer sg_live_x')
    expect(auth.ok && auth.principal.clerkOrgId).toBe('org_a_7f1b9a52-1d2c')
  })

  it('keeps orgAiPolicyChecked only as the literal true', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, principal: principal(), orgAiPolicyChecked: true }))
    const checked = await gateAuthenticate('Bearer sg_live_x')
    expect(checked.ok && checked.orgAiPolicyChecked).toBe(true)
    for (const value of [false, 'true', 1, null, {}]) {
      fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, principal: principal(), orgAiPolicyChecked: value }))
      const auth = await gateAuthenticate('Bearer sg_live_x')
      expect(auth.ok).toBe(true)
      expect(auth.ok && 'orgAiPolicyChecked' in auth).toBe(false)
    }
  })

  it('drops fields the service sent that a principal does not carry', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ ok: true, principal: { ...principal(), admin: true } }))
    const auth = await gateAuthenticate('Bearer sg_live_x')
    expect(auth.ok && auth.principal).not.toHaveProperty('admin')
  })

  it('rejects redirects on /v1/mcp/authenticate so a redirect cannot assert orgAiPolicyChecked', async () => {
    process.env.MCP_ENTITLEMENTS_MODE = 'entitlements'
    process.env.ENTITLEMENTS_API_URL = 'https://entitlements.test'
    process.env.ENTITLEMENTS_SERVICE_TOKEN = 't'.repeat(40)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('unexpected redirect'))
    try {
      const result = await gateAuthenticate('Bearer sg_live_test')
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.code).toBe('service_unavailable')
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://entitlements.test/v1/mcp/authenticate',
        expect.objectContaining({ redirect: 'error' }),
      )
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
