import { daysBetween } from './receiptExtract'
import type { Receipt, Transaction } from './types'

// Pairs receipts with the card or bank charges that paid for them. A charge
// is a candidate when its amount is the receipt's total to the cent and it
// posted shortly before or after the purchase date. Links are only made
// automatically when the merchant name matches too; other candidates are
// offered for the user to confirm, since a wrong link is worse than none.

/** Days a charge may post before / after the purchase date and still be offered as a match. */
export const WINDOW = { before: 5, after: 30 }
/** Tighter window for linking without asking. */
const AUTO = { before: 3, after: 21 }

const STOP = new Set([
  'the', 'inc', 'llc', 'ltd', 'corp', 'company', 'com', 'www', 'store', 'shop', 'online', 'and', 'of', 'usa',
  'receipts', 'orders', 'order', 'payments', 'services',
])

// How some merchants appear on card statements.
const ALIASES: Record<string, string[]> = {
  amazon: ['amzn'],
  microsoft: ['msft'],
  walmart: ['wmt', 'wal mart'],
  google: ['goog'],
  doordash: ['dd doordash', 'dd *'],
}

function squash(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** Words that identify the merchant: from its name and the sender's domain. */
export function merchantTokens(r: Pick<Receipt, 'merchant' | 'fromAddress'>): string[] {
  const domain = r.fromAddress.split('@')[1] ?? ''
  const domainLabel = domain.split('.').slice(-2, -1)[0] ?? ''
  const words = `${r.merchant} ${domainLabel}`
    .toLowerCase()
    .replace(/['’]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !STOP.has(w))
  const joined = squash(r.merchant)
  const tokens = new Set(joined.length >= 3 ? [joined, ...words] : words)
  for (const t of [...tokens]) for (const alias of ALIASES[t] ?? []) tokens.add(squash(alias))
  return [...tokens].filter(Boolean)
}

export function merchantMatches(tokens: string[], description: string): boolean {
  const d = squash(description)
  return tokens.some((t) => d.includes(t))
}

export interface Candidate {
  transaction: Transaction
  /** Days from the purchase date to the charge (positive = charged later). */
  days: number
  merchant: boolean
}

function inWindow(days: number, w: { before: number; after: number }): boolean {
  return days >= -w.before && days <= w.after
}

/** Charges that could have paid for this receipt, best first. */
export function candidatesFor(receipt: Receipt, transactions: Transaction[]): Candidate[] {
  if (receipt.total === null || receipt.total === 0 || !/^\d{4}-\d{2}-\d{2}$/.test(receipt.date)) return []
  const tokens = merchantTokens(receipt)
  const out: Candidate[] = []
  for (const t of transactions) {
    if (Math.abs(t.amount - receipt.total) >= 0.005 || !/^\d{4}-\d{2}-\d{2}$/.test(t.date)) continue
    const days = daysBetween(receipt.date, t.date)
    if (!inWindow(days, WINDOW)) continue
    out.push({ transaction: t, days, merchant: merchantMatches(tokens, t.description) })
  }
  return out.sort((a, b) => Number(b.merchant) - Number(a.merchant) || Math.abs(a.days) - Math.abs(b.days))
}

export interface PlannedLink {
  receiptId: number
  transactionId: number
}

/**
 * Links to make automatically. `transactions` should already leave out
 * transfers and payments; charges that already have a receipt are skipped.
 */
export function planAutoLinks(receipts: Receipt[], transactions: Transaction[]): PlannedLink[] {
  const taken = new Set(receipts.flatMap((r) => (r.transactionId === null ? [] : [r.transactionId])))
  const free = transactions.filter((t) => t.id !== undefined && !taken.has(t.id))
  const open = receipts.filter((r) => r.id !== undefined && r.transactionId === null && !r.ignored)

  const pairs: { receiptId: number; transactionId: number; distance: number }[] = []
  for (const r of open) {
    const rejected = new Set(r.rejected)
    for (const c of candidatesFor(r, free)) {
      if (c.merchant && inWindow(c.days, AUTO) && !rejected.has(c.transaction.id!)) {
        pairs.push({ receiptId: r.id!, transactionId: c.transaction.id!, distance: Math.abs(c.days) })
      }
    }
  }
  // Closest dates first, so repeat purchases (two $12.50 rides) pair up in order.
  pairs.sort((a, b) => a.distance - b.distance)

  const usedReceipts = new Set<number>()
  const usedTxns = new Set<number>()
  const links: PlannedLink[] = []
  for (const p of pairs) {
    if (usedReceipts.has(p.receiptId) || usedTxns.has(p.transactionId)) continue
    usedReceipts.add(p.receiptId)
    usedTxns.add(p.transactionId)
    links.push({ receiptId: p.receiptId, transactionId: p.transactionId })
  }
  return links
}
