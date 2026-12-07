import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'

import { clearDbForTesting, setDbForTesting } from '../../server/db/client.js'
import { mcpCredentials, mcpRateWindows, mcpSubscriptions } from '../../server/db/schema.js'
import { createTestDb } from '../../server/db/test-db.js'
import { issueCredential } from '../../server/mcp-commerce/credentials.js'
import { resetHealthProbeForTesting } from '../stateleg-mcp-handler.js'
import { startMcpServer } from '../stateleg-mcp-server.js'
import {
  abandonChild,
  freePort,
  spawnMcpEntrypoint,
  waitForExit,
  waitForListening,
} from './mcp-process-harness.js'

import type { TestDb } from '../../server/db/test-db.js'
import type { StartedMcpServer } from '../stateleg-mcp-server.js'

/**
 * Reboot persistence, demonstrated rather than asserted (epic 1, story 1.7).
 *
 * WHAT THIS PROVES AND WHAT IT DOES NOT. CI has no Postgres and pglite is
 * in-process, so this cannot reboot a host. It does the next thing down, which
 * is the thing the published guarantee actually claims: the REAL server module
 * the entrypoint calls, the REAL handler, real HTTP over a real socket on a
 * FIXED port, a genuine listener teardown between boots, and one durable store
 * that outlives both. Every assertion after the restart is that the commercial
 * state came from Postgres and not from the first boot.
 *
 * Be precise about the limit, because the gap is where a regression would hide:
 * both boots share one node process, so MODULE-LEVEL state survives this
 * "restart" when it would not survive a real one. That is why `boot()` clears
 * the health probe cache by hand below. A daily counter re-implemented as an
 * in-memory Map would therefore still pass this file while resetting on every
 * production redeploy; what keeps that honest is the architectural rule that
 * commercial state is Postgres (AD-3) and the static import guard in
 * `src/server/mcp-commerce/__tests__/rate-limit.test.ts`, not this test.
 *
 * A true host-reboot drill against the live Railway service is ops work and is
 * deliberately out of scope: this branch does not deploy.
 *
 * The port is FIXED rather than ephemeral on purpose. Booting twice on the same
 * port is what proves the first listener actually released it; with port 0 the
 * second boot would succeed no matter how badly the first one leaked.
 */

let db: TestDb
let port: number
const originalEnv = { ...process.env }

const MCP_ACCEPT = 'application/json, text/event-stream'

beforeAll(async () => {
  // ONE store for the whole file. `createTestDb()` returns a FRESH pglite per
  // call, so calling it per boot would fake the restart: every "durable" row
  // would be re-created rather than survive.
  db = await createTestDb()
  setDbForTesting(db)
  port = await freePort()

  // The boot guard only checks that the variable is SET; the injected pglite
  // handle is what the code actually reads.
  process.env.DATABASE_URL = 'postgres://restart-test/not-dialled'
  // Hermetic by construction, same posture as the handler suite: an admitted
  // call fails at a dead substrate, and that failure is the positive proof the
  // call was admitted rather than refused.
  process.env.STATELEG_API_BASE = 'http://127.0.0.1:1'
  process.env.STATELEG_MEDIA_API_BASE = 'http://127.0.0.1:1'
  // Small enough to reach in two calls instead of 250.
  process.env.MCP_FREE_DAILY_CALL_CAP = '2'
}, 30_000)

afterAll(() => {
  clearDbForTesting()
  process.env = { ...originalEnv }
})

/** Boot the real server module the entrypoint calls. Signal handlers are off:
 *  a suite that installed process-wide SIGINT handling would have the runner's
 *  own Ctrl-C torn down through this module. The SIGTERM path is exercised in a
 *  real child process below instead. */
async function boot(): Promise<StartedMcpServer> {
  // A cold process has no cached health probe; a second boot in the SAME
  // process would inherit one, which would let a stale answer stand in for a
  // real post-restart probe.
  resetHealthProbeForTesting()
  return await startMcpServer({ port, path: '/mcp', handleSignals: false })
}

function rpc(method: string, params?: Record<string, unknown>) {
  return { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }
}

async function post(
  body: unknown,
  token: string,
): Promise<{ status: number; text: string }> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: MCP_ACCEPT,
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  })
  return { status: res.status, text: await res.text() }
}

function frame(text: string): any {
  const line = text.split('\n').find((l) => l.startsWith('data:'))
  if (!line) throw new Error(`no SSE data frame in response body: ${text}`)
  return JSON.parse(line.slice('data:'.length))
}

function toolResult(text: string): { isError?: boolean; body: any } {
  const result = frame(text).result
  if (!result?.content?.[0]?.text) {
    throw new Error(`no tool-result content in frame: ${JSON.stringify(frame(text))}`)
  }
  return { isError: result.isError, body: JSON.parse(result.content[0].text) }
}

async function seedCredential(tier: string): Promise<{ token: string; credentialId: string }> {
  const subscriptionId = randomUUID()
  await db.insert(mcpSubscriptions).values({
    id: subscriptionId,
    email: `ops+${subscriptionId}@example.com`,
    tier,
    status: 'active',
  })
  const issued = await issueCredential({ subscriptionId })
  return { token: issued.token, credentialId: issued.credentialId }
}

/** SUM across windows: a run straddling UTC midnight splits its calls across
 *  two rows, and a single-day read would under-count. */
async function windowCount(credentialId: string): Promise<number> {
  const rows = await db
    .select({ callCount: mcpRateWindows.callCount })
    .from(mcpRateWindows)
    .where(eq(mcpRateWindows.credentialId, credentialId))
  return rows.reduce((total, row) => total + row.callCount, 0)
}

