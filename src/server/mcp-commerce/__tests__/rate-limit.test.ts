import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { and, eq } from 'drizzle-orm'

import { clearDbForTesting, setDbForTesting } from '../../db/client.js'
import { mcpRateWindows, mcpSubscriptions } from '../../db/schema.js'
import { createTestDb } from '../../db/test-db.js'
import { issueCredential } from '../credentials.js'
import { MCP_UNAVAILABLE_RETRY_SECONDS } from '../errors.js'
import {
  MCP_FREE_DAILY_CALL_CAP,
  consumeMcpRateWindow,
  dailyCapForTier,
  freeDailyCallCap,
  nextUtcMidnight,
  resetCapWarningsForTesting,
  utcWindowDate,
} from '../rate-limit.js'

import type { TestDb } from '../../db/test-db.js'

// pglite cold start can exceed 5s — see CLAUDE.md operating notes.
let db: TestDb
beforeEach(async () => {
  db = await createTestDb()
  setDbForTesting(db)
  resetCapWarningsForTesting()
}, 20_000)
afterEach(() => {
  clearDbForTesting()
  delete process.env.MCP_FREE_DAILY_CALL_CAP
  vi.restoreAllMocks()
})

async function seedCredential(tier = 'free'): Promise<string> {
  const subscriptionId = randomUUID()
  await db.insert(mcpSubscriptions).values({
    id: subscriptionId,
    email: `ops+${subscriptionId}@example.com`,
    tier,
    status: 'active',
  })
  const issued = await issueCredential({ subscriptionId })
  return issued.credentialId
}

async function windowCount(credentialId: string, windowDate: string): Promise<number> {
  const rows = await db
    .select({ callCount: mcpRateWindows.callCount })
    .from(mcpRateWindows)
    .where(
      and(
        eq(mcpRateWindows.credentialId, credentialId),
        eq(mcpRateWindows.windowDate, windowDate),
      ),
    )
  return rows.at(0)?.callCount ?? 0
}

describe('window key + reset math', () => {
  it('keys on the UTC calendar day, not the local one', () => {
    // 23:30 US Central on 2026-07-27 is already 2026-07-28 in UTC.
    expect(utcWindowDate(new Date('2026-07-28T04:30:00Z'))).toBe('2026-07-28')
    expect(utcWindowDate(new Date('2026-07-28T00:00:00Z'))).toBe('2026-07-28')
    expect(utcWindowDate(new Date('2026-07-28T23:59:59Z'))).toBe('2026-07-28')
  })

  it('resets at the next UTC midnight, including across month and year ends', () => {
    expect(nextUtcMidnight(new Date('2026-07-28T13:00:00Z')).toISOString()).toBe(
      '2026-07-29T00:00:00.000Z',
    )
    expect(nextUtcMidnight(new Date('2026-07-31T23:59:59Z')).toISOString()).toBe(
      '2026-08-01T00:00:00.000Z',
    )
    expect(nextUtcMidnight(new Date('2026-12-31T00:00:01Z')).toISOString()).toBe(
      '2027-01-01T00:00:00.000Z',
    )
  })
})

