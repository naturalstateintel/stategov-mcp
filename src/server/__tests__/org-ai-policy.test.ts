import { createServer } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ORG_AI_POLICY_DEFAULT_BASE,
  ORG_AI_POLICY_TIMEOUT_MS,
  aiConnectorsBlockedResponse,
  checkOrgAiConnectorsPolicy,
  isAiConnectorsBlocked,
  orgAiPolicyConfig,
  orgAiPolicyEnforced,
  resetOrgAiPolicyWarningsForTesting,
} from '../org-ai-policy'

import type { IncomingMessage, Server, ServerResponse } from 'node:http'

const TOKEN = 'k'.repeat(40)
const fetchMock = vi.fn()

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ORG_AI_POLICY_API_BASE: 'http://platform.test/', ORG_AI_POLICY_SERVICE_TOKEN: TOKEN, ...extra }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  resetOrgAiPolicyWarningsForTesting()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('orgAiPolicyConfig', () => {
  it('resolves the base from ORG_AI_POLICY_API_BASE, then STATELEG_API_BASE, then production', () => {
    expect(orgAiPolicyConfig(env()).baseUrl).toBe('http://platform.test')
    expect(orgAiPolicyConfig({ STATELEG_API_BASE: 'http://stateleg.test' }).baseUrl).toBe('http://stateleg.test')
    expect(orgAiPolicyConfig({}).baseUrl).toBe(ORG_AI_POLICY_DEFAULT_BASE)
  })

  it('takes ORG_AI_POLICY_SERVICE_TOKEN, else STATELEG_FOLLOWS_SERVICE_TOKEN', () => {
    expect(orgAiPolicyConfig(env({ STATELEG_FOLLOWS_SERVICE_TOKEN: 'f'.repeat(40) })).token).toBe(TOKEN)
    expect(orgAiPolicyConfig({ STATELEG_FOLLOWS_SERVICE_TOKEN: 'f'.repeat(40) }).token).toBe('f'.repeat(40))
  })

  it('treats a token under 32 characters as unset', () => {
    expect(orgAiPolicyConfig({ ORG_AI_POLICY_SERVICE_TOKEN: 'short' }).token).toBeNull()
    expect(orgAiPolicyEnforced({ ORG_AI_POLICY_SERVICE_TOKEN: 'short' })).toBe(false)
    expect(orgAiPolicyEnforced({ ORG_AI_POLICY_SERVICE_TOKEN: 'x'.repeat(32) })).toBe(true)
  })

  it('is inactive when unconfigured, and active when required even with no token', () => {
    expect(orgAiPolicyEnforced({})).toBe(false)
    expect(orgAiPolicyEnforced({ MCP_REQUIRE_ORG_AI_POLICY: '1' })).toBe(true)
    expect(orgAiPolicyEnforced({ MCP_REQUIRE_ORG_AI_POLICY: 'true' })).toBe(true)
    expect(orgAiPolicyEnforced({ MCP_REQUIRE_ORG_AI_POLICY: '0' })).toBe(false)
  })
})

