import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'

import { clearDbForTesting, setDbForTesting } from '../../db/client.js'
import { mcpCredentials, mcpSubscriptions, tenants } from '../../db/schema.js'
import { createTestDb } from '../../db/test-db.js'
import {
  authenticateMcpRequest,
  parseBearerToken,
  resetPeriodEndWarningsForTesting,
} from '../authenticate.js'
import { issueCredential } from '../credentials.js'
import { MCP_ERROR_MESSAGES } from '../errors.js'

import type { Db } from '../../db/client.js'
import type { TestDb } from '../../db/test-db.js'

// pglite cold start can exceed 5s — see CLAUDE.md operating notes.
let db: TestDb
beforeEach(async () => {
  db = await createTestDb()
  setDbForTesting(db)
  // The lapse-warning damper is process-wide, so it has to be cleared or the
  // second test to lapse the same row would assert on a log that never fired.
  resetPeriodEndWarningsForTesting()
}, 20_000)
afterEach(() => {
  clearDbForTesting()
  vi.restoreAllMocks()
})

async function seedCredential(
  overrides: Partial<{
    tier: string
    status: string
    currentPeriodEnd: Date | null
    /** Explicit null = a HAND-ISSUED row Stripe has never heard of. Defaults to
     *  a Stripe-backed row, because that is the shape the period-end fail-safe
     *  applies to. */
    stripeSubscriptionId: string | null
    tenantId: string | null
  }> = {},
): Promise<{ token: string; credentialId: string; subscriptionId: string }> {
  const subscriptionId = randomUUID()
  await db.insert(mcpSubscriptions).values({
    tenantId: overrides.tenantId ?? null,
    id: subscriptionId,
    email: `ops+${subscriptionId}@example.com`,
    stripeSubscriptionId:
      overrides.stripeSubscriptionId === undefined
        ? `sub_${subscriptionId}`
        : overrides.stripeSubscriptionId,
    tier: overrides.tier ?? 'free',
    status: overrides.status ?? 'active',
    currentPeriodEnd: overrides.currentPeriodEnd ?? null,
  })
  const issued = await issueCredential({ subscriptionId })
  return { token: issued.token, credentialId: issued.credentialId, subscriptionId }
}

describe('parseBearerToken', () => {
  it('accepts the Bearer scheme case-insensitively', () => {
    expect(parseBearerToken('Bearer abc')).toBe('abc')
    expect(parseBearerToken('bearer abc')).toBe('abc')
    expect(parseBearerToken('  BEARER   abc  ')).toBe('abc')
    expect(parseBearerToken(['Bearer abc'])).toBe('abc')
  })

  it('treats anything else as absent', () => {
    expect(parseBearerToken(undefined)).toBeNull()
    expect(parseBearerToken(null)).toBeNull()
    expect(parseBearerToken('')).toBeNull()
    expect(parseBearerToken('Basic abc')).toBeNull()
    expect(parseBearerToken('Bearer')).toBeNull()
    expect(parseBearerToken('Bearer ')).toBeNull()
    expect(parseBearerToken('abc')).toBeNull()
  })
})

