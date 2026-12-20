import { createServer } from 'node:http'
import { runInNewContext } from 'node:vm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { clerkFrontendApi, resetOAuthLimitsForTesting } from '../oauth'
import { createStatelegMcpHandler, resetOriginWarningsForTesting } from '../stateleg-mcp-handler'

import type { IncomingMessage, Server } from 'node:http'

/**
 * Drives the real handler over a socket, with a fake entitlements service on
 * a second socket that records what it was asked and answers like the real
 * one. The end-to-end run against the real service is in the e2e notes in
 * docs/stateleg-mcp-clients.md.
 */

const CLIENT_ID = `sgc_${'a'.repeat(32)}`
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
// pk_test_ + base64("example-app.clerk.example$")
const PK = `pk_test_${Buffer.from('example-app.clerk.example$').toString('base64')}`

type Recorded = { method: string; path: string; auth: string | undefined; body: Record<string, unknown> | null }

let mcp: Server
let service: Server
let mcpUrl: string
let serviceUrl: string
let calls: Recorded[] = []
let answers: Record<string, { status: number; body: unknown }> = {}
const saved = { ...process.env }

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return `http://127.0.0.1:${address.port}`
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  let raw = ''
  for await (const chunk of req) raw += chunk
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : null
}

beforeAll(async () => {
  mcp = createServer(createStatelegMcpHandler({ path: '/mcp', port: 0 }))
  service = createServer((req, res) => {
    void (async () => {
      const body = await readJson(req)
      const path = req.url ?? ''
      calls.push({ method: req.method ?? '', path, auth: req.headers.authorization, body })
      const answer =
        answers[`${req.method} ${path}`] ??
        (path === `/v1/oauth/clients/${CLIENT_ID}`
          ? { status: 200, body: { client_id: CLIENT_ID, client_name: 'Claude <b>', redirect_uris: [REDIRECT] } }
          : { status: 404, body: { error: 'invalid_client' } })
      res.writeHead(answer.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(answer.body))
    })()
  })
  mcpUrl = await listen(mcp)
  serviceUrl = await listen(service)
})

afterAll(async () => {
  await new Promise<void>((resolve) => mcp.close(() => resolve()))
  await new Promise<void>((resolve) => service.close(() => resolve()))
})

beforeEach(() => {
  calls = []
  answers = {}
  resetOAuthLimitsForTesting()
  resetOriginWarningsForTesting()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  process.env.MCP_ENTITLEMENTS_MODE = 'entitlements'
  process.env.ENTITLEMENTS_API_URL = serviceUrl
  process.env.ENTITLEMENTS_SERVICE_TOKEN = 't'.repeat(48)
  process.env.OAUTH_CLERK_PUBLISHABLE_KEY = PK
  delete process.env.MCP_PUBLIC_ORIGIN
})

afterEach(() => {
  vi.restoreAllMocks()
  process.env = { ...saved }
})

function authorizeQuery(overrides: Record<string, string | null> = {}) {
  const params: Record<string, string | null> = {
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    state: 'st4te',
    resource: `${mcpUrl}/mcp`,
    ...overrides,
  }
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== null) q.set(k, v)
  return q.toString()
}

describe('clerkFrontendApi', () => {
  it('reads the host out of a publishable key', () => {
    expect(clerkFrontendApi(PK)).toBe('example-app.clerk.example')
    expect(clerkFrontendApi('pk_live_bad')).toBeNull()
    expect(clerkFrontendApi('sk_test_abc')).toBeNull()
  })
})

describe('when OAuth is off', () => {
  it('404s every OAuth route and keeps the header-only resource document', async () => {
    delete process.env.OAUTH_CLERK_PUBLISHABLE_KEY
    expect((await fetch(`${mcpUrl}/.well-known/oauth-authorization-server`)).status).toBe(404)
    expect((await fetch(`${mcpUrl}/oauth/register`, { method: 'POST', body: '{}' })).status).toBe(404)
    const prm = (await (await fetch(`${mcpUrl}/.well-known/oauth-protected-resource`)).json()) as Record<string, unknown>
    expect(prm).not.toHaveProperty('authorization_servers')
  })

  it('stays off in legacy mode even with a key set', async () => {
    process.env.MCP_ENTITLEMENTS_MODE = 'legacy'
    expect((await fetch(`${mcpUrl}/.well-known/oauth-authorization-server`)).status).toBe(404)
  })
})

