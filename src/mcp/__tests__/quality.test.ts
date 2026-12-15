import { expect, it } from 'vitest'
import { resultSignal } from '../quality'
import { qualityReport } from '../quality-report'

it('classifies unavailable redlines and empty primary lists without flagging ordinary bill details', () => {
  expect(resultSignal('get_bill_version_diff', { available: false, segments: null })).toBe('unavailable')
  expect(resultSignal('search_transcripts', { hits: [] })).toBe('empty')
  expect(resultSignal('get_anomalies', [])).toBe('empty')
  expect(resultSignal('get_bill', { votes: [] })).toBe('returned')
  expect(resultSignal('search_bills', { bills: [], partial: true })).toBe('partial')
})

it('ranks by frequency and impact, and never treats unreported empties as complaints', () => {
  const row = { traffic: 'other', tool: 'search_bills', signal: 'empty', intent: null, calls: 40, subscriptions: 3,
    issue: null, impact: null, need: null, p95Ms: 50 }
  const report = qualityReport({ start: '2026-11-30T00:00:00Z', end: '2026-12-07T00:00:00Z', groups: [
    row, { ...row, issue: 'unclear_output', impact: 'minor', calls: 4 },
    { ...row, issue: 'missing_capability', impact: 'blocked', need: 'topic_search', calls: 2, subscriptions: 2 },
  ] })
  expect(report.calls).toBe(46)
  expect(report.feedback).toBe(6)
  expect(report.other.reports.map(r => r.score)).toEqual([10, 4])
  expect(report.other.observations).toEqual([row])
})

it('keeps internal observations and reports out of the product backlog and rejects unclassified input', () => {
  const base = { start: '2026-12-07T00:00:00Z', end: '2026-12-14T00:00:00Z' }
  const row = { tool: 'get_committee_members', intent: null, signal: 'empty', issue: null, impact: null,
    need: null, calls: 427, subscriptions: 1, p95Ms: 23 }
  const report = qualityReport({ ...base, groups: [
    { ...row, traffic: 'publisher' },
    { ...row, traffic: 'staff', calls: 79, issue: 'missing_data', impact: 'blocked' },
    { ...row, traffic: 'other', calls: 1, signal: 'returned' },
  ] })
  expect(report).toMatchObject({
    calls: 507, feedback: 79,
    other: { calls: 1, feedback: 0, reports: [], observations: [], bySignal: { empty: 0 } },
    internal: { publisher: { calls: 427, bySignal: { empty: 427 } }, staff: { feedback: 79 } },
  })
  expect(() => qualityReport({ ...base, groups: [row] })).toThrow()
})