describe('cap resolution', () => {
  it('caps free and leaves builder uncapped', () => {
    expect(dailyCapForTier('free')).toBe(MCP_FREE_DAILY_CALL_CAP)
    expect(dailyCapForTier('builder')).toBeNull()
  })

  // An unrecognized tier is already refused by the 1.5 scope gate, so it never
  // reaches here — but the safe wrong answer is "capped", never "uncapped".
  it.each([['enterprise'], [''], [undefined], [null]])(
    'treats an unrecognized tier (%s) as capped, never uncapped',
    (tier) => {
      expect(dailyCapForTier(tier)).toBe(MCP_FREE_DAILY_CALL_CAP)
    },
  )

  it('honours a valid env override, re-read on every call (no restart needed)', () => {
    process.env.MCP_FREE_DAILY_CALL_CAP = '7'
    expect(freeDailyCallCap()).toBe(7)
    process.env.MCP_FREE_DAILY_CALL_CAP = '9'
    expect(dailyCapForTier('free')).toBe(9)
  })

  it('floors a fractional override', () => {
    process.env.MCP_FREE_DAILY_CALL_CAP = '12.9'
    expect(freeDailyCallCap()).toBe(12)
  })

  // `call_count` is int4: an unclamped cap above that range makes the SQL
  // PARAMETER out of range, so every free call would 503 instead of being
  // counted. The clamp keeps a fat-fingered override merely permissive.
  it.each([['9999999999'], ['2147483648']])(
    'clamps an over-int4 override (%s) to a value Postgres can compare',
    async (value) => {
      process.env.MCP_FREE_DAILY_CALL_CAP = value
      expect(freeDailyCallCap()).toBe(2_147_483_647)

      const credentialId = await seedCredential()
      const decision = await consumeMcpRateWindow(
        { credentialId, tier: 'free', scope: 'commodity' },
        db,
      )
      expect(decision.allowed).toBe(true)
    },
    20_000,
  )

  // `0x10` and `1e3` are the dangerous half of this list: bare `Number()`
  // honours them as 16 and 1000, so a shell-mangled or fat-fingered value would
  // silently throttle the free tier by an order of magnitude with no warning.
  // Only plain decimal digits are a cap; everything else is a broken config.
  it.each([['0'], ['-5'], ['abc'], ['   '], ['NaN'], ['0x10'], ['1e3'], ['1e30'], ['+250']])(
    'falls back to the default on an invalid override (%s) and warns',
    (value) => {
      const warned: Array<string> = []
      vi.spyOn(console, 'warn').mockImplementation((...args: Array<unknown>) => {
        warned.push(args.map(String).join(' '))
      })
      process.env.MCP_FREE_DAILY_CALL_CAP = value
      expect(freeDailyCallCap()).toBe(MCP_FREE_DAILY_CALL_CAP)
      // A blank value is "unset", not "broken", so it warns about nothing.
      if (value.trim() !== '') {
        expect(warned.join('\n')).toContain('MCP_FREE_DAILY_CALL_CAP')
        // …once, not per call: undamped this fires on every single request.
        freeDailyCallCap()
        freeDailyCallCap()
        expect(warned.filter((l) => l.includes('MCP_FREE_DAILY_CALL_CAP'))).toHaveLength(1)
      }
    },
  )
})

