import { autoLinkReceipts, db, type ExpenserDB, refreshSuggestions, unlinkReceiptsOf } from './db'
import { bodyLines, isPdf, parseEmail } from './email'
import { extractReceipt } from './receiptExtract'
import { merchantKey } from './suggest'
import type { Receipt, Transaction } from './types'

/** File name of the import record that holds transactions added from receipts. */
export const RECEIPT_IMPORT_NAME = 'Email receipts'
export const DEFAULT_RECEIPT_ACCOUNT = 'Email receipts'

export interface IncomingEmail {
  raw: Uint8Array
  /** Gmail's message id, for emails fetched from Gmail. */
  gmailId?: string
  /** Gmail's received time in milliseconds, used when the Date header is unreadable. */
  internalDate?: number
  /** For error messages, e.g. the .eml file name. */
  name?: string
}

/** Reads the text of a PDF attachment (pdf.js in the browser). */
export type PdfTextReader = (pdf: Uint8Array) => Promise<string[]>

export interface SaveResult {
  /** New receipts saved, including ones set aside below. */
  added: number
  /** Receipts linked to a charge automatically (new or older ones). */
  linked: number
  /** Emails that were already saved. */
  known: number
  /** Saved but set aside: no total found. */
  noTotal: number
  /** Saved but set aside: another email for the same order. */
  duplicates: number
  failed: string[]
}

/** Parse one email into a receipt (not saved). Falls back to PDF attachments when the body has no total. */
export async function readReceipt(email: IncomingEmail, pdfText?: PdfTextReader): Promise<Receipt> {
  const parsed = await parseEmail(email.raw, email.internalDate)
  let extracted = extractReceipt(parsed, bodyLines(parsed))
  if (extracted.total === null && pdfText) {
    for (const a of parsed.attachments.filter(isPdf)) {
      try {
        const fromPdf = extractReceipt(parsed, await pdfText(a.content))
        if (fromPdf.total !== null) {
          extracted = { ...fromPdf, orderNumber: extracted.orderNumber || fromPdf.orderNumber }
          break
        }
      } catch {
        // An unreadable PDF just means no total from it.
      }
    }
  }
  return {
    messageId: parsed.messageId,
    gmailId: email.gmailId ?? null,
    fromName: parsed.fromName,
    fromAddress: parsed.fromAddress,
    subject: parsed.subject,
    sentAt: parsed.sentAt,
    ...extracted,
    attachments: parsed.attachments.filter((a) => !a.inline).map((a) => a.filename || a.mimeType),
    size: email.raw.byteLength,
    transactionId: null,
    link: null,
    rejected: [],
    ignored: extracted.total === null ? 'no-total' : null,
    notes: '',
  }
}

/** Same order from the same merchant (a sale and its refund are different). */
function orderKey(r: Pick<Receipt, 'merchant' | 'orderNumber' | 'total'>): string | null {
  if (!r.orderNumber || r.total === null) return null
  return `${r.merchant.toLowerCase()}|${r.orderNumber.toLowerCase()}|${r.total < 0 ? 'refund' : 'sale'}`
}

/**
 * Save emails as receipts, skipping ones already saved, then link what can be
 * linked. Emails with no total, or that repeat an order already saved, are
 * kept but set aside.
 */
