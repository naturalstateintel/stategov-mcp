/**
 * Pure shaping/filtering for the money surface (specs/money-surface.md).
 * The Watch API returns full lists per filer; these helpers apply the
 * toolbar's query server-side so mobile gets small, ready payloads.
 * Honesty: null donor/payee names stay null (rendered "unreadable" /
 * hidden client-side) — never coerced to a display string here.
 */

export interface LedgerDonor {
  groupId: string
  name: string | null
  total: number
  count: number
  kind: string | null
}

export interface LedgerReceipt {
  id: string
  date: string | null
  donor: string | null
  amount: number
  recovered: boolean
  report: string | null
  reportFiledDate: string | null
}

export type LedgerSort = 'amount' | 'recent' | 'name'

export interface DonorFilter {
  query?: string
  kind?: 'organization' | 'person'
  minAmount?: number
  sort?: LedgerSort
  limit?: number
}

export function filterDonors(donors: Array<LedgerDonor>, f: DonorFilter): Array<LedgerDonor> {
  const q = f.query?.trim().toLowerCase()
  let out = donors.filter(
    (d) =>
      (!f.kind || d.kind === f.kind) &&
      (f.minAmount == null || d.total >= f.minAmount) &&
      (!q || (d.name ?? '').toLowerCase().includes(q)),
  )
  const sort = f.sort ?? 'amount'
  out = [...out].sort((a, b) => {
    if (sort === 'name') {
      if (a.name == null) return 1
      if (b.name == null) return -1
      return a.name.localeCompare(b.name)
    }
    return b.total - a.total // 'recent' has no meaning for aggregated donors
  })
  return out.slice(0, f.limit ?? 200)
}

export interface ReceiptFilter {
  query?: string
  minAmount?: number
  year?: number
  recoveredOnly?: boolean
  sort?: LedgerSort
  limit?: number
}

export function filterReceipts(rows: Array<LedgerReceipt>, f: ReceiptFilter): Array<LedgerReceipt> {
  const q = f.query?.trim().toLowerCase()
  let out = rows.filter(
    (r) =>
      (!f.recoveredOnly || r.recovered) &&
      (f.minAmount == null || r.amount >= f.minAmount) &&
      (f.year == null || (r.date ?? '').startsWith(String(f.year))) &&
      (!q || (r.donor ?? '').toLowerCase().includes(q)),
  )
  const sort = f.sort ?? 'recent'
  out = [...out].sort((a, b) => {
    if (sort === 'amount') return b.amount - a.amount
    if (sort === 'name') return (a.donor ?? '￿').localeCompare(b.donor ?? '￿')
    return (b.date ?? '').localeCompare(a.date ?? '')
  })
  return out.slice(0, f.limit ?? 100)
}

export interface SpendRow {
  id: string
  date: string | null
  amount: number
  category: string | null
  payee: string | null
  payeeGroupId: string | null
}

export function shapeSpending(
  items: Array<{ id: string | number; date: string | null; amount: number; category: string | null; payee_name: string | null; payee_group_id: string | null }>,
): Array<SpendRow> {
  return items.map((e) => {
    const payee = (e.payee_name ?? '').trim()
    return {
      id: String(e.id),
      date: e.date,
      amount: e.amount,
      category: e.category,
      payee: !payee || /^unknown/i.test(payee) ? null : payee,
      payeeGroupId: e.payee_group_id?.trim() || null,
    }
  })
}

function normName(s: string | null | undefined): string {
  return (s ?? '').toUpperCase().replace(/[^A-Z ]/g, '').replace(/\s+/g, ' ').trim()
}

export interface TaggedRecipient {
  filerId: number
  name: string | null
  total: number
  sitting: boolean
  personId: string | null
}

/** Tag donor recipients that are sitting legislators by normalized full-name
 *  match against the substrate roster (134 known names; cheap, in-memory). */
export function tagSittingLegislators(
  recipients: Array<{ filerId: number; name: string | null; total: number }>,
  roster: Array<{ id: string; full_name: string }>,
): Array<TaggedRecipient> {
  const byName = new Map(roster.map((m) => [normName(m.full_name), m.id]))
  return recipients.map((r) => {
    const key = normName(r.name)
    const personId = key ? byName.get(key) ?? null : null
    return { ...r, sitting: personId !== null, personId }
  })
}
