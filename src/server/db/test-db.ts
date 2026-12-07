import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'

import * as schema from './schema.js'

const __dirname = fileURLToPath(new URL('.', import.meta.url))

/** Resolve the drizzle migrations folder regardless of whether this module is
 *  loaded from the source tree (vitest/tsx) or a compiled output directory. */
function migrationsFolder(): string {
  // Source layout:  src/server/db/test-db.ts
  //   __dirname  =  <repo>/src/server/db/
  //   ../../../  =  <repo>/
  return resolve(__dirname, '../../../test/migrations')
}

/** Create a fresh in-memory pglite database, run all migrations against it,
 *  and return the drizzle instance.  Use this in `beforeEach` blocks.
 *
 *  Each call returns an isolated database — no shared state between tests.
 */
export async function createTestDb() {
  const client = new PGlite()
  const db = drizzle(client, { schema })

  await migrate(db, { migrationsFolder: migrationsFolder() })

  return db
}

export type TestDb = Awaited<ReturnType<typeof createTestDb>>
