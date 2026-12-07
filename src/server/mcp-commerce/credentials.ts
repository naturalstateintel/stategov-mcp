/**
 * Credential minting, hashing and lifecycle for the stateleg-mcp commercial
 * layer (AD-13).
 *
 * ALL secret handling lives here so there is exactly one auditable place to
 * read when asking "can a plaintext token escape?". The rules this module
 * exists to enforce:
 *
 *   - The plaintext credential is returned to the CALLER of `issueCredential`
 *     exactly once and is never persisted, logged, or returned again. The only
 *     sanctioned caller that prints it is the issuance CLI
 *     (`src/server/db/issue-mcp-credential.ts`).
 *   - The database stores a lowercase SHA-256 hex digest plus a short
 *     NON-SECRET prefix. `mcp_credentials` has no column that could hold a
 *     plaintext token, and the prefix column is length-bounded (≤16) so one
 *     cannot be smuggled into it.
 *   - Logs and errors carry `token_prefix` only.
 *
 * Format (AD-13): `sg_live_` + 43 base62 characters (~256 bits). The prefix is
 * the first 14 characters, i.e. the literal plus 6 random characters — enough
 * to identify a credential in a listing, far too little to guess one.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { and, eq, inArray, isNull } from 'drizzle-orm'

import { getDb } from '../db/client.js'
import { mcpCredentials } from '../db/schema.js'

import type { Db } from '../db/client.js'

/** Every issued credential starts with this. `live` leaves room for a future
 *  `sg_test_` band without reshaping the parser. */
export const TOKEN_LITERAL = 'sg_live_'

/** Random characters after the literal. 43 base62 chars ≈ 256 bits. */
export const TOKEN_RANDOM_LENGTH = 43

/** Characters carried in `token_prefix`. Bounded by the DB check at 16. */
export const TOKEN_PREFIX_LENGTH = 14

const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

/**
 * Unbiased base62 draw. `randomBytes(n) % 62` is NOT unbiased — 256 is not a
 * multiple of 62, so the first 8 characters would be drawn slightly more
 * often. Reject the tail (248 = 62 × 4) and redraw instead; the loop is
 * expected to discard under 4% of bytes.
 */
function randomBase62(length: number): string {
  let out = ''
  while (out.length < length) {
    const bytes = randomBytes(length)
    for (const byte of bytes) {
      if (byte >= 248) continue
      out += BASE62[byte % 62]
      if (out.length === length) break
    }
  }
  return out
}

/** Mint a fresh plaintext credential. The ONLY producer of a token. */
export function mintToken(): string {
  return `${TOKEN_LITERAL}${randomBase62(TOKEN_RANDOM_LENGTH)}`
}

/** Lowercase SHA-256 hex — the shape `mcp_credentials_token_hash_ck` enforces. */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** The non-secret fragment safe to put in a log line or a listing. */
export function tokenPrefix(token: string): string {
  return token.slice(0, TOKEN_PREFIX_LENGTH)
}

// Hoisted: this runs on every request to the public endpoint, so it has no
// business recompiling a constant pattern per call.
const TOKEN_SHAPE = new RegExp(
  `^${TOKEN_LITERAL}[A-Za-z0-9]{${TOKEN_RANDOM_LENGTH}}$`,
)

/** Shape check only — says nothing about whether a token exists. */
export function looksLikeToken(token: string): boolean {
  return TOKEN_SHAPE.test(token)
}

export type IssuedCredential = {
  credentialId: string
  subscriptionId: string
  tokenPrefix: string
  /** SHOWN ONCE. Never stored, never logged, never recoverable after this. */
  token: string
  createdAt: Date
}

/**
 * Issue a credential against an existing subscription.
 *
 * The plaintext lives in this function's return value and nowhere else: the
 * insert carries only the digest and the prefix.
 */
export async function issueCredential(params: {
  subscriptionId: string
  label?: string | null
  db?: Db
}): Promise<IssuedCredential> {
  const db = params.db ?? getDb()
  const token = mintToken()
  const now = new Date()
  const row = {
    id: randomUUID(),
    subscriptionId: params.subscriptionId,
    tokenHash: sha256Hex(token),
    tokenPrefix: tokenPrefix(token),
    label: params.label?.trim() ? params.label.trim() : null,
    createdAt: now,
  }
  await db.insert(mcpCredentials).values(row)
  return {
    credentialId: row.id,
    subscriptionId: row.subscriptionId,
    tokenPrefix: row.tokenPrefix,
    token,
    createdAt: now,
  }
}

