/**
 * Operator-hidden bills (stateleg-v2 W106E), applied on this server's side.
 *
 * platform-api already leaves a hidden bill out of its lists and 404s it on its
 * bill routes. These helpers check the hidden list again on top, so a bill an
 * operator hid (a clerk's engrossing test bill, say) never reaches an answer,
 * even from an older platform deploy or a cached copy. Every tool that reads a
 * single bill, or a list of bills, goes through here.
 *
 * A hidden bill is refused with the exact error platform-api gives an unknown
 * bill on the same route, so a caller cannot tell hidden from missing.
 *
 * Kept out of `stateleg-tools.ts` so the workflow and member tools can use it
 * without an import cycle through the tool registry.
 */

import {
  billIsHidden,
  billNotFoundError,
  billPath,
  getBill,
  hiddenBillRefs,
  isNotFoundError,
  listBills,
  type BillDetail,
  type BillListParams,
  type BillListResponse,
} from '../server/stateleg-api'

/** `listBills` with operator-hidden bills left out, and the total reduced by them. */
export async function listVisibleBills(params: BillListParams, signal?: AbortSignal): Promise<BillListResponse> {
  const [page, hidden] = await Promise.all([listBills(params, signal), hiddenBillRefs(signal)])
  const rows = page?.bills ?? []
  const bills = rows.filter((b) => !billIsHidden(b, hidden))
  const dropped = rows.length - bills.length
  return dropped === 0 ? page : { ...page, total: Math.max(0, page.total - dropped), bills }
}

/**
 * `getBill`, refused exactly like an unknown bill while the bill is hidden. The
 * id is checked (`billPath`) before any request, so a refused id costs no
 * upstream call.
 */
export async function getVisibleBill(
  billId: string,
  sessionCode?: string,
  signal?: AbortSignal,
  jurisdiction?: string,
): Promise<BillDetail> {
  const path = billPath(billId, '', sessionCode, jurisdiction)
  const [bill, hidden] = await Promise.all([getBill(billId, sessionCode, signal, jurisdiction), hiddenBillRefs(signal)])
  if (bill && billIsHidden(bill, hidden)) throw billNotFoundError(path, billId)
  return bill
}

/**
 * Throws unless the bill `billId` names (a measure number with or without a
 * session, or a UUID) is a bill a caller may see. `path` is the route the
 * caller is about to answer for, so a hidden or unknown bill is refused with
 * that route's own 404. Fails closed: a bill record that cannot be read is
 * that read's error, never a pass.
 */
export async function assertBillVisible(
  billId: string,
  path: string,
  sessionCode?: string,
  signal?: AbortSignal,
  jurisdiction?: string,
): Promise<void> {
  let bill: BillDetail
  let hidden: ReadonlySet<string>
  try {
    ;[bill, hidden] = await Promise.all([getBill(billId, sessionCode, signal, jurisdiction), hiddenBillRefs(signal)])
  } catch (err) {
    if (isNotFoundError(err)) throw billNotFoundError(path, billId)
    throw err
  }
  if (!bill || typeof bill !== 'object' || billIsHidden(bill, hidden)) throw billNotFoundError(path, billId)
}

/**
 * Run `read` for a bill route only once the bill is known to be visible. Both
 * start together; the visibility answer wins, so a hidden bill is refused the
 * same way whichever finishes first.
 */
export async function readVisibleBillRoute<T>(
  billId: string,
  path: string,
  read: () => Promise<T>,
  sessionCode?: string,
  signal?: AbortSignal,
  jurisdiction?: string,
): Promise<T> {
  const [gate, value] = await Promise.allSettled([
    assertBillVisible(billId, path, sessionCode, signal, jurisdiction),
    read(),
  ])
  if (gate.status === 'rejected') throw gate.reason
  if (value.status === 'rejected') throw value.reason
  return value.value
}
