import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { eq, sql } from 'drizzle-orm'

import { clearDbForTesting, setDbForTesting } from '../../db/client.js'
import { mcpCredentials, mcpSubscriptions } from '../../db/schema.js'
import { createTestDb } from '../../db/test-db.js'
import {
  TOKEN_LITERAL,
  TOKEN_PREFIX_LENGTH,
  TOKEN_RANDOM_LENGTH,
  issueCredential,
  listCredentials,
  looksLikeToken,
  mintToken,
  revokeCredential,
  sha256Hex,
  tokenPrefix,
} from '../credentials.js'

import type { TestDb } from '../../db/test-db.js'

// pglite cold start can exceed 5s — see CLAUDE.md operating notes.
let db: TestDb
beforeEach(async () => {
  db = await createTestDb()
  setDbForTesting(db)
}, 20_000)
afterEach(() => {
  clearDbForTesting()
})

async function seedSubscription(
  overrides: Partial<{ tier: string; status: string; email: string }> = {},
): Promise<string> {
  const id = randomUUID()
  await db.insert(mcpSubscriptions).values({
    id,
    email: overrides.email ?? `ops+${id}@example.com`,
    tier: overrides.tier ?? 'free',
    status: overrides.status ?? 'active',
  })
  return id
}

describe('token format', () => {
  it('mints sg_live_ + 43 base62 characters', () => {
    const token = mintToken()
    expect(token.startsWith(TOKEN_LITERAL)).toBe(true)
    expect(token).toHaveLength(TOKEN_LITERAL.length + TOKEN_RANDOM_LENGTH)
    expect(token.slice(TOKEN_LITERAL.length)).toMatch(/^[A-Za-z0-9]+$/)
    expect(looksLikeToken(token)).toBe(true)
  })

  it('never repeats a token', () => {
    const minted = new Set(Array.from({ length: 200 }, () => mintToken()))
    expect(minted.size).toBe(200)
  })

  it('draws every base62 character class (no truncated alphabet)', () => {
    const bulk = Array.from({ length: 200 }, () => mintToken()).join('')
    expect(bulk).toMatch(/[a-z]/)
    expect(bulk).toMatch(/[A-Z]/)
    expect(bulk).toMatch(/[0-9]/)
  })

  it('derives a prefix that fits the DB length bound and is not the token', () => {
    const token = mintToken()
    const prefix = tokenPrefix(token)
    expect(prefix).toHaveLength(TOKEN_PREFIX_LENGTH)
    // The check constraint bounds token_prefix at 16 characters; the point of
    // the bound is that a whole token cannot fit in the "safe to log" column.
    expect(prefix.length).toBeLessThanOrEqual(16)
    expect(token.startsWith(prefix)).toBe(true)
    expect(prefix).not.toBe(token)
  })

  it('hashes to lowercase 64-char hex (the shape the DB check enforces)', () => {
    expect(sha256Hex(mintToken())).toMatch(/^[0-9a-f]{64}$/)
    // Known vector, so a swapped algorithm or encoding fails loudly.
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
  })
})

describe('issueCredential', () => {
  it('satisfies the DB check constraints and returns the plaintext once', async () => {
    const subscriptionId = await seedSubscription()
    const issued = await issueCredential({ subscriptionId, label: '  Claude Desktop  ' })

    expect(looksLikeToken(issued.token)).toBe(true)
    expect(issued.tokenPrefix).toBe(tokenPrefix(issued.token))

    const rows = await db
      .select()
      .from(mcpCredentials)
      .where(eq(mcpCredentials.id, issued.credentialId))
    expect(rows).toHaveLength(1)
    expect(rows[0].tokenHash).toBe(sha256Hex(issued.token))
    expect(rows[0].tokenPrefix).toBe(issued.tokenPrefix)
    expect(rows[0].label).toBe('Claude Desktop')
    expect(rows[0].revokedAt).toBeNull()
    expect(rows[0].lastUsedAt).toBeNull()
  }, 20_000)

  it('stores no plaintext anywhere in the credential row', async () => {
    const subscriptionId = await seedSubscription()
    const issued = await issueCredential({ subscriptionId })

    // Scan the row as raw text: any column that somehow carried the secret,
    // now or after a future schema change, fails this.
    const raw = await db.execute(
      sql`select mcp_credentials::text as blob from mcp_credentials`,
    )
    const rows = (
      Array.isArray(raw) ? raw : (raw as unknown as { rows: Array<{ blob: string }> }).rows
    ) as Array<{ blob: string }>
    const blob = rows.map((r: { blob: string }) => r.blob).join('|')
    expect(blob).not.toContain(issued.token)
    expect(blob).toContain(issued.tokenPrefix)
  }, 20_000)

  it('rejects a duplicate token hash (the unique lookup key holds)', async () => {
    const subscriptionId = await seedSubscription()
    const issued = await issueCredential({ subscriptionId })
    await expect(
      db.insert(mcpCredentials).values({
        id: randomUUID(),
        subscriptionId,
        tokenHash: sha256Hex(issued.token),
        tokenPrefix: issued.tokenPrefix,
      }),
    ).rejects.toThrow()
  }, 20_000)

  it('normalizes a blank label to null', async () => {
    const subscriptionId = await seedSubscription()
    const issued = await issueCredential({ subscriptionId, label: '   ' })
    const rows = await listCredentials({ subscriptionId })
    expect(rows.find((r) => r.credentialId === issued.credentialId)?.label).toBeNull()
  }, 20_000)
})

