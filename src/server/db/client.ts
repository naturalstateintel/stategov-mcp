import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres'
import pg from 'pg'

import * as schema from './schema.js'

import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { PgliteDatabase } from 'drizzle-orm/pglite'

/** Canonical database handle for stores to consume. Runtime is node-postgres;
 *  tests inject a pglite-backed instance via `setDbForTesting`. */
export type Db = NodePgDatabase<typeof schema> | PgliteDatabase<typeof schema>

// ---------------------------------------------------------------------------
// Testing injection seam
// ---------------------------------------------------------------------------

let _testDb: Db | null = null

/** Override the db instance for tests (pglite-backed). */
export function setDbForTesting(db: Db): void {
  _testDb = db
}

export function clearDbForTesting(): void {
  _testDb = null
}

// ---------------------------------------------------------------------------
// Pool bounds
// ---------------------------------------------------------------------------

/**
 * Defaults chosen for the SHARED pool: the web app and the `stateleg-mcp`
 * service both construct their handle here, so a bound that is safe for one has
 * to be safe for the other.
 *
 * - `max` 10: node-postgres defaults to 10 already; naming it makes the ceiling
 *   visible next to the Postgres connection limit instead of implicit.
 * - `statement_timeout` is the one that matters for story 1.7. Without it a
 *   query that never returns (a lock wait, a stalled `mcp_rate_windows` upsert)
 *   pins its pooled connection FOREVER, and a handful of those starve the pool
 *   while `/health` still answers 200. 15s is far above every query this app
 *   issues on a request path and far below "forever".
 * - `connectionTimeoutMillis` bounds the OTHER stall: waiting for a checkout
 *   from an exhausted pool. Without it a request hangs instead of failing, and
 *   the caller sees a socket timeout rather than our own error envelope.
 */
export const DEFAULT_DB_POOL_MAX = 10
export const DEFAULT_DB_IDLE_TIMEOUT_MS = 30_000
export const DEFAULT_DB_CONNECTION_TIMEOUT_MS = 10_000
export const DEFAULT_DB_STATEMENT_TIMEOUT_MS = 15_000

/** Accepted override shape: plain decimal digits. Mirrors the rate limiter's
 *  `CAP_LITERAL_RE` rationale — `Number()` alone honours `0x10` as 16 and `1e3`
 *  as 1000, so a shell-mangled value would read as a legitimate bound. */
const NUMERIC_LITERAL_RE = /^\d+$/

/**
 * Read one numeric override, or fall back to the default.
 *
 * A non-numeric value is REFUSED, not coerced: `Number('abc')` is `NaN`, and a
 * `NaN` handed to node-postgres becomes a timeout that never fires (or a pool
 * size of nothing) with no error anywhere. A broken deploy variable must not
 * quietly remove the bound it was set to tune.
 */
function numericEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  { allowZero = false }: { allowZero?: boolean } = {},
): number {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const trimmed = raw.trim()
  const parsed = NUMERIC_LITERAL_RE.test(trimmed) ? Number(trimmed) : Number.NaN
  if (!Number.isFinite(parsed) || (allowZero ? parsed < 0 : parsed < 1)) {
    console.warn(
      `[db] ignoring invalid ${name}=${JSON.stringify(raw)} — using the default of ${fallback}.`,
    )
    return fallback
  }
  return parsed
}

/**
 * Pure: the pool config for a connection string and an environment.
 *
 * Exported and pure so the bounds are testable without opening a socket — the
 * only other way to prove a `statement_timeout` is set is to hang a real
 * connection, which no test in this suite can do.
 *
 * `statement_timeout` of 0 means "no limit" in Postgres, so it is the one
 * override that legitimately accepts zero: an operator debugging a long
 * migration-adjacent query needs a documented escape hatch that is not "edit
 * this file".
 */
export function poolOptionsFromEnv(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): pg.PoolConfig {
  return {
    connectionString: url,
    max: numericEnv(env, 'DB_POOL_MAX', DEFAULT_DB_POOL_MAX),
    idleTimeoutMillis: DEFAULT_DB_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: numericEnv(
      env,
      'DB_CONNECTION_TIMEOUT_MS',
      DEFAULT_DB_CONNECTION_TIMEOUT_MS,
    ),
    statement_timeout: numericEnv(
      env,
      'DB_STATEMENT_TIMEOUT_MS',
      DEFAULT_DB_STATEMENT_TIMEOUT_MS,
      { allowZero: true },
    ),
  }
}

// ---------------------------------------------------------------------------
// Production singleton
// ---------------------------------------------------------------------------

let _pool: pg.Pool | null = null
let _db: Db | null = null

/** Returns the drizzle instance.
 *  - In test environments: returns the injected pglite instance (if set).
 *  - Otherwise: lazy-initialises a pg.Pool from DATABASE_URL and throws a
 *    clear error if DATABASE_URL is not set. Import is side-effect-free.
 */
export function getDb(): Db {
  if (_testDb) return _testDb

  if (_db) return _db

  const url = process.env.DATABASE_URL
  if (!url) {
    throw new Error(
      'DATABASE_URL is not set. Set it in your environment before using the database.',
    )
  }

  _pool = new pg.Pool(poolOptionsFromEnv(url))
  // node-postgres emits 'error' on the pool when an idle client dies
  // (routine on managed hosts like Railway). Without a listener that's an
  // unhandled 'error' event — a process crash. Log and let the pool replace
  // the dead client on the next checkout.
  _pool.on('error', (err) => {
    console.error('[db] idle client error:', err)
  })
  _db = drizzlePg(_pool, { schema })
  return _db
}

/**
 * Drain and drop the production pool, so the next `getDb()` builds a fresh one.
 *
 * The shutdown half of story 1.7: on SIGTERM the process has to hand its
 * connections back rather than let the platform tear the sockets down under
 * Postgres, which leaves the server holding backends until its own timeout.
 * `pool.end()` waits for checked-out clients to be released, so in-flight work
 * finishes first; the caller bounds how long it is willing to wait.
 *
 * The TEST seam is deliberately untouched: a suite that injected a pglite
 * instance keeps it across a shutdown, which is exactly what lets the restart
 * test boot twice against ONE durable store.
 */
export async function closeDb(): Promise<void> {
  const pool = _pool
  _pool = null
  _db = null
  if (!pool) return
  try {
    await pool.end()
  } catch (err) {
    // A pool that is already ending (double shutdown, or a signal arriving
    // twice) throws rather than no-opping. Shutdown must not fail on that.
    console.error('[db] pool shutdown error:', err instanceof Error ? err.message : String(err))
  }
}
