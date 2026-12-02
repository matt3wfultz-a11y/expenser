import Papa from 'papaparse'
import { taxTarget, toMap } from './categories'
import { round2 } from './csv'
import type { Summary } from './summary'
import type { Category, Receipt, Transaction } from './types'

/** Stop spreadsheet apps from treating text cells as formulas. */
export function safeText(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
}

/** "Amazon order 112-123…", one per receipt linked to the transaction. */
function receiptLabels(receipts: Receipt[]): Map<number, string> {
  const labels = new Map<number, string[]>()
  for (const r of receipts) {
    if (r.transactionId === null) continue
    const list = labels.get(r.transactionId) ?? []
    list.push(r.orderNumber ? `${r.merchant} order ${r.orderNumber}` : `${r.merchant} email ${r.date}`)
    labels.set(r.transactionId, list)
  }
  return new Map([...labels].map(([id, l]) => [id, l.join('; ')]))
}

export function transactionsCsv(transactions: Transaction[], categories: Category[], receipts: Receipt[] = []): string {
  const map = toMap(categories)
  const receiptFor = receiptLabels(receipts)
  const rows = [...transactions]
    .sort((a, b) => a.date.localeCompare(b.date) || (a.id ?? 0) - (b.id ?? 0))
    .map((t) => {
      const c = t.categoryId ? map.get(t.categoryId) : undefined
      const target = c ? taxTarget(c, map) : undefined
      return {
        Date: t.date,
        Description: safeText(t.description),
        Amount: t.amount.toFixed(2),
        Account: safeText(t.account),
        Category: c ? safeText(c.name) : '',
        Form: target?.line ? target.group : '',
        Line: target?.line ?? '',
        'Deductible %': c ? String(c.deductiblePct) : '',
        'Deductible amount': c ? round2((t.amount * c.deductiblePct) / 100).toFixed(2) : '',
        Notes: safeText(t.notes),
        Receipt: safeText(receiptFor.get(t.id!) ?? ''),
      }
    })
  return Papa.unparse(rows, { newline: '\r\n' })
}

export function summaryCsv(summary: Summary): string {
  const rows: Record<string, string>[] = []
  for (const g of summary.groups) {
    for (const l of g.lines) {
      for (const p of l.parts) {
        rows.push({
          Form: l.target.line ? g.group : '',
          Line: l.target.line ?? '',
          'Line name': l.target.line ? l.target.name : '',
          Category: safeText(p.category.name),
          Transactions: String(p.count),
          Total: p.total.toFixed(2),
          'Deductible %': String(p.category.deductiblePct),
          'Deductible amount': p.deductible.toFixed(2),
        })
      }
    }
  }
  return Papa.unparse(rows, { newline: '\r\n' })
}

export function download(fileName: string, content: string, type = 'text/csv;charset=utf-8'): void {
  saveBlob(fileName, new Blob([content], { type }))
}

export function downloadBytes(fileName: string, content: Uint8Array, type = 'application/octet-stream'): void {
  saveBlob(fileName, new Blob([content as Uint8Array<ArrayBuffer>], { type }))
}

function saveBlob(fileName: string, blob: Blob): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
