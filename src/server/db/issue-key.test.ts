import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'

import { authenticateMcpRequest } from '../mcp-commerce/authenticate.js'
import { looksLikeToken, sha256Hex } from '../mcp-commerce/credentials.js'
import {
  IssueKeyUsageError,
  issueSelfHostedKey,
  parseIssueKeyArgs,
  selfHostedEmail,
} from './issue-key.js'
import { mcpCredentials, mcpSubscriptions } from './schema.js'
import { createTestDb } from './test-db.js'

import type { TestDb } from './test-db.js'

let db: TestDb

beforeEach(async () => {
  db = await createTestDb()
}, 20_000)

describe('parseIssueKeyArgs', () => {
  it('defaults to builder and the self-hosted user', () => {
    expect(parseIssueKeyArgs(['--label', 'laptop'])).toEqual({
      label: 'laptop',
      tier: 'builder',
      userId: 'self-hosted',
      dryRun: false,
      allowLegacyWrite: false,
    })
  })

  it('reads every flag, in both --flag value and --flag=value forms', () => {
    expect(
      parseIssueKeyArgs([
        '--label=ci bot',
        '--tier',
        'FREE',
        '--user-id=alice',
        '--dry-run',
        '--allow-legacy-write',
      ]),
    ).toEqual({
      label: 'ci bot',
      tier: 'free',
      userId: 'alice',
      dryRun: true,
      allowLegacyWrite: true,
    })
  })

  it('refuses a missing label, a bad tier, a bad user id and unknown flags', () => {
    expect(() => parseIssueKeyArgs([])).toThrow(IssueKeyUsageError)
    expect(() => parseIssueKeyArgs(['--label'])).toThrow(IssueKeyUsageError)
    expect(() => parseIssueKeyArgs(['--label', 'x', '--tier', 'pro'])).toThrow(/free or builder/)
    expect(() => parseIssueKeyArgs(['--label', 'x', '--user-id', 'a b'])).toThrow(IssueKeyUsageError)
    expect(() => parseIssueKeyArgs(['--label', 'x', '--nope'])).toThrow(/Unknown argument/)
  })
})

describe('issueSelfHostedKey', () => {
  it('issues a key that round-trips through the auth verifier', async () => {
    const result = await issueSelfHostedKey(parseIssueKeyArgs(['--label', 'laptop', '--user-id', 'alice']), {
      env: { MCP_ENTITLEMENTS_MODE: 'legacy' },
      db,
    })
    if (result.kind !== 'issued') throw new Error(`expected issued, got ${result.kind}`)
    expect(looksLikeToken(result.token)).toBe(true)
    expect(result.tokenPrefix).toBe(result.token.slice(0, 14))

    const [cred] = await db.select().from(mcpCredentials).where(eq(mcpCredentials.id, result.credentialId))
    expect(cred.tokenHash).toBe(sha256Hex(result.token))
    expect(cred.tokenPrefix).toBe(result.tokenPrefix)
    expect(cred.label).toBe('laptop')
    expect(JSON.stringify(cred)).not.toContain(result.token)

    const [sub] = await db.select().from(mcpSubscriptions).where(eq(mcpSubscriptions.id, result.subscriptionId))
    expect(sub).toMatchObject({ tier: 'builder', status: 'active', email: selfHostedEmail('alice') })
    expect(sub.stripeSubscriptionId).toBeNull()

    const auth = await authenticateMcpRequest(`Bearer ${result.token}`, db)
    expect(auth.ok).toBe(true)
    if (auth.ok) {
      expect(auth.principal.credentialId).toBe(result.credentialId)
      expect(auth.principal.tier).toBe('builder')
    }
    expect(result.lines.join('\n')).not.toContain(result.token)
  })

  it('issues a free key when asked', async () => {
    const result = await issueSelfHostedKey(parseIssueKeyArgs(['--label', 'x', '--tier', 'free']), {
      env: {},
      db,
    })
    if (result.kind !== 'issued') throw new Error('expected issued')
    const auth = await authenticateMcpRequest(`Bearer ${result.token}`, db)
    expect(auth.ok && auth.principal.tier).toBe('free')
  })

  it('--dry-run prints the format and prefix and writes nothing', async () => {
    const result = await issueSelfHostedKey(parseIssueKeyArgs(['--label', 'x', '--dry-run']), {
      env: { MCP_ENTITLEMENTS_MODE: 'entitlements' },
      db,
    })
    if (result.kind !== 'dry-run') throw new Error('expected dry-run')
    expect(result.tokenPrefix).toMatch(/^sg_live_[A-Za-z0-9]{6}$/)
    const text = result.lines.join('\n')
    expect(text).toContain('sg_live_<43 base62 chars>')
    expect(text).toContain(result.tokenPrefix)
    expect(text).toContain('tier=builder')
    expect(text).not.toMatch(/sg_live_[A-Za-z0-9]{43}/)
    expect(await db.select().from(mcpCredentials)).toHaveLength(0)
    expect(await db.select().from(mcpSubscriptions)).toHaveLength(0)
  })

  it('refuses in entitlements mode unless --allow-legacy-write', async () => {
    const env = { MCP_ENTITLEMENTS_MODE: 'entitlements' }
    const refused = await issueSelfHostedKey(parseIssueKeyArgs(['--label', 'x']), { env, db })
    expect(refused.kind).toBe('refused')
    expect(await db.select().from(mcpCredentials)).toHaveLength(0)

    const forced = await issueSelfHostedKey(
      parseIssueKeyArgs(['--label', 'x', '--allow-legacy-write']),
      { env, db },
    )
    expect(forced.kind).toBe('issued')
  })
})
