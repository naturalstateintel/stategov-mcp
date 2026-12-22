// TEST DATA. Every id, name and record below is invented for these tests.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_FIRM_READ_CACHE_MS,
  DEFAULT_PUBLIC_READ_CACHE_MS,
  ReadCache,
  readCacheKey,
  readCacheStats,
  readCacheTtlMs,
  resetReadCacheForTesting,
} from '../read-cache'
import { listBills } from '../stateleg-api'
import { getHearingTranscript, listMediaHearings } from '../stateleg-media-api'
import { listFirmChanges } from '../stateleg-firm-feed'
import { listWatchlistLabels } from '../stateleg-follows-labels'

/** A promise and the hands that settle it. */
function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

describe('readCacheTtlMs', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('is off under Vitest when MCP_READ_CACHE_MS is unset', () => {
    vi.stubEnv('MCP_READ_CACHE_MS', '')
    expect(process.env.VITEST).toBeTruthy()
    expect(readCacheTtlMs('public')).toBe(0)
    expect(readCacheTtlMs('firm')).toBe(0)
  })

  it('uses the defaults outside Vitest', () => {
    vi.stubEnv('MCP_READ_CACHE_MS', '')
    vi.stubEnv('VITEST', '')
    expect(readCacheTtlMs('public')).toBe(DEFAULT_PUBLIC_READ_CACHE_MS)
    expect(readCacheTtlMs('firm')).toBe(DEFAULT_FIRM_READ_CACHE_MS)
    expect(DEFAULT_PUBLIC_READ_CACHE_MS).toBe(30_000)
    expect(DEFAULT_FIRM_READ_CACHE_MS).toBe(15_000)
  })

  it('takes an explicit value, and never holds firm data past the firm default', () => {
    vi.stubEnv('MCP_READ_CACHE_MS', '60000')
    expect(readCacheTtlMs('public')).toBe(60_000)
    expect(readCacheTtlMs('firm')).toBe(15_000)
    vi.stubEnv('MCP_READ_CACHE_MS', '5000')
    expect(readCacheTtlMs('public')).toBe(5_000)
    expect(readCacheTtlMs('firm')).toBe(5_000)
  })

  it('turns off at 0, and on anything that is not a positive number, in prod too', () => {
    vi.stubEnv('VITEST', '')
    for (const raw of ['0', '-5', 'soon', 'NaN']) {
      vi.stubEnv('MCP_READ_CACHE_MS', raw)
      expect(readCacheTtlMs('public'), raw).toBe(0)
      expect(readCacheTtlMs('firm'), raw).toBe(0)
    }
  })
})

describe('readCacheKey', () => {
  it('keeps part boundaries, so different splits never collide', () => {
    expect(readCacheKey('a:b', 'c')).not.toBe(readCacheKey('a', 'b:c'))
    expect(readCacheKey('tenant-a', '/x')).not.toBe(readCacheKey('tenant-b', '/x'))
  })
})

