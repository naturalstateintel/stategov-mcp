import { createServer } from 'node:http'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearDbForTesting, setDbForTesting } from '../../server/db/client.js'
import { createTestDb } from '../../server/db/test-db.js'
import {
  createStatelegMcpHandler,
  resetHealthProbeForTesting,
} from '../stateleg-mcp-handler.js'
import {
  abandonChild,
  freePort,
  spawnMcpEntrypoint,
  waitForListening,
} from './mcp-process-harness.js'

import type { Server } from 'node:http'
import type { TestDb } from '../../server/db/test-db.js'
import type { Db } from '../../server/db/client.js'

/**
 * `GET /health` (story 1.7).
 *
 * The failure this route now exists to prevent: a process whose credential
 * store is gone refuses 100% of `POST /mcp` traffic, and a liveness-only health
 * check answers 200 for it forever — so the platform never restarts it and the
 * Connect page shows a green dot on a dead service. The counterweight is a
 * grace window: a DB blip must NOT restart the container, and a cold deploy
 * that beats its own database must not fail the healthcheck it is part of.
 */

let server: Server
let baseUrl: string
let db: TestDb

/** A store that cannot answer, injected exactly the way the existing
 *  fail-closed test injects one. */
const UNREACHABLE_DB = {
  select: () => {
    throw new Error('connection terminated unexpectedly')
  },
} as unknown as Db

beforeAll(async () => {
  server = createServer(createStatelegMcpHandler({ path: '/mcp', port: 0 }))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  baseUrl = `http://127.0.0.1:${address.port}`
  db = await createTestDb()
}, 30_000)

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  )
})

beforeEach(() => {
  setDbForTesting(db)
  // The probe cache, the in-flight dedupe, the degraded-since stamp and the
  // log damper are all module-level: without this a case inherits the previous
  // one's cached answer and asserts nothing.
  resetHealthProbeForTesting()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  clearDbForTesting()
  delete process.env.MCP_HEALTH_DB_GRACE_MS
  delete process.env.MCP_HEALTH_PROBE_TTL_MS
  vi.restoreAllMocks()
})