export type CredentialSummary = {
  credentialId: string
  subscriptionId: string
  tokenPrefix: string
  label: string | null
  createdAt: Date | null
  lastUsedAt: Date | null
  revokedAt: Date | null
}

/** Never selects `token_hash`: a listing has no business carrying the lookup key. */
const SUMMARY_COLUMNS = {
  credentialId: mcpCredentials.id,
  subscriptionId: mcpCredentials.subscriptionId,
  tokenPrefix: mcpCredentials.tokenPrefix,
  label: mcpCredentials.label,
  createdAt: mcpCredentials.createdAt,
  lastUsedAt: mcpCredentials.lastUsedAt,
  revokedAt: mcpCredentials.revokedAt,
}

/**
 * List credentials (prefix/label/timestamps only), optionally narrowed by
 * subscription or by token prefix.
 *
 * The prefix filter exists so a caller can see how many credentials a prefix
 * matches BEFORE acting on it: `token_prefix` is indexed but not unique, and
 * only 6 of its 14 characters are random.
 */
export async function listCredentials(params: {
  subscriptionId?: string
  tokenPrefix?: string
  db?: Db
} = {}): Promise<Array<CredentialSummary>> {
  const db = params.db ?? getDb()
  const filters = [
    params.subscriptionId
      ? eq(mcpCredentials.subscriptionId, params.subscriptionId)
      : null,
    params.tokenPrefix ? eq(mcpCredentials.tokenPrefix, params.tokenPrefix) : null,
  ].filter((f) => f !== null)
  const base = db.select(SUMMARY_COLUMNS).from(mcpCredentials)
  return filters.length > 0 ? await base.where(and(...filters)) : await base
}

/**
 * Revoke by credential id or by token prefix. The row is UPDATED, never
 * deleted — usage rows are the audit trail and keep their FK. Revocation takes
 * effect on the very next request because authentication re-reads the row
 * every time (nothing is cached).
 *
 * Returns the credentials actually revoked; already-revoked rows are left
 * alone so the original revocation timestamp survives.
 */
export async function revokeCredential(params: {
  credentialId?: string
  tokenPrefix?: string
  db?: Db
}): Promise<Array<{ credentialId: string; tokenPrefix: string }>> {
  const db = params.db ?? getDb()
  const selector = params.credentialId
    ? eq(mcpCredentials.id, params.credentialId)
    : params.tokenPrefix
      ? eq(mcpCredentials.tokenPrefix, params.tokenPrefix)
      : null
  if (!selector) {
    throw new Error('revokeCredential requires a credentialId or a tokenPrefix.')
  }
  // Select-then-update rather than UPDATE ... RETURNING: the `Db` union
  // (node-postgres | pglite) has no common `returning` signature. Revocation is
  // an operator action, not a hot path, so the extra round trip is free.
  const targets = await db
    .select({
      credentialId: mcpCredentials.id,
      tokenPrefix: mcpCredentials.tokenPrefix,
    })
    .from(mcpCredentials)
    .where(and(selector, isNull(mcpCredentials.revokedAt)))
  if (targets.length === 0) return []

  const revokedAt = new Date()
  const ids = targets.map((t) => t.credentialId)
  await db
    .update(mcpCredentials)
    .set({ revokedAt })
    .where(
      and(
        inArray(mcpCredentials.id, ids),
        // Re-assert on write so a concurrent revoke can't reset the timestamp.
        isNull(mcpCredentials.revokedAt),
      ),
    )
  // Report what the UPDATE actually claimed, not what the pre-read saw: under a
  // concurrent revoke the write skips rows this call did not change, and an
  // operator must not be told "revoked" about a row it did not touch.
  return await db
    .select({
      credentialId: mcpCredentials.id,
      tokenPrefix: mcpCredentials.tokenPrefix,
    })
    .from(mcpCredentials)
    .where(and(inArray(mcpCredentials.id, ids), eq(mcpCredentials.revokedAt, revokedAt)))
}
