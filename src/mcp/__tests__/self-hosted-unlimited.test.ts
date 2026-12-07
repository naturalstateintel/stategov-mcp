import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearDbForTesting, setDbForTesting } from '../../server/db/client.js'
import { mcpSubscriptions } from '../../server/db/schema.js'
import { createTestDb } from '../../server/db/test-db.js'
import { issueCredential } from '../../server/mcp-commerce/credentials.js'
import { gateAuthenticate, gateConsume, selfHostedUnlimited } from '../entitlements-gate'

import type { TestDb } from '../../server/db/test-db.js'

let db: TestDb
const saved = { ...process.env }
const fetchMock = vi.fn()

beforeEach(async () => {
  db = await createTestDb()
  setDbForTesting(db)
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  process.env.MCP_FREE_DAILY_CALL_CAP = '2'
}, 20_000)

afterEach(() => {
  clearDbForTesting()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  process.env = { ...saved }
})

async function seedFree() {
  const subscriptionId = randomUUID()
  await db.insert(mcpSubscriptions).values({
    id: subscriptionId,
    email: `dev+${subscriptionId}@example.com`,
    tier: 'free',
    status: 'active',
  })
  return issueCredential({ subscriptionId, db })
}

/** Authenticate, then consume `calls` calls on the `money` scope (builder only). */
async function run(token: string, calls: number) {
  const auth = await gateAuthenticate(`Bearer ${token}`)
  if (!auth.ok) throw new Error(`auth failed: ${auth.code}`)
  const decisions = []
  for (let i = 0; i < calls; i++) {
    decisions.push(
      await gateConsume(
        { credentialId: auth.principal.credentialId, tier: auth.principal.tier, scope: 'money' },
        auth.principal.tokenPrefix,
      ),
    )
  }
  return { tier: auth.principal.tier, allowed: decisions.map((d) => d.allowed) }
}

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

describe('selfHostedUnlimited', () => {
  it('is on only for legacy (or unset) mode with the flag set to 1 or true', () => {
    expect(selfHostedUnlimited({ MCP_SELF_HOSTED_UNLIMITED: '1' })).toBe(true)
    expect(selfHostedUnlimited({ MCP_SELF_HOSTED_UNLIMITED: 'true' })).toBe(true)
    expect(
      selfHostedUnlimited({ MCP_ENTITLEMENTS_MODE: 'legacy', MCP_SELF_HOSTED_UNLIMITED: 'TRUE' }),
    ).toBe(true)
    expect(selfHostedUnlimited({ MCP_ENTITLEMENTS_MODE: 'legacy' })).toBe(false)
    expect(
      selfHostedUnlimited({ MCP_ENTITLEMENTS_MODE: 'legacy', MCP_SELF_HOSTED_UNLIMITED: '0' }),
    ).toBe(false)
    expect(
      selfHostedUnlimited({ MCP_ENTITLEMENTS_MODE: 'legacy', MCP_SELF_HOSTED_UNLIMITED: 'yes' }),
    ).toBe(false)
  })

  it('is ignored in entitlements, shadow and unrecognised modes', () => {
    for (const mode of ['entitlements', 'Entitlements', 'shadow', 'entitlement']) {
      expect(
        selfHostedUnlimited({ MCP_ENTITLEMENTS_MODE: mode, MCP_SELF_HOSTED_UNLIMITED: '1' }),
      ).toBe(false)
    }
  })
})

describe('legacy mode', () => {
  it('caps a free key without the flag', async () => {
    process.env.MCP_ENTITLEMENTS_MODE = 'legacy'
    const cred = await seedFree()
    expect(await run(cred.token, 3)).toEqual({ tier: 'free', allowed: [true, true, false] })
  })

  it('MCP_SELF_HOSTED_UNLIMITED=1 lifts the cap and grants builder scopes', async () => {
    process.env.MCP_ENTITLEMENTS_MODE = 'legacy'
    process.env.MCP_SELF_HOSTED_UNLIMITED = '1'
    const cred = await seedFree()
    expect(await run(cred.token, 5)).toEqual({
      tier: 'builder',
      allowed: [true, true, true, true, true],
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('still refuses an unknown key', async () => {
    process.env.MCP_SELF_HOSTED_UNLIMITED = 'true'
    const auth = await gateAuthenticate(`Bearer sg_live_${'A'.repeat(43)}`)
    expect(auth.ok).toBe(false)
  })
})

describe('entitlements mode', () => {
  it('ignores MCP_SELF_HOSTED_UNLIMITED: the service tier and cap stand', async () => {
    process.env.MCP_ENTITLEMENTS_MODE = 'entitlements'
    process.env.MCP_SELF_HOSTED_UNLIMITED = '1'
    process.env.ENTITLEMENTS_API_URL = 'http://entitlements.test'
    process.env.ENTITLEMENTS_SERVICE_TOKEN = 't'.repeat(48)
    const principal = {
      credentialId: randomUUID(),
      subscriptionId: randomUUID(),
      tokenPrefix: 'sg_live_abcdef',
      tier: 'free',
      tenantId: null,
    }
    let consumed = 0
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/v1/mcp/authenticate')) return jsonResponse({ ok: true, principal })
      if (url.endsWith('/v1/mcp/consume')) {
        consumed++
        return jsonResponse(consumed <= 2 ? { allowed: true } : { allowed: false, code: 'rate_limited' })
      }
      throw new Error(`unexpected ${url}`)
    })
    expect(await run(`sg_live_${'B'.repeat(43)}`, 3)).toEqual({
      tier: 'free',
      allowed: [true, true, false],
    })
    const consumeBodies = fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith('/v1/mcp/consume'))
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as { tier: string })
    expect(consumeBodies.every((b) => b.tier === 'free')).toBe(true)
  })
})

describe('shadow mode', () => {
  it('ignores MCP_SELF_HOSTED_UNLIMITED', async () => {
    process.env.MCP_ENTITLEMENTS_MODE = 'shadow'
    process.env.MCP_SELF_HOSTED_UNLIMITED = '1'
    delete process.env.ENTITLEMENTS_API_URL
    const cred = await seedFree()
    expect(await run(cred.token, 3)).toEqual({ tier: 'free', allowed: [true, true, false] })
  })
})
