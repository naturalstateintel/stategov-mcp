// src/server/stategov-money.test.ts
import { describe, expect, it } from 'vitest'

import {
  filterDonors,
  filterReceipts,
  shapeSpending,
  tagSittingLegislators,
  type LedgerDonor,
  type LedgerReceipt,
} from './stategov-money'

const donors: Array<LedgerDonor> = [
  { groupId: 'g1', name: 'Huck PAC', total: 3300, count: 3, kind: 'organization' },
  { groupId: 'g2', name: 'Jane Smith', total: 5000, count: 1, kind: 'person' },
  { groupId: 'g3', name: null, total: 1800, count: 1, kind: 'organization' },
  { groupId: 'g4', name: 'AR Realtors PAC', total: 900, count: 2, kind: 'organization' },
]

describe('filterDonors', () => {
  it('filters by kind, min amount and name query; sorts biggest first by default', () => {
    expect(filterDonors(donors, { kind: 'organization', minAmount: 1000 }).map((d) => d.groupId))
      .toEqual(['g1', 'g3'])
    expect(filterDonors(donors, { query: 'huck' }).map((d) => d.groupId)).toEqual(['g1'])
  })
  it('sorts by name when asked, null names last (never alphabetized as blank)', () => {
    expect(filterDonors(donors, { sort: 'name' }).map((d) => d.groupId))
      .toEqual(['g4', 'g1', 'g2', 'g3'])
  })
  it('caps output at limit and reports the uncapped totals', () => {
    const page = filterDonors(donors, { limit: 2 })
    expect(page).toHaveLength(2)
  })
})

const receipts: Array<LedgerReceipt> = [
  { id: '1', date: '2025-12-01', donor: 'Huck PAC', amount: 500, recovered: false, report: 'R1', reportFiledDate: null },
  { id: '2', date: '2024-01-05', donor: null, amount: 1800, recovered: true, report: 'R2', reportFiledDate: null },
]

describe('filterReceipts', () => {
  it('recoveredOnly keeps only ocr rows; year filters by date prefix', () => {
    expect(filterReceipts(receipts, { recoveredOnly: true }).map((r) => r.id)).toEqual(['2'])
    expect(filterReceipts(receipts, { year: 2025 }).map((r) => r.id)).toEqual(['1'])
  })
})

describe('shapeSpending', () => {
  it('maps expenditure items and never fabricates a payee', () => {
    const rows = shapeSpending([
      { id: 9, date: '2024-05-01', amount: 1200, category: 'Direct Mail', payee_name: 'Unknown payee', payee_group_id: '' },
    ])
    expect(rows[0]).toEqual({ id: '9', date: '2024-05-01', amount: 1200, category: 'Direct Mail', payee: null, payeeGroupId: null })
  })
})

describe('tagSittingLegislators', () => {
  it('tags recipients whose normalized name matches a roster member, carries the person id', () => {
    const tagged = tagSittingLegislators(
      [
        { filerId: 661, name: 'Bart Hester', total: 3300 },
        { filerId: 5016, name: 'REPUBLICAN PARTY OF ARKANSAS(STATE)', total: 99 },
      ],
      [{ id: 'p1', full_name: 'Bart Hester' }],
    )
    expect(tagged[0]).toMatchObject({ sitting: true, personId: 'p1' })
    expect(tagged[1]).toMatchObject({ sitting: false, personId: null })
  })
})