export async function saveEmails(emails: IncomingEmail[], database: ExpenserDB = db, pdfText?: PdfTextReader): Promise<SaveResult> {
  const result: SaveResult = { added: 0, linked: 0, known: 0, noTotal: 0, duplicates: 0, failed: [] }
  const read: { receipt: Receipt; raw: Uint8Array }[] = []
  // Parse before opening the database transaction: it would commit while we wait on non-database work.
  for (const email of emails) {
    try {
      read.push({ receipt: await readReceipt(email, pdfText), raw: email.raw })
    } catch (e) {
      result.failed.push(`${email.name ?? email.gmailId ?? 'An email'}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return database.transaction('rw', [database.receipts, database.originals, database.transactions, database.categories], async () => {
    const ids = read.map((r) => r.receipt.messageId)
    const seen = new Set((await database.receipts.where('messageId').anyOf(ids).toArray()).map((r) => r.messageId))
    const orders = new Set(
      (await database.receipts.filter((r) => !!r.orderNumber && r.ignored !== 'duplicate').toArray()).map(orderKey).filter(Boolean),
    )
    const fresh = read.filter(({ receipt }) => {
      if (seen.has(receipt.messageId)) {
        result.known++
        return false
      }
      seen.add(receipt.messageId)
      const key = orderKey(receipt)
      if (receipt.ignored === 'no-total') result.noTotal++
      else if (key && orders.has(key)) {
        receipt.ignored = 'duplicate'
        result.duplicates++
      }
      if (key) orders.add(key)
      return true
    })
    if (fresh.length) {
      const keys = await database.receipts.bulkAdd(
        fresh.map((f) => f.receipt),
        { allKeys: true },
      )
      await database.originals.bulkAdd(fresh.map((f, i) => ({ id: keys[i], raw: f.raw })))
    }
    result.added = fresh.length
    result.linked = await autoLinkReceipts(database)
    return result
  })
}

async function getReceipt(id: number, database: ExpenserDB): Promise<Receipt> {
  const r = await database.receipts.get(id)
  if (!r) throw new Error('That receipt no longer exists.')
  return r
}

/** Delete a transaction that was added from a receipt, and unlink anything pointing at it. */
async function removeAddedTransaction(id: number, database: ExpenserDB): Promise<void> {
  await database.transactions.delete(id)
  await unlinkReceiptsOf([id], database)
}

/** Link a receipt to a charge by hand. A transaction added from this receipt is replaced by the charge. */
export async function linkReceipt(receiptId: number, transactionId: number, database: ExpenserDB = db): Promise<void> {
  await database.transaction('rw', [database.receipts, database.transactions, database.categories], async () => {
    const r = await getReceipt(receiptId, database)
    const replacing = r.link === 'added' && r.transactionId !== null && r.transactionId !== transactionId
    if (replacing) {
      // Keep what was already decided about this purchase: its category and notes.
      const [added, target] = await database.transactions.bulkGet([r.transactionId!, transactionId])
      if (added && target) {
        const carry: Partial<Transaction> = {}
        if (!target.categoryId && added.categoryId) carry.categoryId = added.categoryId
        if (!target.notes && added.notes) carry.notes = added.notes
        if (Object.keys(carry).length) await database.transactions.update(transactionId, carry)
      }
      await removeAddedTransaction(r.transactionId!, database)
    }
    await database.receipts.update(receiptId, {
      transactionId,
      link: 'manual',
      ignored: null,
      rejected: r.rejected.filter((id) => id !== transactionId),
    })
    if (replacing) await refreshSuggestions(database)
  })
}

/**
 * Unlink a receipt. A charge it was matched to is never matched to it again
 * automatically; a transaction that was added from it is deleted.
 */
export async function unlinkReceipt(receiptId: number, database: ExpenserDB = db): Promise<void> {
  await database.transaction('rw', [database.receipts, database.transactions, database.categories], async () => {
    const r = await getReceipt(receiptId, database)
    if (r.transactionId === null) return
    if (r.link === 'added') {
      await removeAddedTransaction(r.transactionId, database)
      await refreshSuggestions(database)
    } else {
      await database.receipts.update(receiptId, { transactionId: null, link: null, rejected: [...r.rejected, r.transactionId] })
    }
  })
}

/** Record a receipt as its own transaction, for purchases paid with an account you don't import. */
export async function addReceiptAsTransaction(
  receiptId: number,
  options: { account: string; categoryId: string | null },
  database: ExpenserDB = db,
): Promise<number> {
  return database.transaction('rw', [database.receipts, database.transactions, database.imports, database.categories], async () => {
    const r = await getReceipt(receiptId, database)
    if (r.total === null) throw new Error('Enter the total first.')
    if (r.transactionId !== null) throw new Error('This receipt is already linked to a transaction.')
    const account = options.account.trim() || DEFAULT_RECEIPT_ACCOUNT
    let record = await database.imports.filter((i) => i.fileName === RECEIPT_IMPORT_NAME && i.account === account).first()
    if (!record) {
      const fields = { fileName: RECEIPT_IMPORT_NAME, account, importedAt: new Date().toISOString(), added: 0, duplicates: 0 }
      record = { ...fields, id: (await database.imports.add(fields)) as number }
    }
    const txn: Transaction = {
      importId: record.id!,
      account,
      date: r.date,
      description: r.merchant,
      amount: r.total,
      categoryId: options.categoryId,
      suggestedId: null,
      suggestionSource: null,
      notes: '',
      merchantKey: merchantKey(r.merchant),
      fingerprint: `${account.toLowerCase()}|receipt|${r.messageId}`,
    }
    const id = (await database.transactions.add(txn)) as number
    await database.imports.update(record.id!, { added: record.added + 1 })
    await database.receipts.update(receiptId, { transactionId: id, link: 'added', ignored: null })
    await refreshSuggestions(database)
    return id
  })
}

export type ReceiptEdit = Partial<Pick<Receipt, 'merchant' | 'date' | 'total' | 'tax' | 'orderNumber' | 'notes'>>

/** Correct what was read from the email. A transaction added from the receipt follows along. */
export async function updateReceipt(receiptId: number, edit: ReceiptEdit, database: ExpenserDB = db): Promise<void> {
  await database.transaction('rw', [database.receipts, database.transactions, database.categories], async () => {
    const r = await getReceipt(receiptId, database)
    const next = { ...r, ...edit }
    const changes: Partial<Receipt> = { ...edit }
    if (r.ignored === 'no-total' && next.total !== null) changes.ignored = null
    await database.receipts.update(receiptId, changes)
    if (r.link === 'added' && r.transactionId !== null && next.total !== null) {
      await database.transactions.update(r.transactionId, {
        date: next.date,
        amount: next.total,
        description: next.merchant,
        merchantKey: merchantKey(next.merchant),
      })
      await refreshSuggestions(database)
    }
    await autoLinkReceipts(database)
  })
}

/** Set receipts aside (or bring them back). Linked receipts are left alone. */
export async function setIgnored(ids: number[], ignored: boolean, database: ExpenserDB = db): Promise<void> {
  await database.transaction('rw', [database.receipts, database.transactions, database.categories], async () => {
    const rows = (await database.receipts.bulkGet(ids)).filter((r): r is Receipt => !!r && r.transactionId === null)
    await database.receipts.bulkUpdate(
      rows.map((r) => ({ key: r.id!, changes: { ignored: ignored ? ('user' as const) : r.total === null ? ('no-total' as const) : null } })),
    )
    if (!ignored) await autoLinkReceipts(database)
  })
}

/** Delete receipts and their saved emails. Transactions are kept. */
export async function deleteReceipts(ids: number[], database: ExpenserDB = db): Promise<void> {
  await database.transaction('rw', database.receipts, database.originals, async () => {
    await database.receipts.bulkDelete(ids)
    await database.originals.bulkDelete(ids)
  })
}

export async function getOriginal(id: number, database: ExpenserDB = db): Promise<Uint8Array | undefined> {
  return (await database.originals.get(id))?.raw
}
