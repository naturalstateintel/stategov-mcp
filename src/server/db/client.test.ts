import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearDbForTesting, getDb, setDbForTesting } from './client.js'
import { createTestDb } from './test-db.js'
import { tenants } from './schema.js'

const originalDatabaseUrl = process.env.DATABASE_URL

beforeEach(() => {
  clearDbForTesting()
  delete process.env.DATABASE_URL
})

afterEach(() => {
  clearDbForTesting()
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL
  else process.env.DATABASE_URL = originalDatabaseUrl
  vi.restoreAllMocks()
})

describe('getDb', () => {
  // pglite WASM cold start can exceed the default 5s under full-suite load.
  it('returns the injected pglite db when the testing seam is set', { timeout: 20_000 }, async () => {
    const testDb = await createTestDb()
    setDbForTesting(testDb)

    const db = getDb()
    expect(db).toBe(testDb)

    // The handle is fully usable through the seam.
    await db.insert(tenants).values({
      clerkOrgId: 'org_seam',
      slug: 'seam',
      name: 'Seam Tenant',
    })
    const rows = await db.select().from(tenants)
    expect(rows).toHaveLength(1)
    expect(rows[0].slug).toBe('seam')
  })

  it('throws a clear error when no seam is set and DATABASE_URL is unset', () => {
    expect(() => getDb()).toThrow(/DATABASE_URL is not set/)
  })
})