describe('ReadCache', () => {
  it('serves a fresh hit and reloads after the TTL', async () => {
    let now = 1_000
    const cache = new ReadCache<string>({ maxEntries: 10, now: () => now })
    const load = vi.fn(async () => `v${load.mock.calls.length}`)
    expect(await cache.read('k', 100, load)).toBe('v1')
    now += 99
    expect(await cache.read('k', 100, load)).toBe('v1')
    now += 1
    expect(await cache.read('k', 100, load)).toBe('v2')
    expect(load).toHaveBeenCalledTimes(2)
    expect(cache.stats()).toMatchObject({ hits: 1, misses: 2 })
  })

  it('bypasses everything at TTL 0 and hands the load the caller signal', async () => {
    const cache = new ReadCache<string>({ maxEntries: 10 })
    const ac = new AbortController()
    const load = vi.fn(async (s: AbortSignal | undefined) => {
      expect(s).toBe(ac.signal)
      return 'v'
    })
    await Promise.all([cache.read('k', 0, load, ac.signal), cache.read('k', 0, load, ac.signal)])
    expect(load).toHaveBeenCalledTimes(2)
    expect(cache.stats().entries).toBe(0)
  })

  it('coalesces concurrent identical reads into one load', async () => {
    const cache = new ReadCache<string>({ maxEntries: 10 })
    const d = deferred<string>()
    const load = vi.fn(() => d.promise)
    const a = cache.read('k', 1_000, load)
    const b = cache.read('k', 1_000, load)
    const c = cache.read('other', 1_000, async () => 'other')
    d.resolve('shared')
    expect(await Promise.all([a, b, c])).toEqual(['shared', 'shared', 'other'])
    expect(load).toHaveBeenCalledTimes(1)
    expect(cache.stats()).toMatchObject({ coalesced: 1, misses: 2, inflight: 0, entries: 2 })
  })

  it('rejects only the caller that aborted, and the shared read carries on for the rest', async () => {
    const cache = new ReadCache<string>({ maxEntries: 10 })
    const d = deferred<string>()
    let upstream: AbortSignal | undefined
    const load = vi.fn((s: AbortSignal | undefined) => {
      upstream = s
      return d.promise
    })
    const callerA = new AbortController()
    const callerB = new AbortController()
    const a = cache.read('k', 1_000, load, callerA.signal)
    const b = cache.read('k', 1_000, load, callerB.signal)
    const aSettled = a.then(
      () => 'resolved',
      (e: unknown) => (e as { name?: string }).name,
    )

    callerA.abort()
    // A rejects at once, before the upstream read settles.
    expect(await aSettled).toBe('AbortError')
    expect(upstream?.aborted).toBe(false)

    d.resolve('for-b')
    expect(await b).toBe('for-b')
    expect(load).toHaveBeenCalledTimes(1)
    // B's success is stored; A's abort did not poison it.
    expect(await cache.read('k', 1_000, load)).toBe('for-b')
    expect(load).toHaveBeenCalledTimes(1)
  })

  it("rejects with the caller's own reason (a timeout stays a TimeoutError)", async () => {
    const cache = new ReadCache<string>({ maxEntries: 10 })
    const d = deferred<string>()
    const keepAlive = cache.read('k', 1_000, () => d.promise)
    const timed = cache.read('k', 1_000, () => d.promise, AbortSignal.timeout(5))
    await expect(timed).rejects.toMatchObject({ name: 'TimeoutError' })
    d.resolve('late')
    expect(await keepAlive).toBe('late')
  })

  it('aborts the upstream read only when every joined caller has aborted, then starts fresh', async () => {
    const cache = new ReadCache<string>({ maxEntries: 10 })
    let upstream: AbortSignal | undefined
    const first = vi.fn(
      (s: AbortSignal | undefined) =>
        new Promise<string>((_res, rej) => {
          upstream = s
          s?.addEventListener('abort', () => rej(s.reason))
        }),
    )
    const callerA = new AbortController()
    const callerB = new AbortController()
    const a = cache.read('k', 1_000, first, callerA.signal)
    const b = cache.read('k', 1_000, first, callerB.signal)
    callerA.abort()
    await expect(a).rejects.toMatchObject({ name: 'AbortError' })
    expect(upstream?.aborted).toBe(false)
    callerB.abort()
    await expect(b).rejects.toMatchObject({ name: 'AbortError' })
    expect(upstream?.aborted).toBe(true)

    // The abandoned flight is gone: the next caller gets its own read.
    const second = vi.fn(async () => 'fresh')
    expect(await cache.read('k', 1_000, second)).toBe('fresh')
    expect(second).toHaveBeenCalledTimes(1)
    await flush()
    expect(cache.stats().inflight).toBe(0)
  })

  it('a caller with no signal keeps the shared read alive', async () => {
    const cache = new ReadCache<string>({ maxEntries: 10 })
    const d = deferred<string>()
    let upstream: AbortSignal | undefined
    const load = (s: AbortSignal | undefined) => {
      upstream = s
      return d.promise
    }
    const caller = new AbortController()
    const a = cache.read('k', 1_000, load, caller.signal)
    const b = cache.read('k', 1_000, load)
    caller.abort()
    await expect(a).rejects.toMatchObject({ name: 'AbortError' })
    expect(upstream?.aborted).toBe(false)
    d.resolve('kept')
    expect(await b).toBe('kept')
  })

  it('refuses at once when the caller signal is already aborted, without loading', async () => {
    const cache = new ReadCache<string>({ maxEntries: 10 })
    const load = vi.fn(async () => 'v')
    await expect(cache.read('k', 1_000, load, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
    expect(load).not.toHaveBeenCalled()
  })

  it('never caches a failure: every joiner sees it, and the next read retries', async () => {
    const cache = new ReadCache<string>({ maxEntries: 10 })
    const d = deferred<string>()
    const failing = vi.fn(() => d.promise)
    const a = cache.read('k', 1_000, failing)
    const b = cache.read('k', 1_000, failing)
    d.reject(new Error('upstream 503'))
    await expect(a).rejects.toThrow('upstream 503')
    await expect(b).rejects.toThrow('upstream 503')
    expect(failing).toHaveBeenCalledTimes(1)
    expect(cache.stats()).toMatchObject({ entries: 0, inflight: 0, failures: 1 })

    const ok = vi.fn(async () => 'recovered')
    expect(await cache.read('k', 1_000, ok)).toBe('recovered')
    expect(ok).toHaveBeenCalledTimes(1)
  })

  it('evicts the least recently used entry past maxEntries', async () => {
    const cache = new ReadCache<string>({ maxEntries: 2 })
    await cache.read('a', 1_000, async () => 'a')
    await cache.read('b', 1_000, async () => 'b')
    // Touch `a`, so `b` is the least recently used.
    await cache.read('a', 1_000, async () => 'a2')
    await cache.read('c', 1_000, async () => 'c')
    expect(cache.stats()).toMatchObject({ entries: 2, evictions: 1 })
    expect(await cache.read('a', 1_000, async () => 'a-reloaded')).toBe('a')
    expect(await cache.read('b', 1_000, async () => 'b-reloaded')).toBe('b-reloaded')
  })

  it('keeps stored weight under maxWeight, and skips a value bigger than the whole budget', async () => {
    const cache = new ReadCache<string>({ maxEntries: 100, maxWeight: 10, weigh: (v) => v.length })
    await cache.read('a', 1_000, async () => 'aaaaaa')
    await cache.read('b', 1_000, async () => 'bbbbbb')
    expect(cache.stats()).toMatchObject({ entries: 1, weight: 6 })
    expect(await cache.read('huge', 1_000, async () => 'x'.repeat(11))).toBe('x'.repeat(11))
    expect(cache.stats().entries).toBe(1)
  })
})

/* ── Wiring into the substrate clients ─────────────────────────────────────── */

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const TENANT_A = 'org:org_aaaaaaaaaaaa'
const TENANT_B = 'org:org_bbbbbbbbbbbb'

function feedFor(tenant: string) {
  return {
    watching: { bills: 1, committees: 0, topics: 0, hearings: 0, total: 1 },
    events: [
      {
        id: `evt-${tenant.slice(0, 4)}`,
        seq: 1,
        event_type: 'status_changed',
        bill: null,
        committee: null,
        watchlist_id: null,
        payload: { owner: tenant },
        created_at: '2027-01-01T00:00:00Z',
        source_links: { arkleg_bill_url: null, document_url: null, platform_bill_api: null },
      },
    ],
    next_cursor: null,
    has_more: false,
  }
}

describe('substrate clients through the read cache', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    resetReadCacheForTesting()
    vi.stubEnv('MCP_READ_CACHE_MS', '60000')
    vi.stubEnv('STATELEG_API_BASE', 'https://platform.test')
    vi.stubEnv('STATELEG_MEDIA_API_BASE', 'https://media.test')
    vi.stubEnv('STATELEG_FEED_TOKEN', 'f'.repeat(48))
    fetchMock = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input))
      const tenant = /\/api\/tenants\/([^/]+)\/changes/.exec(url.pathname)?.[1]
      if (tenant) return jsonResponse(feedFor(decodeURIComponent(tenant)))
      if (url.pathname === '/api/follows/labels') {
        const t = url.searchParams.get('tenant') ?? ''
        const ids = (url.searchParams.get('ids') ?? '').split(',')
        return jsonResponse({ labels: Object.fromEntries(ids.map((id) => [id, `${t}:${id}`])) })
      }
      if (url.pathname === '/api/bills') return jsonResponse({ total: 1, limit: 50, offset: 0, bills: [{ bill_id: 'HB1' }] })
      if (url.pathname === '/api/modules/media/hearings') return jsonResponse({ total: 0, hearings: [] })
      if (url.pathname.endsWith('/transcript')) return jsonResponse({ hearing_id: 'h-1', segments: [{ idx: 0, start_ms: 0, end_ms: 1, text: 'x' }] })
      return jsonResponse({ detail: 'not found' }, 404)
    })
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    resetReadCacheForTesting()
  })

  it('a repeated public read is one upstream call, and each caller gets its own object', async () => {
    const first = await listBills({ q: 'roads' })
    first.bills.push({ bill_id: 'MUTATED' } as never)
    const second = await listBills({ q: 'roads' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(second.bills.map((b) => b.bill_id)).toEqual(['HB1'])
    // A different query is a different entry.
    await listBills({ q: 'schools' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(readCacheStats().public).toMatchObject({ hits: 1, misses: 2 })
  })

  it('does not cache with the Vitest default (MCP_READ_CACHE_MS unset)', async () => {
    vi.stubEnv('MCP_READ_CACHE_MS', '')
    await listBills({ q: 'roads' })
    await listBills({ q: 'roads' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('coalesces concurrent media reads and keeps the transcript speaker fold per caller', async () => {
    const [a, b] = await Promise.all([getHearingTranscript('h-1'), getHearingTranscript('h-1')])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(a).not.toBe(b)
    expect(a.segments).toEqual(b.segments)
    await Promise.all([listMediaHearings({ limit: 5 }), listMediaHearings({ limit: 5 })])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('never shares a firm feed entry between tenants', async () => {
    const a1 = await listFirmChanges(TENANT_A, { limit: 20 }, undefined, 'user_testmember')
    const b1 = await listFirmChanges(TENANT_B, { limit: 20 }, undefined, 'user_testmember')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(a1.events[0].payload.owner).toBe(TENANT_A)
    expect(b1.events[0].payload.owner).toBe(TENANT_B)

    // Reauthorize even an identical repeat after a possible scope change.
    const a2 = await listFirmChanges(TENANT_A, { limit: 20 }, undefined, 'user_testmember')
    const b2 = await listFirmChanges(TENANT_B, { limit: 20 }, undefined, 'user_testmember')
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(a2.events[0].payload.owner).toBe(TENANT_A)
    expect(b2.events[0].payload.owner).toBe(TENANT_B)

    // Any change to the query is a separate entry too.
    await listFirmChanges(TENANT_A, { limit: 20, since: '2027-01-01' }, undefined, 'user_testmember')
    expect(fetchMock).toHaveBeenCalledTimes(5)
    expect(readCacheStats().firm).toMatchObject({ entries: 0, hits: 0 })
  })

  it('never shares watch list names between tenants, and reauthorizes every call', async () => {
    const a = await listWatchlistLabels(TENANT_A, ['l-2', 'l-1'], 'user_testmember')
    const b = await listWatchlistLabels(TENANT_B, ['l-1', 'l-2'], 'user_testmember')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(a.get('l-1')).toBe(`${TENANT_A}:l-1`)
    expect(b.get('l-1')).toBe(`${TENANT_B}:l-1`)
    const again = await listWatchlistLabels(TENANT_A, ['l-1', 'l-2'], 'user_testmember')
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(again.get('l-2')).toBe(`${TENANT_A}:l-2`)
  })

  it('never caches a failed firm read', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'down' }, 503))
    await expect(listFirmChanges(TENANT_A, {}, undefined, 'user_testmember')).rejects.toThrow(/503/)
    const ok = await listFirmChanges(TENANT_A, {}, undefined, 'user_testmember')
    expect(ok.events[0].payload.owner).toBe(TENANT_A)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('a caller abort on a coalesced public read leaves the other caller its answer', async () => {
    const gate = deferred<void>()
    fetchMock.mockImplementationOnce(async (_input: string | URL, init: RequestInit = {}) => {
      await gate.promise
      expect(init.signal?.aborted).toBe(false)
      return jsonResponse({ total: 1, limit: 50, offset: 0, bills: [{ bill_id: 'HB9' }] })
    })
    const caller = new AbortController()
    const a = listBills({ q: 'x' }, caller.signal)
    const b = listBills({ q: 'x' })
    caller.abort()
    await expect(a).rejects.toMatchObject({ name: 'AbortError' })
    gate.resolve()
    expect((await b).bills[0].bill_id).toBe('HB9')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('never caches a corrupt non-JSON 200 body', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>bad gateway</html>', { status: 200, headers: { 'content-type': 'text/html' } }))
    await expect(listBills({ q: 'corrupt' })).rejects.toThrow()
    const ok = await listBills({ q: 'corrupt' })
    expect(ok.bills.map((b) => b.bill_id)).toEqual(['HB1'])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('resetReadCacheForTesting forgets entries and counters', async () => {
    await listBills({ q: 'roads' })
    expect(readCacheStats().public.entries).toBe(1)
    resetReadCacheForTesting()
    expect(readCacheStats().public).toMatchObject({ entries: 0, hits: 0, misses: 0 })
    await listBills({ q: 'roads' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