describe('consumeMcpRateWindow', () => {
  it('admits under the cap and counts each admitted call', async () => {
    process.env.MCP_FREE_DAILY_CALL_CAP = '3'
    const credentialId = await seedCredential()
    const now = new Date('2026-07-28T10:00:00Z')

    for (let i = 0; i < 3; i += 1) {
      expect(
        await consumeMcpRateWindow({ credentialId, tier: 'free', scope: 'commodity', now }),
      ).toEqual({ allowed: true })
    }
    expect(await windowCount(credentialId, '2026-07-28')).toBe(3)
  }, 20_000)

  it('refuses at the cap with an actionable envelope and stops counting', async () => {
    process.env.MCP_FREE_DAILY_CALL_CAP = '2'
    const credentialId = await seedCredential()
    const now = new Date('2026-07-28T10:00:00Z')
    await consumeMcpRateWindow({ credentialId, tier: 'free', scope: 'commodity', now })
    await consumeMcpRateWindow({ credentialId, tier: 'free', scope: 'commodity', now })

    const decision = await consumeMcpRateWindow({
      credentialId,
      tier: 'free',
      scope: 'transcripts',
      now,
    })
    expect(decision.allowed).toBe(false)
    if (decision.allowed) throw new Error('unreachable')
    expect(decision.code).toBe('rate_limited')
    expect(decision.scope).toBe('transcripts')
    // Names the limit AND the reset instant — a client must not have to guess.
    expect(decision.message).toContain('2')
    expect(decision.message).toContain('2026-07-29T00:00:00.000Z')
    // 14 hours from 10:00Z to the next UTC midnight.
    expect(decision.retryAfter).toBe(14 * 3600)

    // The refused call is NOT counted: the WHERE guard blocks the increment.
    expect(await windowCount(credentialId, '2026-07-28')).toBe(2)
  }, 20_000)

  it('never returns a retry_after below one second just before midnight', async () => {
    process.env.MCP_FREE_DAILY_CALL_CAP = '1'
    const credentialId = await seedCredential()
    const now = new Date('2026-07-28T23:59:59.500Z')
    await consumeMcpRateWindow({ credentialId, tier: 'free', scope: 'commodity', now })
    const decision = await consumeMcpRateWindow({
      credentialId,
      tier: 'free',
      scope: 'commodity',
      now,
    })
    if (decision.allowed) throw new Error('expected a refusal')
    expect(decision.retryAfter).toBe(1)
  }, 20_000)

  /**
   * AD-18's whole point: ten callers at `cap - 1`, exactly ONE admitted.
   *
   * HONEST LIMIT — pglite is a single embedded backend, so these ten run
   * serially rather than contending for the row lock. What this proves is that
   * the `WHERE call_count < $cap` predicate refuses every call past the cap
   * even when they arrive together; it does NOT prove behaviour under real
   * multi-connection Postgres. A regression to a separate `SELECT` + `UPDATE`
   * could still pass here and over-admit in production. The single-statement
   * shape is the guarantee; this test guards the arithmetic around it.
   */
  it('admits exactly one of a concurrent burst at the boundary', async () => {
    process.env.MCP_FREE_DAILY_CALL_CAP = '5'
    const credentialId = await seedCredential()
    const now = new Date('2026-07-28T10:00:00Z')
    for (let i = 0; i < 4; i += 1) {
      await consumeMcpRateWindow({ credentialId, tier: 'free', scope: 'commodity', now })
    }

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        consumeMcpRateWindow({ credentialId, tier: 'free', scope: 'commodity', now }),
      ),
    )
    expect(results.filter((r) => r.allowed)).toHaveLength(1)
    expect(await windowCount(credentialId, '2026-07-28')).toBe(5)
  }, 20_000)

  it('opens a fresh window at UTC midnight and leaves the prior day intact', async () => {
    process.env.MCP_FREE_DAILY_CALL_CAP = '1'
    const credentialId = await seedCredential()
    const before = new Date('2026-07-28T23:59:59Z')
    const after = new Date('2026-07-29T00:00:00Z')

    expect(
      (await consumeMcpRateWindow({ credentialId, tier: 'free', scope: 'commodity', now: before }))
        .allowed,
    ).toBe(true)
    expect(
      (await consumeMcpRateWindow({ credentialId, tier: 'free', scope: 'commodity', now: before }))
        .allowed,
    ).toBe(false)
    expect(
      (await consumeMcpRateWindow({ credentialId, tier: 'free', scope: 'commodity', now: after }))
        .allowed,
    ).toBe(true)

    expect(await windowCount(credentialId, '2026-07-28')).toBe(1)
    expect(await windowCount(credentialId, '2026-07-29')).toBe(1)
  }, 20_000)

  it('never refuses a builder credential, but still meters every call', async () => {
    process.env.MCP_FREE_DAILY_CALL_CAP = '2'
    const credentialId = await seedCredential('builder')
    const now = new Date('2026-07-28T10:00:00Z')
    for (let i = 0; i < 6; i += 1) {
      expect(
        (await consumeMcpRateWindow({ credentialId, tier: 'builder', scope: 'money', now }))
          .allowed,
      ).toBe(true)
    }
    expect(await windowCount(credentialId, '2026-07-28')).toBe(6)
  }, 20_000)

  it('keys windows per credential, so one caller cannot spend another’s quota', async () => {
    process.env.MCP_FREE_DAILY_CALL_CAP = '1'
    const a = await seedCredential()
    const b = await seedCredential()
    const now = new Date('2026-07-28T10:00:00Z')
    await consumeMcpRateWindow({ credentialId: a, tier: 'free', scope: 'commodity', now })
    expect(
      (await consumeMcpRateWindow({ credentialId: a, tier: 'free', scope: 'commodity', now }))
        .allowed,
    ).toBe(false)
    expect(
      (await consumeMcpRateWindow({ credentialId: b, tier: 'free', scope: 'commodity', now }))
        .allowed,
    ).toBe(true)
  }, 20_000)

  // FAIL CLOSED: "break the database" must not be the way past the cap.
  it('refuses with service_unavailable when the window store is unreachable', async () => {
    const logged: Array<string> = []
    vi.spyOn(console, 'error').mockImplementation((...args: Array<unknown>) => {
      logged.push(args.map(String).join(' '))
    })
    setDbForTesting({
      insert: () => {
        throw new Error('connection terminated unexpectedly')
      },
    } as unknown as Parameters<typeof setDbForTesting>[0])

    const decision = await consumeMcpRateWindow({
      credentialId: randomUUID(),
      tier: 'free',
      scope: 'commodity',
    })
    expect(decision.allowed).toBe(false)
    if (decision.allowed) throw new Error('unreachable')
    expect(decision.code).toBe('service_unavailable')
    // A finite hint, so an agent waits instead of hot-looping against the very
    // database that is already failing. Short, because unlike `rate_limited`
    // we do not know the caller is actually over its limit.
    expect(decision.retryAfter).toBe(MCP_UNAVAILABLE_RETRY_SECONDS)
    expect(decision.scope).toBe('commodity')
    // Never silent: an operator has to be able to see the limiter is blind.
    expect(logged.join('\n')).toContain('window consume failed')
  }, 20_000)

  // A rejected insert (unknown credential → FK violation) is a DB error, not an
  // admit. Same posture as an outage.
  it('refuses rather than admitting when the credential row does not exist', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const decision = await consumeMcpRateWindow({
      credentialId: randomUUID(),
      tier: 'free',
      scope: 'commodity',
    })
    expect(decision.allowed).toBe(false)
  }, 20_000)

  // An Invalid Date reaches `toISOString()` and throws a RangeError OUT of the
  // function — not a decision, and not something the caller's fail-closed
  // handling covers. Every other failure here answers; so does this one.
  it('refuses rather than throwing when the clock is unusable', async () => {
    const logged: Array<string> = []
    vi.spyOn(console, 'error').mockImplementation((...args: Array<unknown>) => {
      logged.push(args.map(String).join(' '))
    })
    const credentialId = await seedCredential()
    const decision = await consumeMcpRateWindow({
      credentialId,
      tier: 'free',
      scope: 'commodity',
      now: new Date('not a date'),
    })
    expect(decision.allowed).toBe(false)
    if (decision.allowed) throw new Error('unreachable')
    expect(decision.code).toBe('service_unavailable')
    expect(decision.retryAfter).toBe(MCP_UNAVAILABLE_RETRY_SECONDS)
    expect(logged.join('\n')).toContain('invalid clock')
    // Nothing was consumed: the call never reached the statement.
    expect(await windowCount(credentialId, utcWindowDate())).toBe(0)
  }, 20_000)

  it('writes against an explicitly supplied db handle', async () => {
    const credentialId = await seedCredential()
    clearDbForTesting()
    const now = new Date('2026-07-28T10:00:00Z')
    expect(
      (await consumeMcpRateWindow({ credentialId, tier: 'free', scope: 'commodity', now }, db))
        .allowed,
    ).toBe(true)
    expect(await windowCount(credentialId, '2026-07-28')).toBe(1)
  }, 20_000)
})