describe('listCredentials', () => {
  it('returns prefix/label/timestamps and never the hash', async () => {
    const subscriptionId = await seedSubscription()
    const issued = await issueCredential({ subscriptionId, label: 'agent' })
    const rows = await listCredentials({ subscriptionId })
    expect(rows).toHaveLength(1)
    expect(Object.keys(rows[0]).sort()).toEqual([
      'createdAt',
      'credentialId',
      'label',
      'lastUsedAt',
      'revokedAt',
      'subscriptionId',
      'tokenPrefix',
    ])
    expect(JSON.stringify(rows)).not.toContain(issued.token)
    expect(JSON.stringify(rows)).not.toContain(sha256Hex(issued.token))
  }, 20_000)

  it('scopes to one subscription when asked', async () => {
    const a = await seedSubscription()
    const b = await seedSubscription()
    await issueCredential({ subscriptionId: a })
    await issueCredential({ subscriptionId: b })
    expect(await listCredentials({ subscriptionId: a })).toHaveLength(1)
    expect(await listCredentials()).toHaveLength(2)
  }, 20_000)

  it('narrows by token prefix so an operator can see a collision before revoking', async () => {
    // token_prefix is indexed but NOT unique, and only 6 of its 14 characters
    // are random — the CLI uses this to refuse an ambiguous --prefix revoke.
    const subscriptionId = await seedSubscription()
    const one = await issueCredential({ subscriptionId })
    await issueCredential({ subscriptionId })
    // Force the collision the CLI guard exists for.
    await db
      .update(mcpCredentials)
      .set({ tokenPrefix: one.tokenPrefix })
      .where(eq(mcpCredentials.subscriptionId, subscriptionId))

    expect(await listCredentials({ tokenPrefix: one.tokenPrefix })).toHaveLength(2)
    expect(await listCredentials({ tokenPrefix: 'sg_live_zzzzzz' })).toHaveLength(0)
  }, 20_000)
})

describe('revokeCredential', () => {
  it('stamps revoked_at by prefix without deleting the audit row', async () => {
    const subscriptionId = await seedSubscription()
    const issued = await issueCredential({ subscriptionId })
    const revoked = await revokeCredential({ tokenPrefix: issued.tokenPrefix })
    expect(revoked).toEqual([
      { credentialId: issued.credentialId, tokenPrefix: issued.tokenPrefix },
    ])
    const rows = await listCredentials({ subscriptionId })
    expect(rows).toHaveLength(1)
    expect(rows[0].revokedAt).toBeInstanceOf(Date)
  }, 20_000)

  it('revokes by credential id', async () => {
    const subscriptionId = await seedSubscription()
    const issued = await issueCredential({ subscriptionId })
    const revoked = await revokeCredential({ credentialId: issued.credentialId })
    expect(revoked.map((r) => r.credentialId)).toEqual([issued.credentialId])
  }, 20_000)

  it('is idempotent: a second revoke preserves the original timestamp', async () => {
    const subscriptionId = await seedSubscription()
    const issued = await issueCredential({ subscriptionId })
    await revokeCredential({ credentialId: issued.credentialId })
    const first = (await listCredentials({ subscriptionId }))[0].revokedAt
    const second = await revokeCredential({ credentialId: issued.credentialId })
    expect(second).toEqual([])
    expect((await listCredentials({ subscriptionId }))[0].revokedAt).toEqual(first)
  }, 20_000)

  it('refuses a selector-less call rather than revoking everything', async () => {
    await expect(revokeCredential({})).rejects.toThrow(/credentialId or a tokenPrefix/)
  })
})