describe('discovery', () => {
  it('names this origin as the authorization server', async () => {
    const prm = (await (await fetch(`${mcpUrl}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, unknown>
    expect(prm.authorization_servers).toEqual([mcpUrl])
    expect(prm.bearer_methods_supported).toEqual(['header'])

    const res = await fetch(`${mcpUrl}/.well-known/oauth-authorization-server`)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      issuer: mcpUrl,
      authorization_endpoint: `${mcpUrl}/oauth/authorize`,
      token_endpoint: `${mcpUrl}/oauth/token`,
      registration_endpoint: `${mcpUrl}/oauth/register`,
      code_challenge_methods_supported: ['S256'],
      grant_types_supported: ['authorization_code'],
    })
  })

  it('still sends unauthenticated MCP calls a 401 that points at the resource document', async () => {
    answers['POST /v1/mcp/authenticate'] = {
      status: 200,
      body: { ok: false, code: 'unauthenticated', status: 401, body: { error: { code: 'unauthenticated', message: 'x' } } },
    }
    const res = await fetch(`${mcpUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    })
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource')
  })
})

describe('register', () => {
  it('passes the metadata to the service and its answer back', async () => {
    answers['POST /v1/oauth/clients'] = { status: 201, body: { client_id: CLIENT_ID, redirect_uris: [REDIRECT] } }
    const res = await fetch(`${mcpUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT], grant_types: ['authorization_code'] }),
    })
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ client_id: CLIENT_ID })
    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: '/v1/oauth/clients',
      auth: `Bearer ${'t'.repeat(48)}`,
      body: { client_name: 'Claude', redirect_uris: [REDIRECT] },
    })
  })

  it('rate limits by X-Real-IP with Retry-After and enforces a global cap', async () => {
    answers['POST /v1/oauth/clients'] = { status: 201, body: {} }
    for (let i = 0; i < 5; i++) {
      const ok = await fetch(`${mcpUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'x-real-ip': '203.0.113.10', 'x-forwarded-for': `198.51.100.${i}` },
        body: '{}',
      })
      expect(ok.status).toBe(201)
    }
    const blocked = await fetch(`${mcpUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'x-real-ip': '203.0.113.10', 'x-forwarded-for': '198.51.100.99' },
      body: '{}',
    })
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get('retry-after')).toBe('3600')

    // Distinct IPs still hit the global hourly ceiling (30 total across all IPs).
    for (let i = 0; i < 25; i++) {
      const ok = await fetch(`${mcpUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'x-real-ip': `203.0.113.${20 + i}` },
        body: '{}',
      })
      expect(ok.status).toBe(201)
    }
    const globalBlocked = await fetch(`${mcpUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'x-real-ip': '203.0.113.250' },
      body: '{}',
    })
    expect(globalBlocked.status).toBe(429)
  })
})

describe('authorize page', () => {
  it('renders the Clerk consent page with a strict CSP and an escaped client name', async () => {
    const res = await fetch(`${mcpUrl}/oauth/authorize?${authorizeQuery()}`)
    expect(res.status).toBe(200)
    const csp = res.headers.get('content-security-policy') ?? ''
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).toContain('https://example-app.clerk.example')
    const html = await res.text()
    expect(html).toContain('Claude &#60;b&#62;')
    expect(html).not.toContain('Claude <b>')
    expect(html).toContain('https://example-app.clerk.example/npm/@clerk/clerk-js@5/dist/clerk.browser.js')
    expect(html).toContain(`data-clerk-publishable-key="${PK}"`)
  })

  it.each([
    { orgs: [], active: null, pickPersonal: false, expected: null },
    { orgs: ['org_one', 'org_two'], active: null, pickPersonal: false, expected: 'org_one' },
    { orgs: ['org_one', 'org_two'], active: 'org_two', pickPersonal: false, expected: 'org_two' },
    { orgs: ['org_one'], active: 'org_one', pickPersonal: true, expected: null },
  ])('approves consent with $orgs, active $active, personal selection $pickPersonal', async ({
    orgs, active, pickPersonal, expected,
  }) => {
    const html = await (await fetch(`${mcpUrl}/oauth/authorize?${authorizeQuery()}`)).text()
    expect(html).not.toContain('Ask your StateGov contact')
    expect(html).toContain('Your StateGov account needs Pro or Enterprise to connect an AI assistant. Upgrade at app.stategov.io, then try again.')
    const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1]
    const element = () => ({ hidden: true, value: '', textContent: '', addEventListener: vi.fn() })
    const elements = Object.fromEntries(Array.from(html.matchAll(/ id="([^"]+)"/g), ([, id]) => [id, element()]))
    elements.request.textContent = '{}'
    const options: Array<{ value: string; selected?: boolean; textContent: string }> = []
    const select = Object.assign(elements.org, {
      appendChild(option: typeof options[number]) {
        if (!options.length || option.selected) elements.org.value = option.value
        options.push(option)
      },
    })
    const setActive = vi.fn().mockResolvedValue(undefined)
    const getToken = vi.fn().mockResolvedValue('fresh.solo.token')
    const fetchConsent = vi.fn().mockResolvedValue({ json: async () => ({ redirect_to: REDIRECT }) })
    const load = vi.fn()
    runInNewContext(script, {
      document: { getElementById: (id: string) => elements[id], createElement: element },
      window: {
        Clerk: {
          load: async () => {}, organization: active && { id: active }, setActive, session: { getToken },
          user: { id: 'user_test', organizationMemberships: orgs.map(id => ({ organization: { id, name: id } })) },
        },
        addEventListener: load, location: { assign: vi.fn() },
      },
      fetch: fetchConsent,
    })
    await load.mock.calls[0][1]()
    expect(elements.approve.hidden).toBe(false)
    expect(elements['account-picker'].hidden).toBe(!orgs.length)
    expect(options.map(option => option.value)).toEqual([...orgs, ''])
    expect(options.at(-1)?.textContent).toBe('Personal account')
    if (pickPersonal) select.value = ''
    elements.allow.addEventListener.mock.calls[0][1]()
    await vi.waitFor(() => expect(fetchConsent).toHaveBeenCalledOnce())
    expect(setActive).toHaveBeenCalledWith({ organization: expected })
    expect(getToken).toHaveBeenCalledWith({ skipCache: true })
    expect(setActive.mock.invocationCallOrder[0]).toBeLessThan(getToken.mock.invocationCallOrder[0])
    const [path, init] = fetchConsent.mock.calls[0]
    expect(path).toBe('/oauth/authorize')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ decision: 'approve', session_token: 'fresh.solo.token' })
  })

  it('tells the member in plain English when their org turned AI connections off', async () => {
    const html = await (await fetch(`${mcpUrl}/oauth/authorize?${authorizeQuery()}`)).text()
    expect(html).toContain(
      "ai_connectors_blocked: 'Your organization administrator has turned off AI connections in StateGov Settings.'",
    )
    // The page switches on the stable `code` first, then `error`.
    expect(html).toContain('messages[answer.code] || messages[answer.error]')
  })

  it('shows an error page, not a redirect, for an unknown client or redirect URI', async () => {
    const unknown = await fetch(`${mcpUrl}/oauth/authorize?${authorizeQuery({ client_id: `sgc_${'b'.repeat(32)}` })}`, {
      redirect: 'manual',
    })
    expect(unknown.status).toBe(400)
    const wrongRedirect = await fetch(
      `${mcpUrl}/oauth/authorize?${authorizeQuery({ redirect_uri: 'https://evil.example/cb' })}`,
      { redirect: 'manual' },
    )
    expect(wrongRedirect.status).toBe(400)
    expect(wrongRedirect.headers.get('location')).toBeNull()
  })

  it('redirects back with an error when PKCE is missing or the resource is not us', async () => {
    const noPkce = await fetch(`${mcpUrl}/oauth/authorize?${authorizeQuery({ code_challenge: null })}`, {
      redirect: 'manual',
    })
    expect(noPkce.status).toBe(302)
    const location = new URL(noPkce.headers.get('location') ?? '')
    expect(location.origin + location.pathname).toBe(REDIRECT)
    expect(location.searchParams.get('error')).toBe('invalid_request')
    expect(location.searchParams.get('state')).toBe('st4te')

    const foreign = await fetch(`${mcpUrl}/oauth/authorize?${authorizeQuery({ resource: 'https://other.example/mcp' })}`, {
      redirect: 'manual',
    })
    expect(new URL(foreign.headers.get('location') ?? '').searchParams.get('error')).toBe('invalid_target')
  })
})

describe('authorize decision', () => {
  function decide(body: Record<string, unknown>, origin = mcpUrl) {
    return fetch(`${mcpUrl}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ ...Object.fromEntries(new URLSearchParams(authorizeQuery())), ...body }),
    })
  }

  it('sends the solo session token to the service and redirects with the code, state and issuer', async () => {
    answers['POST /v1/oauth/codes'] = { status: 200, body: { code: 'c'.repeat(43) } }
    const res = await decide({ decision: 'approve', session_token: 'solo.session.token' })
    expect(res.status).toBe(200)
    const { redirect_to } = (await res.json()) as { redirect_to: string }
    const target = new URL(redirect_to)
    expect(target.searchParams.get('code')).toBe('c'.repeat(43))
    expect(target.searchParams.get('state')).toBe('st4te')
    expect(target.searchParams.get('iss')).toBe(mcpUrl)
    const codeCall = calls.find((c) => c.path === '/v1/oauth/codes')
    expect(codeCall?.body).toEqual({
      resource: `${mcpUrl}/mcp`,
      scope: null,
      session_token: 'solo.session.token',
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      code_challenge: CHALLENGE,
      code_challenge_method: 'S256',
    })
  })

  it('redirects with access_denied when the member cancels, without asking for a code', async () => {
    const res = await decide({ decision: 'deny' })
    const { redirect_to } = (await res.json()) as { redirect_to: string }
    expect(new URL(redirect_to).searchParams.get('error')).toBe('access_denied')
    expect(calls.some((c) => c.path === '/v1/oauth/codes')).toBe(false)
  })

  it.each([
    [403, 'not_entitled'], [409, 'credential_limit'], [403, 'no_org'],
    [401, 'invalid_session'], [503, 'not_configured'],
  ] as const)('passes %i %s back to the page', async (status, error) => {
    answers['POST /v1/oauth/codes'] = { status, body: { error } }
    const res = await decide({ decision: 'approve', session_token: 'jwt' })
    expect(res.status).toBe(status)
    expect(await res.json()).toEqual({ error })
  })

  it('keeps an ai_connectors_blocked refusal as a private 403 with its code', async () => {
    answers['POST /v1/oauth/codes'] = {
      status: 403,
      body: { error: 'ai_connectors_blocked', error_description: 'x' },
    }
    const res = await decide({ decision: 'approve', session_token: 'jwt' })
    expect(res.status).toBe(403)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(await res.json()).toEqual({
      code: 'ai_connectors_blocked',
      error: 'ai_connectors_blocked',
      error_description: 'AI connectors are disabled by your organization administrator.',
    })
  })

  it('recognizes the blocked code when the service sends it as `code`', async () => {
    answers['POST /v1/oauth/codes'] = { status: 403, body: { code: 'ai_connectors_blocked' } }
    const res = await decide({ decision: 'approve', session_token: 'jwt' })
    expect(res.status).toBe(403)
    expect(((await res.json()) as { code: string }).code).toBe('ai_connectors_blocked')
  })

  it('refuses a post from another origin', async () => {
    const res = await decide({ decision: 'approve', session_token: 'jwt' }, 'https://evil.example')
    expect(res.status).toBe(403)
    expect(calls).toHaveLength(0)
  })
})