describe('checkOrgAiConnectorsPolicy', () => {
  it('allows on 200 ai_connectors_enabled: true, with the service token and a timeout', async () => {
    fetchMock.mockResolvedValue(json({ tenant_key: 'org:org_1', ai_connectors_enabled: true, ai_summaries_enabled: false }))
    await expect(checkOrgAiConnectorsPolicy('org:org_1', env())).resolves.toEqual({ status: 'allowed' })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://platform.test/api/service/org-ai-policy/org%3Aorg_1')
    expect(init.headers['x-stategov-service-token']).toBe(TOKEN)
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(ORG_AI_POLICY_TIMEOUT_MS).toBe(2_000)
  })

  it('blocks on 200 ai_connectors_enabled: false', async () => {
    fetchMock.mockResolvedValue(json({ tenant_key: 'org:org_1', ai_connectors_enabled: false, ai_summaries_enabled: true }))
    await expect(checkOrgAiConnectorsPolicy('org:org_1', env())).resolves.toEqual({ status: 'blocked' })
  })

  it('reads live every time: no allow cache', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ ai_connectors_enabled: true }))
      .mockResolvedValueOnce(json({ ai_connectors_enabled: false }))
      .mockResolvedValueOnce(json({ ai_connectors_enabled: true }))
    const e = env()
    expect((await checkOrgAiConnectorsPolicy('org:org_1', e)).status).toBe('allowed')
    expect((await checkOrgAiConnectorsPolicy('org:org_1', e)).status).toBe('blocked')
    expect((await checkOrgAiConnectorsPolicy('org:org_1', e)).status).toBe('allowed')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['a timeout', () => fetchMock.mockRejectedValue(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))],
    ['a network error', () => fetchMock.mockRejectedValue(new TypeError('fetch failed'))],
    ['a 500', () => fetchMock.mockResolvedValue(json({ detail: 'boom' }, 500))],
    ['a 503 settings-store outage', () => fetchMock.mockResolvedValue(json({ detail: 'settings store' }, 503))],
    ['a 404', () => fetchMock.mockResolvedValue(json({ detail: 'not found' }, 404))],
    ['malformed JSON', () => fetchMock.mockResolvedValue(new Response('{nope', { status: 200 }))],
    ['a missing flag', () => fetchMock.mockResolvedValue(json({ tenant_key: 'org:org_1' }))],
    ['a non-boolean flag', () => fetchMock.mockResolvedValue(json({ ai_connectors_enabled: 'true' }))],
    ['a null body', () => fetchMock.mockResolvedValue(json(null))],
  ])('fails closed (unavailable) on %s', async (_label, arrange) => {
    arrange()
    await expect(checkOrgAiConnectorsPolicy('org:org_1', env())).resolves.toEqual({ status: 'unavailable' })
  })

  it('is unavailable without a usable token (required mode), and never calls out', async () => {
    await expect(
      checkOrgAiConnectorsPolicy('org:org_1', { MCP_REQUIRE_ORG_AI_POLICY: '1' }),
    ).resolves.toEqual({ status: 'unavailable' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('never logs the service token', async () => {
    const errors = vi.mocked(console.error)
    fetchMock.mockResolvedValue(json({}, 500))
    await checkOrgAiConnectorsPolicy('org:org_1', env())
    fetchMock.mockRejectedValue(new Error(`bad ${'x'}`))
    await checkOrgAiConnectorsPolicy('org:org_1', env())
    for (const call of errors.mock.calls) expect(call.map(String).join(' ')).not.toContain(TOKEN)
  })

  it('never follows a redirect', async () => {
    fetchMock.mockResolvedValue(json({ ai_connectors_enabled: true }))
    await checkOrgAiConnectorsPolicy('org:org_1', env())
    expect(fetchMock.mock.calls[0][1].redirect).toBe('error')
  })

  it('logs only a fixed line when fetch throws, even if the error echoes the token', async () => {
    const errors = vi.mocked(console.error)
    // Undici names an invalid header value in its error text.
    const err = new TypeError(`Headers.append: "${TOKEN}" is an invalid header value.`)
    Object.assign(err, { cause: new Error(`invalid ${TOKEN}`) })
    fetchMock.mockRejectedValue(err)
    await expect(checkOrgAiConnectorsPolicy('org:org_1', env())).resolves.toEqual({ status: 'unavailable' })
    expect(errors.mock.calls).toEqual([['[org-ai-policy] policy read failed; failing closed']])
    for (const call of errors.mock.calls) {
      expect(call.map(String).join(' ')).not.toContain(TOKEN)
      expect(call.map(String).join(' ')).not.toContain('invalid header')
    }
  })
})

describe('checkOrgAiConnectorsPolicy over real sockets', () => {
  let servers: Array<Server> = []

  async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
    const server = createServer(handler)
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    return `http://127.0.0.1:${address.port}`
  }

  beforeEach(() => {
    // The real fetch, so the redirect posture is Undici's, not a mock's.
    vi.unstubAllGlobals()
  })

  afterEach(async () => {
    for (const server of servers) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    servers = []
  })

  it.each([301, 302, 307, 308])(
    'fails closed on a %i and never sends the token to the redirect target',
    async (status) => {
      const seen: Array<string | undefined> = []
      const elsewhere = await listen((req, res) => {
        const token = req.headers['x-stategov-service-token']
        seen.push(Array.isArray(token) ? token[0] : token)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ai_connectors_enabled: true }))
      })
      const policy = await listen((_req, res) => {
        res.writeHead(status, { location: `${elsewhere}/api/service/org-ai-policy/org%3Aorg_1` })
        res.end()
      })
      const errors = vi.mocked(console.error)
      await expect(
        checkOrgAiConnectorsPolicy('org:org_1', env({ ORG_AI_POLICY_API_BASE: policy })),
      ).resolves.toEqual({ status: 'unavailable' })
      expect(seen).toEqual([])
      for (const call of errors.mock.calls) expect(call.map(String).join(' ')).not.toContain(TOKEN)
    },
  )
})

describe('aiConnectorsBlockedResponse', () => {
  it('is a private, no-store 403 with the stable code', () => {
    const r = aiConnectorsBlockedResponse()
    expect(r.status).toBe(403)
    expect(r.headers['cache-control']).toBe('private, no-store')
    expect(r.body).toEqual({
      code: 'ai_connectors_blocked',
      error: 'ai_connectors_blocked',
      error_description: 'AI connectors are disabled by your organization administrator.',
    })
  })
})

describe('isAiConnectorsBlocked', () => {
  it('recognizes the code as `code`, `error` or a nested envelope code', () => {
    expect(isAiConnectorsBlocked({ code: 'ai_connectors_blocked' })).toBe(true)
    expect(isAiConnectorsBlocked({ error: 'ai_connectors_blocked' })).toBe(true)
    expect(isAiConnectorsBlocked({ error: { code: 'ai_connectors_blocked' } })).toBe(true)
    expect(isAiConnectorsBlocked({ error: 'not_entitled' })).toBe(false)
    expect(isAiConnectorsBlocked(null)).toBe(false)
    expect(isAiConnectorsBlocked('ai_connectors_blocked')).toBe(false)
  })
})
