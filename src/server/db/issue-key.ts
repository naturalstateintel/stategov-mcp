/**
 * Self-hosted key issuance (`pnpm issue-key`, entry `scripts/issue-key.ts`).
 *
 * For people running this AGPLv3 server in `legacy` mode against their own
 * Postgres. It writes exactly what `authenticateMcpRequest` reads: one
 * `mcp_subscriptions` row (tier, status `active`, no Stripe ids) and one
 * `mcp_credentials` row through `issueCredential`, which stores only the
 * SHA-256 hex digest and the 14-character prefix. The plaintext key is printed
 * once to stdout and never again.
 *
 * `mcp_subscriptions` has no user column and requires an identity handle, so
 * `--user-id` lands in `email` as `<user-id>@self-hosted.invalid` (RFC 2606
 * reserves `.invalid`, so it can never be a real mailbox).
 *
 * Refuses to run when `MCP_ENTITLEMENTS_MODE=entitlements` unless
 * `--allow-legacy-write` is passed: in that mode the server authenticates
 * against the entitlements service, so a key written here would not work and
 * the write is almost certainly a mistake.
 */
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'

import {
  TOKEN_LITERAL,
  TOKEN_PREFIX_LENGTH,
  TOKEN_RANDOM_LENGTH,
  issueCredential,
  mintToken,
  tokenPrefix,
} from '../mcp-commerce/credentials.js'
import { isMcpTier } from '../mcp-commerce/tiers.js'
import { getDb } from './client.js'
import { mcpSubscriptions } from './schema.js'

import type { McpTier } from '../mcp-commerce/tiers.js'
import type { Db } from './client.js'

export const ISSUE_KEY_USAGE = `Usage: pnpm issue-key --label <name> [--tier free|builder] [--user-id <id>] [--dry-run] [--allow-legacy-write]

  --label <name>          Required. Shown next to the key prefix in listings.
  --tier free|builder     Default builder.
  --user-id <id>          Default self-hosted. Stored as <id>@self-hosted.invalid.
  --dry-run               Print the key format, prefix and rows without touching the database.
  --allow-legacy-write    Write even when MCP_ENTITLEMENTS_MODE=entitlements.`

export const SELF_HOSTED_EMAIL_DOMAIN = 'self-hosted.invalid'

export type IssueKeyOptions = {
  label: string
  tier: McpTier
  userId: string
  dryRun: boolean
  allowLegacyWrite: boolean
}

export class IssueKeyUsageError extends Error {}

/** Parse CLI arguments. Throws `IssueKeyUsageError` with a message to print. */
export function parseIssueKeyArgs(argv: ReadonlyArray<string>): IssueKeyOptions {
  let label: string | null = null
  let tier: string = 'builder'
  let userId = 'self-hosted'
  let dryRun = false
  let allowLegacyWrite = false

  const value = (flag: string, i: number): string => {
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) {
      throw new IssueKeyUsageError(`${flag} needs a value.`)
    }
    return next
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const eqAt = arg.indexOf('=')
    const flag = arg.startsWith('--') && eqAt > 0 ? arg.slice(0, eqAt) : arg
    const inline = arg.startsWith('--') && eqAt > 0 ? arg.slice(eqAt + 1) : null
    const take = () => {
      if (inline !== null) return inline
      const v = value(flag, i)
      i++
      return v
    }
    switch (flag) {
      case '--label':
        label = take()
        break
      case '--tier':
        tier = take()
        break
      case '--user-id':
        userId = take()
        break
      case '--dry-run':
        dryRun = true
        break
      case '--allow-legacy-write':
        allowLegacyWrite = true
        break
      case '--':
        break
      default:
        throw new IssueKeyUsageError(`Unknown argument: ${arg}`)
    }
  }

  if (!label || !label.trim()) throw new IssueKeyUsageError('--label is required.')
  const normalizedTier = tier.trim().toLowerCase()
  if (!isMcpTier(normalizedTier)) {
    throw new IssueKeyUsageError(`--tier must be free or builder, got ${JSON.stringify(tier)}.`)
  }
  const trimmedUser = userId.trim()
  if (!/^[A-Za-z0-9._+-]{1,64}$/.test(trimmedUser)) {
    throw new IssueKeyUsageError('--user-id must be 1-64 characters of A-Z a-z 0-9 . _ + -')
  }
  return {
    label: label.trim(),
    tier: normalizedTier,
    userId: trimmedUser,
    dryRun,
    allowLegacyWrite,
  }
}

export function selfHostedEmail(userId: string): string {
  return `${userId}@${SELF_HOSTED_EMAIL_DOMAIN}`
}

export type IssueKeyResult =
  | { kind: 'refused'; message: string }
  | {
      kind: 'dry-run'
      tokenPrefix: string
      lines: Array<string>
    }
  | {
      kind: 'issued'
      subscriptionId: string
      credentialId: string
      tokenPrefix: string
      /** SHOWN ONCE by the CLI. Never logged. */
      token: string
      lines: Array<string>
    }

function rowSummary(options: IssueKeyOptions, prefix: string): Array<string> {
  return [
    `key format:   ${TOKEN_LITERAL}<${TOKEN_RANDOM_LENGTH} base62 chars>`,
    `prefix:       ${prefix} (first ${TOKEN_PREFIX_LENGTH} chars, safe to log)`,
    `mcp_subscriptions: tier=${options.tier} status=active email=${selfHostedEmail(options.userId)} stripe ids=NULL`,
    `mcp_credentials:   token_hash=sha256(key) hex, token_prefix=${prefix}, label=${JSON.stringify(options.label)}`,
  ]
}

/**
 * Issue one self-hosted key. Pure apart from the database write: it prints
 * nothing, so the caller decides what reaches stdout.
 */
export async function issueSelfHostedKey(
  options: IssueKeyOptions,
  params: { env?: NodeJS.ProcessEnv; db?: Db } = {},
): Promise<IssueKeyResult> {
  const env = params.env ?? process.env
  const mode = env.MCP_ENTITLEMENTS_MODE?.trim().toLowerCase() ?? ''
  if (mode === 'entitlements' && !options.allowLegacyWrite && !options.dryRun) {
    return {
      kind: 'refused',
      message:
        'MCP_ENTITLEMENTS_MODE=entitlements: this server authenticates against the ' +
        'entitlements service, not DATABASE_URL, so a key written here would not work. ' +
        'Pass --allow-legacy-write to write it anyway.',
    }
  }

  if (options.dryRun) {
    // A sample key is minted only to show a real prefix; it is never printed
    // whole and never stored.
    const prefix = tokenPrefix(mintToken())
    return {
      kind: 'dry-run',
      tokenPrefix: prefix,
      lines: ['Dry run: nothing was written.', ...rowSummary(options, prefix)],
    }
  }

  const db = params.db ?? getDb()
  const subscriptionId = randomUUID()
  await db.insert(mcpSubscriptions).values({
    id: subscriptionId,
    tier: options.tier,
    status: 'active',
    email: selfHostedEmail(options.userId),
  })
  try {
    const issued = await issueCredential({ subscriptionId, label: options.label, db })
    return {
      kind: 'issued',
      subscriptionId,
      credentialId: issued.credentialId,
      tokenPrefix: issued.tokenPrefix,
      token: issued.token,
      lines: rowSummary(options, issued.tokenPrefix),
    }
  } catch (err) {
    // Do not leave a subscription with no key behind.
    await db
      .delete(mcpSubscriptions)
      .where(eq(mcpSubscriptions.id, subscriptionId))
      .catch(() => undefined)
    throw err
  }
}
