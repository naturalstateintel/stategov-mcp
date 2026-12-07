import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'

import { clearDbForTesting, setDbForTesting } from '../../db/client.js'
import { mcpSubscriptions, mcpUsage } from '../../db/schema.js'
import { createTestDb } from '../../db/test-db.js'
import { issueCredential } from '../credentials.js'
import { recordMcpUsage } from '../usage.js'

import type { TestDb } from '../../db/test-db.js'

// pglite cold start can exceed 5s — see CLAUDE.md operating notes.
let db: TestDb
beforeEach(async () => {
  db = await createTestDb()
  setDbForTesting(db)
}, 20_000)
afterEach(() => {
  clearDbForTesting()
  vi.restoreAllMocks()
})

async function seedCredential(): Promise<{
  token: string
  credentialId: string
  subscriptionId: string
}> {
  const subscriptionId = randomUUID()
  await db.insert(mcpSubscriptions).values({
    id: subscriptionId,
    email: `ops+${subscriptionId}@example.com`,
    tier: 'free',
    status: 'active',
  })
  const issued = await issueCredential({ subscriptionId })
  return { token: issued.token, credentialId: issued.credentialId, subscriptionId }
}

describe('recordMcpUsage', () => {
  it('persists a tier rejection with its error code', async () => {
    const { credentialId, subscriptionId } = await seedCredential()
    await recordMcpUsage({
      credentialId,
      subscriptionId,
      tool: 'list_upcoming_hearings',
      scope: 'calendars',
      outcome: 'rejected',
      errorCode: 'scope_not_in_tier',
    })

    const rows = await db
      .select()
      .from(mcpUsage)
      .where(eq(mcpUsage.credentialId, credentialId))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      subscriptionId,
      tool: 'list_upcoming_hearings',
      scope: 'calendars',
      outcome: 'rejected',
      errorCode: 'scope_not_in_tier',
    })
    expect(rows[0].createdAt).toBeInstanceOf(Date)
  }, 20_000)

  it('persists a success row with no error code (the 2.3 shape)', async () => {
    const { credentialId, subscriptionId } = await seedCredential()
    await recordMcpUsage({
      credentialId,
      subscriptionId,
      tool: 'get_bill',
      scope: 'commodity',
      outcome: 'ok',
    })

    const rows = await db.select().from(mcpUsage)
    expect(rows).toHaveLength(1)
    expect(rows[0].outcome).toBe('ok')
    expect(rows[0].errorCode).toBeNull()
  }, 20_000)

  // Metering is best-effort by design (AD-8): the gate has already decided the
  // answer, so a failed insert must not turn a rejection into an exception the
  // response path has to handle.
  it('swallows a DB failure, logs it, and never leaks a token', async () => {
    const { token, credentialId, subscriptionId } = await seedCredential()
    const logged: Array<string> = []
    vi.spyOn(console, 'error').mockImplementation((...args: Array<unknown>) => {
      logged.push(args.map(String).join(' '))
    })
    setDbForTesting({
      insert: () => {
        throw new Error('connection terminated unexpectedly')
      },
    } as unknown as Parameters<typeof setDbForTesting>[0])

    await expect(
      recordMcpUsage({
        credentialId,
        subscriptionId,
        tool: 'get_anomalies',
        scope: 'changes',
        outcome: 'rejected',
        errorCode: 'scope_not_in_tier',
      }),
    ).resolves.toBeUndefined()

    expect(logged.join('\n')).toContain('usage insert failed')
    expect(logged.join('\n')).not.toContain(token)
  }, 20_000)

  it('honours the outcome/error-code check constraint rather than writing a bad row', async () => {
    const { credentialId, subscriptionId } = await seedCredential()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    // A rejection with no code violates mcp_usage_outcome_ck. The union type
    // forbids it at compile time; this proves the DB is still the backstop and
    // that the swallow leaves NO row behind.
    await recordMcpUsage({
      credentialId,
      subscriptionId,
      tool: 'get_anomalies',
      scope: 'changes',
      outcome: 'rejected',
      errorCode: undefined as unknown as 'scope_not_in_tier',
    })
    expect(await db.select().from(mcpUsage)).toHaveLength(0)
  }, 20_000)

  it('refuses a blank tool or scope (mcp_usage_tool_scope_ck)', async () => {
    const { credentialId, subscriptionId } = await seedCredential()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await recordMcpUsage({
      credentialId,
      subscriptionId,
      tool: '   ',
      scope: 'changes',
      outcome: 'rejected',
      errorCode: 'scope_not_in_tier',
    })
    expect(await db.select().from(mcpUsage)).toHaveLength(0)
  }, 20_000)

  it('writes against an explicitly supplied db handle', async () => {
    const { credentialId, subscriptionId } = await seedCredential()
    clearDbForTesting()
    await recordMcpUsage(
      {
        credentialId,
        subscriptionId,
        tool: 'get_bill',
        scope: 'commodity',
        outcome: 'ok',
      },
      db,
    )
    expect(await db.select().from(mcpUsage)).toHaveLength(1)
  }, 20_000)
})
