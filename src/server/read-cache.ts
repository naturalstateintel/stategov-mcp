/**
 * Bounded read cache with in-flight coalescing for the substrate GET clients.
 *
 * Why: a Claude Desktop app (a menu bar ticker, a notification monitor) and a
 * long chat both poll the same hot endpoints over and over. Two identical reads
 * that overlap share ONE upstream request, and a read repeated inside a short
 * TTL is answered from memory instead of hitting the Railway services again.
 *
 * Rules this module keeps:
 *   - Only successful reads are stored. A rejected load is evicted at once, so
 *     the next caller retries fresh and an error is never replayed.
 *   - Abort is per caller. When callers share an upstream read and one of them
 *     aborts, that caller rejects at once with its own signal's reason while the
 *     shared read carries on for the others. The upstream read is aborted only
 *     when every caller that joined it has aborted.
 *   - The key is the whole isolation boundary. A tenant-scoped read MUST put the
 *     server-resolved tenant key in its key (see `readCacheKey`), so two tenants
 *     can never share an entry.
 *   - Values are shared between callers. Cache immutable values only (the
 *     clients below cache the response TEXT and parse it per caller, so no
 *     caller can mutate another caller's result).
 *
 * Activation: `MCP_READ_CACHE_MS` sets the public TTL in milliseconds. The firm
 * TTL is the smaller of that and `DEFAULT_FIRM_READ_CACHE_MS`, so firm data is
 * never held longer than the firm default. `0` (or a value that is not a
 * positive number) turns caching off. Unset means the defaults, EXCEPT under
 * Vitest, where unset means off, so a suite that stubs `fetch` with different
 * answers across sequential calls never reads a stale one.
 *
 * Dependency-free on purpose: it is bundled into the standalone MCP binary and
 * imported by the substrate clients.
 */

export const DEFAULT_PUBLIC_READ_CACHE_MS = 30_000
export const DEFAULT_FIRM_READ_CACHE_MS = 15_000
export const READ_CACHE_ENV = 'MCP_READ_CACHE_MS'

export type ReadCacheKind = 'public' | 'firm'

/** The TTL a read of this kind gets right now. Read per call so tests and ops can flip it. */
export function readCacheTtlMs(kind: ReadCacheKind): number {
  const raw = process.env[READ_CACHE_ENV]?.trim()
  if (raw === undefined || raw === '') {
    if (process.env.VITEST) return 0
    return kind === 'firm' ? DEFAULT_FIRM_READ_CACHE_MS : DEFAULT_PUBLIC_READ_CACHE_MS
  }
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 0
  const ms = Math.floor(n)
  return kind === 'firm' ? Math.min(ms, DEFAULT_FIRM_READ_CACHE_MS) : ms
}

export interface ReadCacheOptions<T> {
  /** Most stored entries. The least recently used entry is evicted past it. */
  maxEntries: number
  /** Most stored weight (see `weigh`). Unbounded when omitted. */
  maxWeight?: number
  /** Weight of one value, e.g. its length in characters. Defaults to 1. */
  weigh?: (value: T) => number
  /** Clock, for tests. */
  now?: () => number
}

export interface ReadCacheCounters {
  hits: number
  misses: number
  coalesced: number
  evictions: number
  failures: number
}

export interface ReadCacheSnapshot extends ReadCacheCounters {
  entries: number
  inflight: number
  weight: number
}

interface Stored<T> {
  value: T
  expiresAt: number
  weight: number
}

interface InFlight<T> {
  promise: Promise<T>
  controller: AbortController
  waiters: number
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError')
}

export class ReadCache<T> {
  private readonly stored = new Map<string, Stored<T>>()
  private readonly inflight = new Map<string, InFlight<T>>()
  private weight = 0
  private counters: ReadCacheCounters = { hits: 0, misses: 0, coalesced: 0, evictions: 0, failures: 0 }
  private readonly maxEntries: number
  private readonly maxWeight: number
  private readonly weigh: (value: T) => number
  private readonly now: () => number