describe('token', () => {
  it('accepts a form body and returns the service token with no-store', async () => {
    answers['POST /v1/oauth/token'] = { status: 200, body: { access_token: 'sg_live_x', token_type: 'Bearer' } }
    const res = await fetch(`${mcpUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: CLIENT_ID,
        code: 'c'.repeat(43),
        redirect_uri: REDIRECT,
        code_verifier: 'v'.repeat(43),
      }).toString(),
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ access_token: 'sg_live_x', token_type: 'Bearer' })
    expect(calls[0].body).toMatchObject({ client_id: CLIENT_ID, code: 'c'.repeat(43), code_verifier: 'v'.repeat(43) })
  })

  it('reads client_secret_basic credentials', async () => {
    answers['POST /v1/oauth/token'] = { status: 401, body: { error: 'invalid_client' } }
    const res = await fetch(`${mcpUrl}/oauth/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`${CLIENT_ID}:s3cret`).toString('base64')}`,
      },
      body: 'grant_type=authorization_code&code=x&redirect_uri=y&code_verifier=z',
    })
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toContain('Basic')
    expect(calls[0].body).toMatchObject({ client_id: CLIENT_ID, client_secret: 's3cret' })
  })

  function exchange() {
    return fetch(`${mcpUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: CLIENT_ID,
        code: 'c'.repeat(43),
        redirect_uri: REDIRECT,
        code_verifier: 'v'.repeat(43),
      }).toString(),
    })
  }

  it('keeps an ai_connectors_blocked refusal as a private 403, not a 400', async () => {
    answers['POST /v1/oauth/token'] = {
      status: 403,
      body: { code: 'ai_connectors_blocked', error: 'ai_connectors_blocked' },
    }
    const res = await exchange()
    expect(res.status).toBe(403)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(await res.json()).toEqual({
      code: 'ai_connectors_blocked',
      error: 'ai_connectors_blocked',
      error_description: 'AI connectors are disabled by your organization administrator.',
    })
  })

  it('keeps any other 403 as 403', async () => {
    answers['POST /v1/oauth/token'] = { status: 403, body: { error: 'not_entitled' } }
    const res = await exchange()
    expect(res.status).toBe(403)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(await res.json()).toEqual({ error: 'not_entitled' })
  })

  it('still collapses other client errors to 400', async () => {
    answers['POST /v1/oauth/token'] = { status: 422, body: { error: 'invalid_grant' } }
    const res = await exchange()
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_grant' })
  })

  it('refuses grants other than authorization_code', async () => {
    const res = await fetch(`${mcpUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=refresh_token&refresh_token=x',
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: 'unsupported_grant_type' })
    expect(calls).toHaveLength(0)
  })
})
