import { createServer } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { listWatchlistLabels } from '../../server/stateleg-follows-labels'
import {
  createStatelegMcpHandler,
  firmWatchlistNames,
  mcpHealthSnapshot,
  resetHealthProbeForTesting,
} from '../stateleg-mcp-handler.js'
import {
  MCP_BOOT_GUARD_MESSAGE,
  MCP_ENTITLEMENTS_BOOT_GUARD_MESSAGE,
  startMcpServer,
} from '../stateleg-mcp-server.js'

/**
 * `entitlements` mode is the one that runs with no Postgres at all: auth,
 * health and watch list names all come from services. These cases pin that no
 * path in it reaches for `DATABASE_URL`.
 */

const saved = { ...process.env }
const fetchMock = vi.fn()
const TENANT = 'org:org_aaaaaaaaaaaa'
const LIST_A = '0b8a3a8e-6f43-4d5f-9b7e-1c2d3e4f5a6b'
const LIST_B = '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

beforeEach(() => {
  process.env = { ...saved }
  delete process.env.DATABASE_URL
  process.env.MCP_ENTITLEMENTS_MODE = 'entitlements'
  process.env.ENTITLEMENTS_API_URL = 'http://entitlements.test'
  process.env.ENTITLEMENTS_SERVICE_TOKEN = 't'.repeat(48)
  process.env.STATELEG_API_BASE = 'http://core.test'
  process.env.STATELEG_FEED_TOKEN = 'f'.repeat(48)
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  resetHealthProbeForTesting()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  process.env = { ...saved }
})

describe('watch list names from the core', () => {
  it('asks for the principal tenant and only the requested ids, with the feed token', async () => {
    fetchMock.mockResolvedValue(json({ [LIST_A]: 'Clients', [LIST_B]: 'Tax', other: 'x' }))
    const names = await listWatchlistLabels(TENANT, [LIST_A, LIST_B], 'user_testmember')
    expect([...names]).toEqual([
      [LIST_A, 'Clients'],
      [LIST_B, 'Tax'],
    ])
    const [url, init] = fetchMock.mock.calls[0]
    const u = new URL(String(url))
    expect(u.origin + u.pathname).toBe('http://core.test/api/follows/labels')
    expect(u.searchParams.get('tenant')).toBe(TENANT)
    expect(u.searchParams.get('ids')).toBe(`${LIST_A},${LIST_B}`)
    expect(init.headers['x-stateleg-feed-token']).toBe('f'.repeat(48))
  })

  it('accepts a { labels } envelope', async () => {
    fetchMock.mockResolvedValue(json({ labels: { [LIST_A]: 'Clients' } }))
    expect([...(await listWatchlistLabels(TENANT, [LIST_A], 'user_testmember'))]).toEqual([[LIST_A, 'Clients']])
  })

  it('makes no call without the feed token', async () => {
    delete process.env.STATELEG_FEED_TOKEN
    expect((await listWatchlistLabels(TENANT, [LIST_A], 'user_testmember')).size).toBe(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('throws on a non-2xx so the tool leaves names empty', async () => {
    fetchMock.mockResolvedValue(json({ error: 'nope' }, 404))
    await expect(listWatchlistLabels(TENANT, [LIST_A], 'user_testmember')).rejects.toThrow(/404/)
  })

  it('routes firmWatchlistNames to the core, never the database', async () => {
    fetchMock.mockResolvedValue(json({ [LIST_A]: 'Clients' }))
    const names = await firmWatchlistNames(TENANT, [LIST_A, 'not a group id!'], 'user_testmember')
    expect(names.get(LIST_A)).toBe('Clients')
    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get('ids')).toBe(LIST_A)
  })
})

describe('health probes the entitlements service', () => {
  it('is green when the service and its database answer', async () => {
    fetchMock.mockResolvedValue(json({ ok: true, db: 'ok' }))
    const snap = await mcpHealthSnapshot()
    expect(snap).toMatchObject({ status: 200, body: { ok: true, db: 'ok' } })
    expect(String(fetchMock.mock.calls[0][0])).toBe('http://entitlements.test/health')
  })

  it('reports unreachable when the service is down', async () => {
    process.env.MCP_HEALTH_DB_GRACE_MS = '0'
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'))
    const snap = await mcpHealthSnapshot()
    expect(snap).toMatchObject({ status: 503, body: { ok: false, db: 'unreachable' } })
  })
})

describe('boot guard', () => {
  it('boots with no DATABASE_URL when the service is configured', async () => {
    const started = await startMcpServer({ port: 0, path: '/mcp', handleSignals: false })
    await started.shutdown()
  })

  it('refuses to boot without the service', async () => {
    delete process.env.ENTITLEMENTS_SERVICE_TOKEN
    await expect(
      startMcpServer({ port: 0, path: '/mcp', handleSignals: false }),
    ).rejects.toThrow(MCP_ENTITLEMENTS_BOOT_GUARD_MESSAGE)
  })

  it('still needs DATABASE_URL in shadow mode', async () => {
    process.env.MCP_ENTITLEMENTS_MODE = 'shadow'
    await expect(
      startMcpServer({ port: 0, path: '/mcp', handleSignals: false }),
    ).rejects.toThrow(MCP_BOOT_GUARD_MESSAGE)
  })
})

describe('the served endpoint', () => {
  it('authenticates through the service', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      String(url).endsWith('/v1/mcp/authenticate')
        ? json({
            ok: false,
            code: 'unauthenticated',
            status: 401,
            body: { error: { code: 'unauthenticated', message: 'x' } },
          })
        : json({}),
    )
    const server = createServer(createStatelegMcpHandler({ path: '/mcp', port: 0 }))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    try {
      vi.unstubAllGlobals()
      const realFetch = globalThis.fetch
      vi.stubGlobal('fetch', (url: string | URL, init?: RequestInit) =>
        String(url).startsWith('http://127.0.0.1') ? realFetch(url, init) : fetchMock(url, init),
      )
      const res = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer sg_live_nope',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      expect(res.status).toBe(401)
      const message = (await res.json()).error.message as string
      expect(message).toContain('ops@naturalstateintel.com')
      expect(message).not.toBe('x')
      expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/v1/mcp/authenticate'))).toBe(
        true,
      )
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