async function health(): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}/health`)
  return { status: res.status, body: await res.json() }
}

describe('health reports credential-store reachability', () => {
  it('answers 200 db:"ok" when the store answers', async () => {
    const res = await health()
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: true, db: 'ok' })
    expect(typeof res.body.server).toBe('string')
  }, 20_000)

  // Railway probes every 30s, the Docker HEALTHCHECK every 30s and the Connect
  // page polls on its own schedule. Uncached, the health route becomes its own
  // load source against the store it is reporting on.
  it('serves two probes inside the TTL from one database round trip', async () => {
    let selects = 0
    setDbForTesting(
      new Proxy(db as object, {
        get(target, prop, receiver) {
          if (prop === 'select') selects += 1
          return Reflect.get(target, prop, receiver)
        },
      }) as Db,
    )

    const first = await health()
    const second = await health()

    expect(selects).toBe(1)
    // Identical answers, not merely both-200: a cache that recomputed the body
    // would be a cache in name only.
    expect(second).toEqual(first)
  }, 20_000)

  // A blip is not an outage. Restarting the container on one dropped connection
  // would turn a two-second hiccup into a cold start.
  it('stays 200 while the store is unreachable inside the grace window', async () => {
    process.env.MCP_HEALTH_DB_GRACE_MS = '60000'
    setDbForTesting(UNREACHABLE_DB)

    const res = await health()
    expect(res.status).toBe(200)
    // Truthful in the BODY the whole time, so an operator sees the degradation
    // before the platform acts on it.
    expect(res.body).toEqual({ ok: true, db: 'unreachable', server: expect.any(String) })
  }, 20_000)

  // …but a store that STAYS unreachable is a service that has to be restarted,
  // and the only way to ask for that is to fail the healthcheck.
  it('fails with 503 once the store has been unreachable past the grace window', async () => {
    process.env.MCP_HEALTH_DB_GRACE_MS = '150'
    // Probe every time, so the second request re-evaluates rather than replaying
    // the cached answer from before the window elapsed.
    process.env.MCP_HEALTH_PROBE_TTL_MS = '0'
    setDbForTesting(UNREACHABLE_DB)

    // Inside the window first — this is what proves the window is real and not
    // a hair trigger that 503s on the first failed probe.
    expect((await health()).status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 200))

    const res = await health()
    expect(res.status).toBe(503)
    // Never a partial success shape: `ok` and the status always agree.
    expect(res.body).toEqual({ ok: false, db: 'unreachable', server: expect.any(String) })
  }, 20_000)

  // The window is measured from the START of the outage, not reset by each
  // probe — otherwise a service polled faster than the grace window never fails.
  it('clears the degraded window when the store comes back', async () => {
    process.env.MCP_HEALTH_DB_GRACE_MS = '100'
    process.env.MCP_HEALTH_PROBE_TTL_MS = '0'
    setDbForTesting(UNREACHABLE_DB)
    await health()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect((await health()).status).toBe(503)

    setDbForTesting(db)
    expect(await health()).toEqual({
      status: 200,
      body: { ok: true, db: 'ok', server: expect.any(String) },
    })

    // …and a NEW outage starts its own window rather than inheriting the old
    // one, which would 503 instantly on the next blip.
    setDbForTesting(UNREACHABLE_DB)
    expect((await health()).status).toBe(200)
  }, 20_000)

  // A store that HANGS is the case an unbounded probe gets wrong: the query is
  // capped only by connectionTimeoutMillis + statement_timeout (10s + 15s), and
  // every reader gives up long before that — the Docker HEALTHCHECK at 5s, the
  // Connect page at 6s. An answer nobody waits for is no answer at all.
  it('answers within its own deadline when the store hangs instead of failing', async () => {
    setDbForTesting({
      select: () => ({
        from: () => ({ limit: () => new Promise(() => {}) }),
      }),
    } as unknown as Db)

    const started = Date.now()
    const res = await health()
    const elapsed = Date.now() - started

    // Treated as unreachable, and quickly: a probe that cannot finish IS an
    // unreachable store from the caller's point of view.
    expect(res.body).toMatchObject({ db: 'unreachable' })
    expect(elapsed).toBeLessThan(5_000)
  }, 20_000)

  // A cache that outlives the grace window can only produce one outcome, and it
  // is the wrong one: a stale `false` keeps 503ing a store that already
  // recovered, so a healthy process is restarted for a fault it no longer has.
  it('never caches a probe for longer than the grace window', async () => {
    process.env.MCP_HEALTH_DB_GRACE_MS = '100'
    // Deliberately inverted: a TTL far longer than the window.
    process.env.MCP_HEALTH_PROBE_TTL_MS = '600000'
    setDbForTesting(UNREACHABLE_DB)
    expect((await health()).status).toBe(200)

    setDbForTesting(db)
    await new Promise((resolve) => setTimeout(resolve, 150))

    // Without the clamp this would still be replaying the cached failure.
    expect(await health()).toEqual({
      status: 200,
      body: { ok: true, db: 'ok', server: expect.any(String) },
    })
  }, 20_000)

  // Silence is how a mistuned window becomes undiagnosable: the operator sees
  // the variable set on the service and the behaviour unchanged.
  it('warns rather than silently ignoring a malformed grace window', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    process.env.MCP_HEALTH_DB_GRACE_MS = '5m'
    setDbForTesting(UNREACHABLE_DB)

    // Falls back to the default, so a blip still does not 503.
    expect((await health()).status).toBe(200)
    expect(warn).toHaveBeenCalled()
    expect(String(warn.mock.calls[0][0])).toContain('MCP_HEALTH_DB_GRACE_MS')
  }, 20_000)

  // The Connect page and the Docker HEALTHCHECK sit behind whatever caches
  // Railway puts in front of them. A cached 200 on a service the platform is
  // supposed to restart is the exact failure this route exists to prevent.
  it('marks the health answer uncacheable', async () => {
    const res = await fetch(`${baseUrl}/health`)
    expect(res.headers.get('cache-control')).toBe('no-store')
  }, 20_000)
})

/**
 * The real entrypoint, in a real process, with a `DATABASE_URL` that points at
 * nothing.
 *
 * This is the deploy-race case: the boot guard passes (the variable IS set), so
 * the process must come up and report itself degraded rather than crash. A
 * process that exited here would crash-loop against `restartPolicyType: ALWAYS`
 * and never recover on its own once the database came back.
 */
describe('the real entrypoint with an unreachable store', () => {
  it('stays up and reports db:"unreachable" instead of crash-looping', async () => {
    const port = await freePort()
    const child = spawnMcpEntrypoint({
      // Syntactically valid, reachable by nobody — port 1 refuses instantly.
      DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/nowhere',
      STATELEG_MCP_PORT: String(port),
      MCP_HEALTH_DB_GRACE_MS: '60000',
    })

    try {
      await waitForListening(child, port)
      const res = await fetch(`http://127.0.0.1:${port}/health`)
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ ok: true, db: 'unreachable' })
      // Still alive after answering — the whole point.
      expect(child.exitCode).toBeNull()
    } finally {
      abandonChild(child)
    }
  }, 60_000)
})
