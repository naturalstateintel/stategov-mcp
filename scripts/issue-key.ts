/**
 * `pnpm issue-key --label <name> [--tier free|builder] [--user-id <id>] [--dry-run]`
 *
 * Issues a self-hosted `sg_live_` key into `DATABASE_URL`. Logic and rules live
 * in `src/server/db/issue-key.ts`. The plaintext key is printed once, here,
 * and nowhere else.
 */
import { closeDb } from '../src/server/db/client.js'
import {
  ISSUE_KEY_USAGE,
  IssueKeyUsageError,
  issueSelfHostedKey,
  parseIssueKeyArgs,
} from '../src/server/db/issue-key.js'

async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(ISSUE_KEY_USAGE)
    return 0
  }

  let options
  try {
    options = parseIssueKeyArgs(argv)
  } catch (err) {
    if (err instanceof IssueKeyUsageError) {
      console.error(err.message)
      console.error(ISSUE_KEY_USAGE)
      return 2
    }
    throw err
  }

  if (!options.dryRun && !process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set. Point it at the Postgres this server reads.')
    return 1
  }

  try {
    const result = await issueSelfHostedKey(options)
    if (result.kind === 'refused') {
      console.error(result.message)
      return 1
    }
    for (const line of result.lines) console.error(line)
    if (result.kind === 'issued') {
      console.error(`credential id: ${result.credentialId}`)
      console.error(`subscription id: ${result.subscriptionId}`)
      console.error('Save this key now. It is shown once and cannot be recovered:')
      // stdout carries the key alone, so `pnpm -s issue-key ... > key.txt` works.
      process.stdout.write(`${result.token}\n`)
    }
    return 0
  } catch (err) {
    console.error('issue-key failed:', err instanceof Error ? err.message : String(err))
    return 1
  } finally {
    await closeDb()
  }
}

process.exitCode = await main()