  constructor(options: ReadCacheOptions<T>) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries))
    this.maxWeight = options.maxWeight ?? Number.POSITIVE_INFINITY
    this.weigh = options.weigh ?? (() => 1)
    this.now = options.now ?? Date.now
  }

  /**
   * Read `key` through the cache. `load` receives the signal the UPSTREAM read
   * must honour: it aborts only when every joined caller has aborted. `signal`
   * is this caller's own; aborting it rejects this caller only.
   *
   * `ttlMs <= 0` bypasses the cache entirely: no lookup, no coalescing, and
   * `load` gets the caller's own signal, exactly as an uncached call would.
   */
  read(key: string, ttlMs: number, load: (signal: AbortSignal | undefined) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!(ttlMs > 0)) return load(signal)
    if (signal?.aborted) return Promise.reject(abortReason(signal))

    const hit = this.stored.get(key)
    if (hit) {
      if (hit.expiresAt > this.now()) {
        // Refresh recency for LRU order.
        this.stored.delete(key)
        this.stored.set(key, hit)
        this.counters.hits++
        return Promise.resolve(hit.value)
      }
      this.drop(key)
    }

    let flight = this.inflight.get(key)
    if (flight) {
      this.counters.coalesced++
    } else {
      this.counters.misses++
      flight = this.start(key, ttlMs, load)
    }
    return this.join(key, flight, signal)
  }

  private start(key: string, ttlMs: number, load: (signal: AbortSignal | undefined) => Promise<T>): InFlight<T> {
    const controller = new AbortController()
    const flight: InFlight<T> = { promise: undefined as unknown as Promise<T>, controller, waiters: 0 }
    flight.promise = (async () => {
      // Bound every shared upstream read even when a caller supplies no signal,
      // so a hung socket cannot pin one key for undici's 300s default timeout.
      const upstreamSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(DEFAULT_UPSTREAM_TIMEOUT_MS)])
      try {
        const value = await load(upstreamSignal)
        if (this.inflight.get(key) === flight) {
          this.inflight.delete(key)
          this.store(key, value, ttlMs)
        }
        return value
      } catch (err) {
        this.counters.failures++
        if (this.inflight.get(key) === flight) this.inflight.delete(key)
        throw err
      }
    })()
    // Every joiner attaches its own handlers; this keeps a flight whose joiners
    // all walked away from surfacing as an unhandled rejection.
    flight.promise.catch(() => {})
    this.inflight.set(key, flight)
    return flight
  }

  private join(key: string, flight: InFlight<T>, signal?: AbortSignal): Promise<T> {
    flight.waiters++
    if (!signal) {
      // A caller with no signal never aborts, so the flight always runs to the end.
      return flight.promise
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const onAbort = () => {
        if (settled) return
        settled = true
        flight.waiters--
        if (flight.waiters <= 0) {
          // Nobody is left waiting: stop the upstream read and forget the
          // flight now, so a caller arriving next starts a fresh one.
          if (this.inflight.get(key) === flight) this.inflight.delete(key)
          flight.controller.abort(abortReason(signal))
        }
        reject(abortReason(signal))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      flight.promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          if (settled) return
          settled = true
          resolve(value)
        },
        (err: unknown) => {
          signal.removeEventListener('abort', onAbort)
          if (settled) return
          settled = true
          reject(err)
        },
      )
    })
  }

  private store(key: string, value: T, ttlMs: number): void {
    const weight = Math.max(0, this.weigh(value))
    if (weight > this.maxWeight) return
    this.drop(key)
    this.stored.set(key, { value, expiresAt: this.now() + ttlMs, weight })
    this.weight += weight
    this.evict()
  }

  private evict(): void {
    const now = this.now()
    for (const [key, entry] of this.stored) {
      if (entry.expiresAt <= now) this.drop(key, true)
    }
    while (this.stored.size > this.maxEntries || this.weight > this.maxWeight) {
      const oldest = this.stored.keys().next()
      if (oldest.done) break
      this.drop(oldest.value, true)
    }
  }

  private drop(key: string, counted = false): void {
    const entry = this.stored.get(key)
    if (!entry) return
    this.stored.delete(key)
    this.weight -= entry.weight
    if (counted) this.counters.evictions++
  }

  clear(): void {
    this.stored.clear()
    for (const flight of this.inflight.values()) flight.controller.abort()
    this.inflight.clear()
    this.weight = 0
    this.counters = { hits: 0, misses: 0, coalesced: 0, evictions: 0, failures: 0 }
  }

  stats(): ReadCacheSnapshot {
    return { ...this.counters, entries: this.stored.size, inflight: this.inflight.size, weight: this.weight }
  }
}

