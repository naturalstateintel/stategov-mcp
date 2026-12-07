/**
 * Three-tier ladder (free / pro / enterprise) as the MCP sees it. external resolves
 * Pro and Enterprise to the `builder` tier, so these tests pin what that tier
 * buys and that the plan names themselves never act as tiers.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { MCP_SCOPES } from '../scopes'
import { MCP_FREE_DAILY_CALL_CAP, dailyCapForTier } from '../rate-limit'
import { MCP_TIER_FOR_PLAN, isMcpTier, scopesForTier, tierAllowsScope } from '../tiers'

const saved = { ...process.env }
beforeEach(() => {
  delete process.env.MCP_FREE_DAILY_CALL_CAP
})
afterEach(() => {
  process.env = { ...saved }
})

describe('MCP_TIER_FOR_PLAN', () => {
  it('maps every plan to a real tier', () => {
    for (const tier of Object.values(MCP_TIER_FOR_PLAN)) expect(isMcpTier(tier)).toBe(true)
  })

  it('maps pro and enterprise to builder, and free to free', () => {
    expect(MCP_TIER_FOR_PLAN).toEqual({ free: 'free', pro: 'builder', enterprise: 'builder' })
  })

  it('is frozen', () => {
    expect(Object.isFrozen(MCP_TIER_FOR_PLAN)).toBe(true)
  })
})

describe.each([['pro'], ['enterprise']] as const)('%s plan', (plan) => {
  const tier = MCP_TIER_FOR_PLAN[plan]

  it('reaches every scope in the taxonomy', () => {
    for (const scope of MCP_SCOPES) expect(tierAllowsScope(tier, scope), scope).toBe(true)
    expect(scopesForTier(tier).size).toBe(MCP_SCOPES.length)
  })

  it('is uncapped', () => {
    expect(dailyCapForTier(tier)).toBeNull()
  })
})

describe('free plan', () => {
  const tier = MCP_TIER_FOR_PLAN.free

  it('reaches only commodity and transcripts', () => {
    expect([...scopesForTier(tier)].sort()).toEqual(['commodity', 'transcripts'])
    for (const scope of ['calendars', 'changes', 'money', 'amendments', 'firm'] as const) {
      expect(tierAllowsScope(tier, scope), scope).toBe(false)
    }
  })

  it('is capped at the free daily call cap', () => {
    expect(dailyCapForTier(tier)).toBe(MCP_FREE_DAILY_CALL_CAP)
    expect(MCP_FREE_DAILY_CALL_CAP).toBe(250)
  })
})

describe('plan names are not tiers', () => {
  it.each([['pro'], ['enterprise']])('a raw %s tier fails closed: no scopes, free cap', (raw) => {
    expect(isMcpTier(raw)).toBe(false)
    expect(scopesForTier(raw).size).toBe(0)
    for (const scope of MCP_SCOPES) expect(tierAllowsScope(raw, scope)).toBe(false)
    expect(dailyCapForTier(raw)).toBe(MCP_FREE_DAILY_CALL_CAP)
  })
})
