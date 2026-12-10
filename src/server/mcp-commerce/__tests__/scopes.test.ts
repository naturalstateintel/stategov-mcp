import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { MCP_SCOPES, isMcpScope } from '../scopes'

/**
 * The taxonomy is CLOSED and tiers are priced against it (AD-7), so its exact
 * contents are asserted literally: adding or dropping a scope must be a
 * deliberate edit here, not a silent drift in the source module.
 */
describe('MCP_SCOPES taxonomy (AD-7)', () => {
  it('is exactly the six AD-7 scopes, in order', () => {
    expect(MCP_SCOPES).toEqual([
      'commodity',
      'transcripts',
      'calendars',
      'changes',
      'money',
      'amendments',
      'firm',
      'clips',
    ])
  })

  it('has no duplicates', () => {
    expect(new Set(MCP_SCOPES).size).toBe(MCP_SCOPES.length)
  })

  it('is frozen, so the allowlist cannot be widened at runtime', () => {
    // `as const` is erased at compile time; this list is what isMcpScope
    // validates untyped values against, so a runtime push would widen it.
    expect(Object.isFrozen(MCP_SCOPES)).toBe(true)
  })

  // The module header says KEEP THIS MODULE DEPENDENCY-FREE. A comment does not
  // survive a refactor, so it is asserted: `src/mcp/stateleg-tools.ts` imports
  // this file and is bundled by esbuild into the standalone stateleg-mcp
  // binary, while the siblings here pull in drizzle, node:crypto and the DB
  // client. One absent-minded `import { getDb }` drags the whole DB layer into
  // that bundle, and the damage only shows up at deploy time.
  it('has zero imports, so it cannot drag the DB layer into the mcp bundle', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../scopes.ts', import.meta.url)),
      'utf8',
    )
    // Matched on the module-specifier edge rather than the `import` keyword,
    // so the forms a bundler still follows cannot slip past: `import{x}from`
    // with no space, a dynamic `await import('../db')`, and a re-export
    // `export { x } from './db'` are all caught.
    expect(src).not.toMatch(/\bfrom\s*['"]/)
    expect(src).not.toMatch(/\bimport\s*\(/)
    expect(src).not.toMatch(/\brequire\s*\(/)
  })
})

describe('isMcpScope', () => {
  it('accepts every taxonomy value', () => {
    for (const scope of MCP_SCOPES) expect(isMcpScope(scope)).toBe(true)
  })

  // The guard exists for values that arrive untyped (a DB row, a bundled build
  // that skipped the typecheck), so every not-a-scope shape must fail closed.
  it.each([
    ['undefined', undefined],
    ['null', null],
    ['empty string', ''],
    ['whitespace', '   '],
    ['padded scope', ' commodity '],
    ['wrong case', 'Commodity'],
    ['unknown word', 'everything'],
    ['number', 1],
    ['array of scopes', ['commodity']],
    ['object', { scope: 'commodity' }],
    ['boxed string', new String('commodity')],
  ])('rejects %s', (_label, value) => {
    expect(isMcpScope(value)).toBe(false)
  })
})
