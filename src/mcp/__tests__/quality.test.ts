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
  const row = { tool: 'search_bills', signal: 'empty', intent: null, calls: 40, subscriptions: 3,
    issue: null, impact: null, need: null, p95Ms: 50 }
  const report = qualityReport({ start: '2026-11-30T00:00:00Z', end: '2026-12-07T00:00:00Z', groups: [
    row, { ...row, issue: 'unclear_output', impact: 'minor', calls: 4 },
    { ...row, issue: 'missing_capability', impact: 'blocked', need: 'topic_search', calls: 2, subscriptions: 2 },
  ] })
  expect(report.calls).toBe(46)
  expect(report.feedback).toBe(6)
  expect(report.reports.map(r => r.score)).toEqual([10, 4])
  expect(report.observations).toEqual([row])
})