/**
 * A cache key from its parts. JSON encoding keeps part boundaries unambiguous,
 * so `('a:b', 'c')` and `('a', 'b:c')` can never collide.
 */
export function readCacheKey(...parts: ReadonlyArray<string | number | boolean | null | undefined>): string {
  return JSON.stringify(parts.map((p) => (p === undefined ? null : p)))
}

/* ── The two process caches the substrate clients share ───────────────────── */

/** Hard ceiling for one shared upstream read when no caller aborts first. */
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000

/** Public substrate reads (platform-api, media-api): no tenant in play. */
const PUBLIC_CACHE = new ReadCache<string>({
  maxEntries: 500,
  // UTF-16 code units: 32M chars is at most 64 MiB in memory.
  maxWeight: 32 * 1024 * 1024,
  weigh: (text) => text.length,
})

/** Firm-scoped reads (the change feed, watch list names). Keys always carry the tenant. */
const FIRM_CACHE = new ReadCache<string>({
  maxEntries: 500,
  // UTF-16 code units: 8M chars is at most 16 MiB in memory.
  maxWeight: 8 * 1024 * 1024,
  weigh: (text) => text.length,
})

function cacheFor(kind: ReadCacheKind): ReadCache<string> {
  return kind === 'firm' ? FIRM_CACHE : PUBLIC_CACHE
}

/**
 * Read a JSON GET through the cache of `kind`.
 *
 * `fetchOk` makes the request with the signal it is given and returns the
 * Response only when it is OK (it throws otherwise, with the caller's own
 * message). With caching off this is exactly `(await fetchOk(signal)).json()`.
 * With caching on, the response TEXT is validated as JSON before storing and
 * parsed per caller, so corrupt 200 bodies are never cached and every caller
 * gets its own object.
 */
export async function cachedJsonRead<T>(
  kind: ReadCacheKind,
  key: string,
  fetchOk: (signal: AbortSignal | undefined) => Promise<Response>,
  signal?: AbortSignal,
): Promise<T> {
  const ttl = readCacheTtlMs(kind)
  if (ttl <= 0) return (await (await fetchOk(signal)).json()) as T
  const text = await cacheFor(kind).read(
    key,
    ttl,
    async (s) => {
      const raw = await (await fetchOk(s)).text()
      // Validate before caching so a corrupt 200 (e.g. proxy HTML error page)
      // fails this read and is never replayed to subsequent callers.
      JSON.parse(raw)
      return raw
    },
    signal,
  )
  return JSON.parse(text) as T
}

/** Test seam: forget every entry, flight and counter in both process caches. */
export function resetReadCacheForTesting(): void {
  PUBLIC_CACHE.clear()
  FIRM_CACHE.clear()
}

/** Counters and sizes for both process caches (for health checks and tests). */
export function readCacheStats(): { public: ReadCacheSnapshot; firm: ReadCacheSnapshot; ttl_ms: Record<ReadCacheKind, number> } {
  return {
    public: PUBLIC_CACHE.stats(),
    firm: FIRM_CACHE.stats(),
    ttl_ms: { public: readCacheTtlMs('public'), firm: readCacheTtlMs('firm') },
  }
}