describe('authenticateMcpRequest', () => {
  it('accepts a valid credential and returns a principal carrying the tier', async () => {
    const { token, credentialId, subscriptionId } = await seedCredential({
      tier: 'builder',
    })
    const result = await authenticateMcpRequest(`Bearer ${token}`)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.principal).toEqual({
      credentialId,
      subscriptionId,
      tokenPrefix: token.slice(0, 14),
      tier: 'builder',
      tenantId: null,
      clerkOrgId: null,
      clerkUserId: null,
      clerkInstance: null,
    })
  }, 20_000)

  it('carries the firm link from the subscription, and only that one', async () => {
    const firmA = randomUUID()
    const firmB = randomUUID()
    await db.insert(tenants).values([
      { id: firmA, clerkOrgId: `org_a_${firmA}`, slug: `a-${firmA}`, name: 'Firm A' },
      { id: firmB, clerkOrgId: `org_b_${firmB}`, slug: `b-${firmB}`, name: 'Firm B' },
    ])
    const a = await seedCredential({ tier: 'builder', tenantId: firmA })
    const b = await seedCredential({ tier: 'builder', tenantId: firmB })

    const ra = await authenticateMcpRequest(`Bearer ${a.token}`)
    const rb = await authenticateMcpRequest(`Bearer ${b.token}`)
    expect(ra.ok && ra.principal.tenantId).toBe(firmA)
    expect(rb.ok && rb.principal.tenantId).toBe(firmB)
  }, 20_000)

  it('stamps last_used_at on a successful authentication', async () => {
    const { token, credentialId } = await seedCredential()
    const before = await db
      .select({ lastUsedAt: mcpCredentials.lastUsedAt })
      .from(mcpCredentials)
      .where(eq(mcpCredentials.id, credentialId))
    expect(before[0].lastUsedAt).toBeNull()

    await authenticateMcpRequest(`Bearer ${token}`)

    const after = await db
      .select({ lastUsedAt: mcpCredentials.lastUsedAt })
      .from(mcpCredentials)
      .where(eq(mcpCredentials.id, credentialId))
    expect(after[0].lastUsedAt).toBeInstanceOf(Date)
  }, 20_000)

  it('still authorizes when the last_used_at write fails', async () => {
    const { token } = await seedCredential()
    // Fail only the UPDATE; the lookup SELECT must still work.
    const failingDb = {
      select: db.select.bind(db),
      update: () => {
        throw new Error('write path down')
      },
    } as unknown as Db
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})

    const result = await authenticateMcpRequest(`Bearer ${token}`, failingDb)

    expect(result.ok).toBe(true)
    // The log line carries the prefix, never the token.
    const logged = errorLog.mock.calls.flat().join(' ')
    expect(logged).not.toContain(token)
    expect(logged).toContain(token.slice(0, 14))
  }, 20_000)

  it('rejects a missing header as unauthenticated', async () => {
    const result = await authenticateMcpRequest(undefined)
    expect(result).toMatchObject({
      ok: false,
      code: 'unauthenticated',
      status: 401,
      body: { error: { code: 'unauthenticated', message: MCP_ERROR_MESSAGES.unauthenticated } },
    })
  })

  it('rejects a malformed header exactly like a missing one', async () => {
    const missing = await authenticateMcpRequest(undefined)
    for (const header of ['Basic x', 'Bearer', 'Bearer   ', 'token abc']) {
      expect(await authenticateMcpRequest(header)).toEqual(missing)
    }
  })

  it('rejects an unknown token with the SAME code and message as a missing header', async () => {
    await seedCredential()
    const missing = await authenticateMcpRequest(undefined)
    const unknown = await authenticateMcpRequest(
      'Bearer sg_live_0000000000000000000000000000000000000000000',
    )
    expect(unknown).toEqual(missing)
  }, 20_000)

  it('rejects a revoked credential with credential_revoked on the very next call', async () => {
    const { token, credentialId } = await seedCredential()
    expect((await authenticateMcpRequest(`Bearer ${token}`)).ok).toBe(true)

    await db
      .update(mcpCredentials)
      .set({ revokedAt: new Date() })
      .where(eq(mcpCredentials.id, credentialId))

    const result = await authenticateMcpRequest(`Bearer ${token}`)
    expect(result).toMatchObject({
      ok: false,
      code: 'credential_revoked',
      status: 401,
    })
    // Revocation is a state flip, not a delete: the audit row survives.
    const rows = await db
      .select()
      .from(mcpCredentials)
      .where(eq(mcpCredentials.id, credentialId))
    expect(rows).toHaveLength(1)
  }, 20_000)

  it('serves a trialing subscription — a trial IS the product working', async () => {
    const { token } = await seedCredential({ status: 'trialing', tier: 'builder' })
    const result = await authenticateMcpRequest(`Bearer ${token}`)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.principal.tier).toBe('builder')
  }, 20_000)

  it.each(['past_due', 'canceled', 'unpaid', 'paused', 'incomplete', 'incomplete_expired'])(
    'rejects a %s subscription with 403 subscription_lapsed',
    async (status) => {
      const { token, credentialId } = await seedCredential({ status })
      const result = await authenticateMcpRequest(`Bearer ${token}`)
      expect(result).toMatchObject({
        ok: false,
        code: 'subscription_lapsed',
        status: 403,
      })
      const rows = await db
        .select()
        .from(mcpCredentials)
        .where(eq(mcpCredentials.id, credentialId))
      expect(rows).toHaveLength(1)
    },
    20_000,
  )

  // The dropped-webhook fail-safe. AD-16 forbids an inline Stripe call, so an
  // 'active' row whose billing period ended two days ago is the only signal
  // that a lifecycle event never arrived.
  describe('period-end fail-safe', () => {
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000)

    it('lapses a still-active row whose period ended beyond the 48h grace', async () => {
      const { token, credentialId } = await seedCredential({
        status: 'active',
        currentPeriodEnd: hoursAgo(72),
      })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

      const result = await authenticateMcpRequest(`Bearer ${token}`)

      expect(result).toMatchObject({
        ok: false,
        code: 'subscription_lapsed',
        status: 403,
      })
      // Still a lapse, not a revocation: the credential survives untouched.
      const rows = await db
        .select()
        .from(mcpCredentials)
        .where(eq(mcpCredentials.id, credentialId))
      expect(rows[0].revokedAt).toBeNull()
      // The log explains the lapse without leaking the token.
      const logged = warn.mock.calls.flat().join(' ')
      expect(logged).toContain('current_period_end')
      expect(logged).not.toContain(token)
    }, 20_000)

    it('still serves inside the grace, so ordinary renewal lag never lapses a payer', async () => {
      const { token } = await seedCredential({
        status: 'active',
        currentPeriodEnd: hoursAgo(47),
      })
      expect((await authenticateMcpRequest(`Bearer ${token}`)).ok).toBe(true)
    }, 20_000)

    it('serves a future period end', async () => {
      const { token } = await seedCredential({
        status: 'active',
        currentPeriodEnd: new Date(Date.now() + 30 * 24 * 3_600_000),
      })
      expect((await authenticateMcpRequest(`Bearer ${token}`)).ok).toBe(true)
    }, 20_000)

    it('never treats a null period end as stale (hand-issued credentials)', async () => {
      const { token } = await seedCredential({ status: 'active', currentPeriodEnd: null })
      expect((await authenticateMcpRequest(`Bearer ${token}`)).ok).toBe(true)
    }, 20_000)

    // A hand-issued row has no Stripe counterpart, so it cannot have dropped
    // webhooks — and the reconcile sweep SKIPS exactly these rows, so nothing
    // in the system could ever repair one. Lapsing it is permanent lockout.
    it('never lapses a hand-issued row Stripe has never heard of', async () => {
      const { token } = await seedCredential({
        status: 'active',
        stripeSubscriptionId: null,
        currentPeriodEnd: hoursAgo(240),
      })
      expect((await authenticateMcpRequest(`Bearer ${token}`)).ok).toBe(true)
    }, 20_000)

    it('warns ONCE per credential, not once per call (a retry loop must not flood the log)', async () => {
      const { token } = await seedCredential({
        status: 'active',
        currentPeriodEnd: hoursAgo(72),
      })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

      for (let n = 0; n < 5; n += 1) {
        expect(await authenticateMcpRequest(`Bearer ${token}`)).toMatchObject({ ok: false })
      }

      expect(warn.mock.calls.filter((c) => String(c[0]).includes('grace'))).toHaveLength(1)
    }, 20_000)

    it('applies to trialing too', async () => {
      const { token } = await seedCredential({
        status: 'trialing',
        currentPeriodEnd: hoursAgo(72),
      })
      expect(await authenticateMcpRequest(`Bearer ${token}`)).toMatchObject({
        ok: false,
        code: 'subscription_lapsed',
      })
    }, 20_000)
  })

  it('reports revocation ahead of a lapse (credential-level fact wins)', async () => {
    const { token, credentialId } = await seedCredential({ status: 'canceled' })
    await db
      .update(mcpCredentials)
      .set({ revokedAt: new Date() })
      .where(eq(mcpCredentials.id, credentialId))
    const result = await authenticateMcpRequest(`Bearer ${token}`)
    expect(result).toMatchObject({ ok: false, code: 'credential_revoked' })
  }, 20_000)

  it('fails closed with 503 when the database is unreachable, and never logs the token', async () => {
    const { token } = await seedCredential()
    const brokenDb = {
      select: () => {
        throw new Error('connection refused')
      },
    } as unknown as Db
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})

    const result = await authenticateMcpRequest(`Bearer ${token}`, brokenDb)

    expect(result).toMatchObject({
      ok: false,
      code: 'service_unavailable',
      status: 503,
    })
    const logged = errorLog.mock.calls.flat().join(' ')
    expect(logged).not.toContain(token)
    expect(logged).toContain(token.slice(0, 14))
  }, 20_000)

  it('rejects a wrong-shaped token WITHOUT touching the database', async () => {
    // The endpoint is public and unmetered until story 1.6, so anonymous
    // garbage must not become Postgres lookups. It also keeps a foreign
    // secret sent here by mistake out of the log as a 14-char "prefix".
    let selects = 0
    const countingDb = {
      select: () => {
        selects += 1
        throw new Error('should not be reached')
      },
    } as unknown as Db
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})

    for (const bogus of ['nope', ('sk_' + 'live_' + 'someoneelsessecret'), 'sg_live_tooshort', 'x'.repeat(400)]) {
      const result = await authenticateMcpRequest(`Bearer ${bogus}`, countingDb)
      // Identical to an unknown-but-well-formed token: a probe learns nothing.
      expect(result).toMatchObject({ ok: false, code: 'unauthenticated', status: 401 })
    }
    expect(selects).toBe(0)
    expect(errorLog.mock.calls.flat().join(' ')).not.toContain('someoneelsessecret')
  }, 20_000)

  it('never echoes the token or its hash in a rejection body', async () => {
    const { token, credentialId } = await seedCredential()
    await db
      .update(mcpCredentials)
      .set({ revokedAt: new Date() })
      .where(eq(mcpCredentials.id, credentialId))
    const result = await authenticateMcpRequest(`Bearer ${token}`)
    expect(JSON.stringify(result)).not.toContain(token.slice(14))
  }, 20_000)
})
