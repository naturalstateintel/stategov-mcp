import type { IncomingMessage } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { McpPrincipal } from '../../server/mcp-commerce/authenticate.js'
import { contextFromRequest, firmWatchlistNames } from '../stateleg-mcp-handler'

/**
 * The Whip and Clip tools act for the firm and member the principal names.
 * These ids come from the entitlements service, so the only thing this layer
 * must get right is to pass them through and to invent nothing when a key
 * carries none.
 */
function principal(overrides: Partial<McpPrincipal> = {}): McpPrincipal {
  return {
    credentialId: 'cred-1',
    subscriptionId: 'sub-1',
    tokenPrefix: 'sg_test',
    tier: 'builder',
    tenantId: null,
    clerkOrgId: null,
    clerkUserId: null,
    clerkInstance: null,
    ...overrides,
  }
}

function request(headers: Record<string, string> = {}): IncomingMessage {
  return { headers } as unknown as IncomingMessage
}

describe('the tool context carries the principal\'s firm and member', () => {
  it('passes a per-person key\'s org and user through', () => {
    const ctx = contextFromRequest(
      request(),
      principal({ clerkOrgId: 'org_test_firm', clerkUserId: 'user_test_member' }),
    )
    expect(ctx.clerkOrgId).toBe('org_test_firm')
    expect(ctx.clerkUserId).toBe('user_test_member')
  })

  it('leaves both unset for a hand-issued key, whatever the request says', () => {
    const ctx = contextFromRequest(
      request({ 'x-stategov-acting-org': 'org_other', 'x-stategov-acting-user': 'user_other' }),
      principal(),
    )
    expect(ctx.clerkOrgId).toBeUndefined()
    expect(ctx.clerkUserId).toBeUndefined()
  })

  it('reads an org credential\'s firm feed under the core\'s org key', () => {
    const ctx = contextFromRequest(
      request(),
      principal({ clerkOrgId: 'org_test_firm', clerkUserId: 'user_test_member' }),
    )
    expect(ctx.firmKey).toBe('org:org_test_firm')
  })

  it('denies ambiguous legacy identity', () => {
    const ctx = contextFromRequest(request(), principal({ tenantId: 'tenant-a', clerkOrgId: 'org_test_firm' }))
    expect(ctx.firmKey).toBeUndefined()
    expect(ctx.privateFeedDenied).toBe(true)
  })

  it('gives a key with neither no firm feed, whatever the request says', () => {
    const ctx = contextFromRequest(request({ 'x-stategov-acting-org': 'org_other' }), principal())
    expect(ctx.firmKey).toBeUndefined()
  })
})

describe('watch list names for an org credential', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('asks the core for the org\'s own group labels, short ids included', async () => {
    vi.stubEnv('STATELEG_FEED_TOKEN', 'feed')
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ cmvtxisoc41dcm8: 'Serverfarm' })))
    vi.stubGlobal('fetch', fetchMock)

    const ctx = contextFromRequest(request(), principal({ clerkOrgId: 'org_test_firm', clerkUserId: 'user_testmember' }))
    const names = await ctx.watchlistNames!(['cmvtxisoc41dcm8', 'bad id!'])

    expect(names.get('cmvtxisoc41dcm8')).toBe('Serverfarm')
    const url = new URL(String((fetchMock.mock.calls[0] as unknown[])[0]))
    expect(url.searchParams.get('tenant')).toBe('org:org_test_firm')
    expect(fetchMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      headers: expect.objectContaining({ 'x-stategov-acting-user': 'user_testmember', 'x-stategov-acting-org': 'org_test_firm' }),
    }))
    expect(url.searchParams.get('ids')).toBe('cmvtxisoc41dcm8')
  })

  it('asks for nothing when no id has the group shape', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    expect((await firmWatchlistNames('org:org_test_firm', ['bad id!'])).size).toBe(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