describe('the service survives a restart', () => {
  it('resumes credentials, revocations and daily counters after a full stop and start', async () => {
    // ── boot 1 ───────────────────────────────────────────────────────────────
    let running = await boot()
    expect(running.port).toBe(port)

    // Everything from here is inside try/finally: an assertion failing before
    // the deliberate shutdown would otherwise leak the FIXED port, and the next
    // test in the file would fail with EADDRINUSE instead of the real reason.
    try {
      const builder = await seedCredential('builder')
      const free = await seedCredential('free')
      const doomed = await seedCredential('builder')

      // Real authenticated traffic before the restart, so the state under test
      // is state the running service actually produced.
      expect((await post(rpc('tools/list'), builder.token)).status).toBe(200)
      await post(rpc('tools/call', { name: 'get_bill', arguments: { bill_id: 'b1' } }), free.token)
      await post(rpc('tools/call', { name: 'get_bill', arguments: { bill_id: 'b2' } }), free.token)
      expect(await windowCount(free.credentialId)).toBe(2)

      // Revoked WHILE the first process is running, so the restart has to carry
      // a revocation forward rather than merely fail to invent one.
      await db
        .update(mcpCredentials)
        .set({ revokedAt: new Date() })
        .where(eq(mcpCredentials.id, doomed.credentialId))

      // ── stop ───────────────────────────────────────────────────────────────
      await running.shutdown()

      // The listener is genuinely gone: nothing answers, and it is not merely
      // refusing requests while still holding the port.
      await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow()

      // ── boot 2, identical env, no human intervention ───────────────────────
      // If the port had leaked this throws EADDRINUSE, which is the second half
      // of the teardown proof.
      running = await boot()
      expect(running.port).toBe(port)

      // Serving again on its own.
      const healthRes = await fetch(`http://127.0.0.1:${port}/health`)
      expect(healthRes.status).toBe(200)
      expect(await healthRes.json()).toMatchObject({ ok: true, db: 'ok' })

      // The same credential still authenticates — nothing was re-issued.
      const listed = await post(rpc('tools/list'), builder.token)
      expect(listed.status).toBe(200)
      expect(listed.text).toContain('search_bills')

      // The daily counter RESUMED at 2 rather than resetting: the third call of
      // the day is refused, exactly as it would have been without the restart.
      const capped = await post(
        rpc('tools/call', { name: 'get_bill', arguments: { bill_id: 'b3' } }),
        free.token,
      )
      expect(capped.status).toBe(200)
      const { isError, body } = toolResult(capped.text)
      expect(isError).toBe(true)
      expect(body.error.code).toBe('rate_limited')
      // A refused call is not counted, so the window is still exactly the two
      // calls made before the restart. A counter that had reset would read 1.
      expect(await windowCount(free.credentialId)).toBe(2)

      // A revocation survives too — a restart must never reopen a door that was
      // closed.
      const revoked = await post(rpc('tools/list'), doomed.token)
      expect(revoked.status).toBe(401)
      expect(JSON.parse(revoked.text).error.data.code).toBe('credential_revoked')

      // …and the endpoint is still closed to everyone else. "Back on its own"
      // must not mean "back open".
      const anonymous = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: MCP_ACCEPT },
        body: JSON.stringify(rpc('tools/list')),
      })
      expect(anonymous.status).toBe(401)
    } finally {
      await running.shutdown()
    }
  }, 60_000)

  it('is safe to shut down twice', async () => {
    const running = await boot()
    await running.shutdown()
    // SIGINT arriving on the heels of SIGTERM, or a supervisor retrying: the
    // second call has to join the first drain, not race a second `pool.end()`
    // into an error that would turn a clean exit into a non-zero one.
    await expect(running.shutdown()).resolves.toBeUndefined()
  }, 30_000)
})

/**
 * The signal path, in a REAL process.
 *
 * Railway sends SIGTERM before every restart and redeploy, and `tini` is PID 1
 * in the `Dockerfile` so the signal genuinely reaches node. Without a handler
 * the default action kills the process mid-request; with one it stops
 * accepting, drains, and exits 0. Only a child process can prove that — an
 * in-process test would tear down vitest itself.
 */
describe('graceful shutdown on SIGTERM', () => {
  it('stops accepting, exits 0, and releases the port', async () => {
    const childPort = await freePort()
    // An unreachable store on purpose: `/health` answers 200 inside its grace
    // window, so the process is genuinely up, and shutdown still has to drain a
    // pool that was never successfully opened.
    const child = spawnMcpEntrypoint({
      DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/nowhere',
      STATELEG_MCP_PORT: String(childPort),
    })

    // finally, not a bare sequence: a child that outlives a failed assertion
    // holds its port and keeps the whole vitest run alive waiting on it.
    try {
      await waitForListening(child, childPort)
      // Serving before the signal, so the exit below is a shutdown and not a
      // boot that never finished.
      expect((await fetch(`http://127.0.0.1:${childPort}/health`)).status).toBe(200)

      child.kill('SIGTERM')
      // Exit 0: a SIGTERM-terminated process reports 143 (or a null code with
      // the signal set), and a platform reading that cannot tell a clean stop
      // from a crash.
      expect(await waitForExit(child, 30_000)).toBe(0)

      // The port is genuinely free — binding it is the only honest proof, since
      // a refused connection also happens while a socket lingers in TIME_WAIT.
      const rebind = createServer()
      await new Promise<void>((resolve, reject) => {
        rebind.once('error', reject)
        rebind.listen(childPort, '127.0.0.1', resolve)
      })
      await new Promise<void>((resolve) => rebind.close(() => resolve()))
    } finally {
      abandonChild(child)
    }
  }, 60_000)
})