/**
 * AD-3, enforced statically: commercial state is Postgres, never memory. The
 * in-memory limiter resets on every deploy and counts differently in every
 * replica, so an import of it anywhere on the MCP path would quietly undo this
 * whole story.
 */
describe('no module on the MCP path imports the in-memory limiter', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const srcRoot = resolve(here, '../../..')
  const forbidden = resolve(srcRoot, 'server/rate-limit')

  function tsFiles(dir: string): Array<string> {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) return tsFiles(full)
      return entry.isFile() && /\.tsx?$/.test(entry.name) ? [full] : []
    })
  }

  /**
   * Every specifier form a workaround could reach for: static `from`, dynamic
   * `import()`, bare side-effect `import '…'`, and CJS `require()`. Relative
   * specifiers resolve against the file; `@/…` is the repo's src alias
   * (tsconfig `paths` + vite `resolve.alias`), which a plain `startsWith('.')`
   * check would wave straight through. Anything else is a package name and
   * cannot be this module.
   */
  function forbiddenImports(file: string, source: string): Array<string> {
    const hits: Array<string> = []
    const pattern = /(?:from\s+|import\(\s*|import\s+|require\(\s*)['"]([^'"]+)['"]/g
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1]
      const resolved = specifier.startsWith('.')
        ? resolve(dirname(file), specifier)
        : specifier.startsWith('@/')
          ? resolve(srcRoot, specifier.slice(2))
          : null
      if (resolved === null) continue
      // Normalized so `../rate-limit` from mcp-commerce is caught while this
      // module's own `./rate-limit` sibling is not.
      if (resolved.replace(/\.(js|ts)$/, '') === forbidden) hits.push(specifier)
    }
    return hits
  }

  // The guard is only worth as much as its own coverage: a scanner that misses
  // the alias or the side-effect form would stay green through exactly the
  // regression it exists to catch.
  it('catches every import form, including the @/ alias', () => {
    const file = resolve(srcRoot, 'mcp/example.ts')
    expect(forbiddenImports(file, `import { rateLimit } from '../server/rate-limit.js'`)).toEqual([
      '../server/rate-limit.js',
    ])
    expect(forbiddenImports(file, `import { rateLimit } from '@/server/rate-limit'`)).toEqual([
      '@/server/rate-limit',
    ])
    expect(forbiddenImports(file, `import '@/server/rate-limit'`)).toEqual([
      '@/server/rate-limit',
    ])
    expect(forbiddenImports(file, `const m = require('../server/rate-limit')`)).toEqual([
      '../server/rate-limit',
    ])
    expect(forbiddenImports(file, `await import('../server/rate-limit.js')`)).toEqual([
      '../server/rate-limit.js',
    ])
    // The MCP path's OWN limiter, and unrelated modules, stay clean.
    expect(
      forbiddenImports(
        resolve(srcRoot, 'server/mcp-commerce/x.ts'),
        `import { consumeMcpRateWindow } from './rate-limit.js'\nimport { z } from 'zod'`,
      ),
    ).toEqual([])
  })

  it('holds across src/mcp and src/server/mcp-commerce', () => {
    const self = fileURLToPath(import.meta.url)
    const files = [
      ...tsFiles(resolve(srcRoot, 'mcp')),
      ...tsFiles(resolve(srcRoot, 'server/mcp-commerce')),
      // …minus this file, whose scanner fixtures above are literal forbidden
      // specifiers. Skipped by exact path, so a real offending import in any
      // OTHER test file is still caught.
    ].filter((file) => file !== self)
    expect(files.length).toBeGreaterThan(5)

    const offenders = files.flatMap((file) =>
      forbiddenImports(file, readFileSync(file, 'utf8')).map((s) => `${file} → ${s}`),
    )
    expect(offenders).toEqual([])
  })
})
