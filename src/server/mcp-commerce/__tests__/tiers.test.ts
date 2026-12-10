import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { MCP_SCOPES } from '../scopes'
import { MCP_TIERS, isMcpTier, scopesForTier, tierAllowsScope } from '../tiers'

/**
 * The tier→scopes map is what the product is priced against (AD-7), so it is
 * asserted LITERALLY. `free` is spelled out member by member: a future edit
 * that widens it — or a re-scope of `list_recent_hearings` off `transcripts` —
 * must be a deliberate change here, not a silent one in the map.
 */
describe('MCP_TIERS', () => {
  it('is exactly the two AD-7 tiers, matching what issue-mcp-credential writes', () => {
    expect(MCP_TIERS).toEqual(['free', 'builder'])
  })

  it('is frozen, so the allowlist cannot be widened at runtime', () => {
    expect(Object.isFrozen(MCP_TIERS)).toBe(true)
  })

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['empty string', ''],
    ['whitespace', '   '],
    ['padded tier', ' free '],
    ['wrong case', 'Free'],
    ['unknown tier', 'enterprise'],
    ['a scope name', 'commodity'],
    ['number', 1],
    ['object', { tier: 'free' }],
  ])('isMcpTier rejects %s', (_label, value) => {
    expect(isMcpTier(value)).toBe(false)
  })
})

describe('scopesForTier', () => {
  it('grants free exactly commodity + transcripts', () => {
    expect([...scopesForTier('free')].sort()).toEqual(['commodity', 'transcripts'])
  })

  it('grants builder every scope in the taxonomy', () => {
    expect([...scopesForTier('builder')].sort()).toEqual([...MCP_SCOPES].sort())
  })

  // Fail closed, every row of the matrix: an absent, blank or unrecognized tier
  // reaches NOTHING. There is no "unknown tier means free".
  it.each([
    ['undefined', undefined],
    ['null', null],
    ['empty string', ''],
    ['whitespace', '   '],
    ['unknown tier', 'enterprise'],
    ['wrong case', 'Builder'],
    ['padded tier', ' builder '],
  ])('grants %s no scopes at all', (_label, tier) => {
    expect(scopesForTier(tier).size).toBe(0)
  })

  // `Object.freeze` on a Set does NOT stop `.add()`, so a shared instance would
  // let one stray mutation anywhere in-process permanently widen the catalog —
  // a fail-open in the module whose whole posture is fail-closed. Each call
  // hands back its own copy instead.
  it.each(['free', 'builder'] as const)(
    'hands %s a fresh set, so widening one cannot widen the next call',
    (tier) => {
      const before = scopesForTier(tier).size
      ;(scopesForTier(tier) as Set<any>).add('money')
      expect(scopesForTier(tier).size).toBe(before)
      expect(tierAllowsScope(tier, 'money')).toBe(tier === 'builder')
    },
  )

  it('widening the unknown-tier set cannot widen a later unknown-tier call', () => {
    // The fail-closed path used to return a shared empty sentinel — one `.add()`
    // there would have granted an unrecognized tier a scope forever.
    ;(scopesForTier('enterprise') as Set<any>).add('commodity')
    expect(scopesForTier('enterprise').size).toBe(0)
    expect(scopesForTier(undefined).size).toBe(0)
    expect(tierAllowsScope('enterprise', 'commodity')).toBe(false)
  })
})

describe('tierAllowsScope', () => {
  it.each(['commodity', 'transcripts'] as const)('lets free reach %s', (scope) => {
    expect(tierAllowsScope('free', scope)).toBe(true)
  })

  // The paid half of the taxonomy. `money` carries no tools yet (epic 3, story
  // 3.2), but the answer must already be no.
  it.each(['calendars', 'changes', 'money', 'amendments', 'firm', 'clips'] as const)(
    'refuses free on %s',
    (scope) => {
      expect(tierAllowsScope('free', scope)).toBe(false)
    },
  )

  it('lets builder reach every scope', () => {
    for (const scope of MCP_SCOPES) expect(tierAllowsScope('builder', scope)).toBe(true)
  })

  // The two readers of the grants must never disagree: `scopesForTier` walks a
  // key list while `tierAllowsScope` tests `=== true` on the record, so a key
  // added with a falsy value (a partial edit, a merge artifact) would otherwise
  // be advertised as granted and then denied at the gate.
  it.each([...MCP_TIERS])('agrees with scopesForTier for %s across the taxonomy', (tier) => {
    const granted = scopesForTier(tier)
    for (const scope of MCP_SCOPES) {
      expect(tierAllowsScope(tier, scope)).toBe(granted.has(scope))
    }
  })

  it('refuses every scope for an unrecognized tier', () => {
    for (const scope of MCP_SCOPES) {
      expect(tierAllowsScope(undefined, scope)).toBe(false)
      expect(tierAllowsScope('', scope)).toBe(false)
      expect(tierAllowsScope('enterprise', scope)).toBe(false)
    }
  })
})

// Mirrors the guard in scopes.test.ts, for the same deploy-time hazard:
// `src/mcp/stateleg-tools.ts` imports these modules and is bundled by esbuild
// into the standalone stateleg-mcp binary, while their siblings here pull in
// drizzle and the DB client. Type-only imports are erased by the compiler and
// are fine; a value import is not, which is why the builder grant is spelled
// out rather than derived from MCP_SCOPES.

/**
 * Drop erased type-only imports and return what a bundler would still follow.
 *
 * A type import may legitimately span lines, so the match cannot be
 * line-bounded — but it must not swallow a RUNTIME import that happens to sit
 * between the `import type` and its `from`, which a lazy `[\s\S]*?` does. The
 * lookahead stops the match at the next `import`/`require`, so an interleaved
 * runtime import survives and the guard still fires.
 */
function runtimeImportsOnly(src: string): string {
  return src.replace(
    /\bimport\s+type\s(?:(?!\bimport\b|\brequire\b)[\s\S])*?from\s*['"][^'"]+['"]/g,
    '',
  )
}

describe('bundle purity', () => {
  // errors.ts rides into the same bundle via stateleg-tools.ts, so it is held
  // to the same rule: a future `import { getDb }` there must fail at review
  // time, not at deploy time.
  it.each(['tiers.ts', 'errors.ts'])(
    '%s has no runtime imports, so it cannot drag the DB layer into the mcp bundle',
    (file) => {
      const src = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8')
      // Same three checks scopes.test.ts uses — matched on the module-specifier
      // edge so `import{x}from`, a dynamic `await import('../db')` and a
      // re-export all get caught.
      const runtime = runtimeImportsOnly(src)
      expect(runtime).not.toMatch(/\bfrom\s*['"]/)
      expect(runtime).not.toMatch(/\bimport\s*\(/)
      expect(runtime).not.toMatch(/\brequire\s*\(/)
    },
  )

  it('still fires on a runtime import interleaved inside a multi-line type import', () => {
    // The shape that quietly disarmed the old lazy `[\s\S]*?` strip: everything
    // from `import type` to the LAST `from '...'` was erased, taking the real
    // import with it.
    const synthetic = [
      'import type {',
      '  McpScope,',
      "import { getDb } from '../db/client.js'",
      '  Other,',
      "} from './scopes.js'",
    ].join('\n')
    expect(runtimeImportsOnly(synthetic)).toMatch(/\bfrom\s*['"]/)
  })

  it('still erases a well-formed multi-line type import', () => {
    const synthetic = ['import type {', '  McpScope,', "} from './scopes.js'"].join('\n')
    expect(runtimeImportsOnly(synthetic)).not.toMatch(/\bfrom\s*['"]/)
  })
})
