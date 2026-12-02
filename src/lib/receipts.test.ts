import Dexie from 'dexie'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { emailBytes, tableHtml, type TestEmail } from '../test/email'
import { detectColumns, readCsv, toRows } from './csv'
import {
  clearAll,
  deleteImport,
  ensureBuiltins,
  exportBackup,
  ExpenserDB,
  importRows,
  parseBackup,
  restoreBackup,
  setCategory,
  setSetting,
} from './db'
import { candidatesFor, merchantMatches, merchantTokens, planAutoLinks } from './receiptMatch'
import {
  addReceiptAsTransaction,
  deleteReceipts,
  getOriginal,
  linkReceipt,
  RECEIPT_IMPORT_NAME,
  saveEmails,
  setIgnored,
  unlinkReceipt,
  updateReceipt,
} from './receipts'
import { summarize } from './summary'
import type { Receipt, Transaction } from './types'

let database: ExpenserDB
let n = 0

beforeEach(async () => {
  database = new ExpenserDB(`receipts-test-${n++}`)
  await ensureBuiltins(database)
})

afterEach(async () => {
  await database.delete()
})

function receiptEmail(over: Partial<TestEmail> & { total?: string; order?: string } = {}): TestEmail {
  const { total = '$43.58', order = '112-1234567-7654321', ...rest } = over
  return {
    from: '"Amazon.com" <auto-confirm@amazon.com>',
    subject: `Your Amazon.com order #${order}`,
    date: 'Tue, 03 Mar 2026 12:00:00 +0000',
    html: tableHtml([
      ['Items Subtotal:', '$39.98'],
      ['Estimated tax to be collected:', '$3.60'],
      ['Order Total:', total],
    ]),
    ...rest,
  }
}

const CARD_CSV = `Date,Description,Amount
2026-03-04,AMZN Mktp US*2K3AB1,-43.58
2026-03-05,STARBUCKS #8822 SEATTLE,-6.75
2026-03-09,DELTA AIR LINES,-289.00
2026-03-10,PAYMENT THANK YOU,500.00`

async function importCard(csv = CARD_CSV, account = 'Visa') {
  const t = readCsv(csv)
  return importRows('card.csv', account, toRows(t, detectColumns(t.headers), 'auto').rows, database)
}

const save = (...emails: TestEmail[]) => saveEmails(emails.map((e) => ({ raw: emailBytes(e) })), database)
const receipts = () => database.receipts.toArray()
const txnBy = async (prefix: string) => (await database.transactions.filter((t) => t.description.startsWith(prefix)).first())!

describe('merchant matching', () => {
  it('recognizes the merchant in card descriptions, including statement abbreviations', () => {
    const amazon = merchantTokens({ merchant: 'Amazon', fromAddress: 'auto-confirm@amazon.com' })
    expect(merchantMatches(amazon, 'AMZN Mktp US*2K3AB1')).toBe(true)
    expect(merchantMatches(amazon, 'AMAZON.COM*2K3AB')).toBe(true)
    expect(merchantMatches(amazon, 'STARBUCKS #8822')).toBe(false)
    const joes = merchantTokens({ merchant: "Joe's Coffee", fromAddress: 'receipts@messaging.squareup.com' })
    expect(merchantMatches(joes, 'SQ *JOES COFFEE SEATTLE')).toBe(true)
  })
})

describe('planAutoLinks', () => {
  const txn = (id: number, date: string, description: string, amount: number): Transaction => ({
    id, importId: 1, account: 'Visa', date, description, amount, categoryId: null, suggestedId: null,
    suggestionSource: null, notes: '', merchantKey: '', fingerprint: String(id),
  })
  const receipt = (id: number, merchant: string, date: string, total: number, over: Partial<Receipt> = {}): Receipt => ({
    id, messageId: String(id), gmailId: null, fromName: merchant, fromAddress: `x@${merchant.toLowerCase()}.com`, subject: '',
    sentAt: '', merchant, date, total, tax: null, orderNumber: '', attachments: [], size: 0, transactionId: null, link: null,
    rejected: [], ignored: null, notes: '', ...over,
  })

  it('links by amount, date and merchant, closest date first', () => {
    const links = planAutoLinks(
      [receipt(1, 'Lyft', '2026-03-03', 12.5), receipt(2, 'Lyft', '2026-03-10', 12.5)],
      [txn(10, '2026-03-11', 'LYFT *RIDE', 12.5), txn(11, '2026-03-04', 'LYFT *RIDE', 12.5)],
    )
    expect(links).toEqual(expect.arrayContaining([{ receiptId: 2, transactionId: 10 }, { receiptId: 1, transactionId: 11 }]))
  })

  it('never links automatically without a merchant match, even when the amount is unique', () => {
    // Same amount, same day, different coffee shop: offered as a candidate, not linked.
    const r = receipt(1, "Joe's Coffee", '2026-03-03', 6.75)
    const charges = [txn(10, '2026-03-03', 'STARBUCKS #8822', 6.75)]
    expect(planAutoLinks([r], charges)).toEqual([])
    expect(candidatesFor(r, charges).map((c) => [c.transaction.id, c.merchant])).toEqual([[10, false]])
  })

  it('skips charges the user unlinked, ones outside the date window, and ignored receipts', () => {
    expect(planAutoLinks([receipt(1, 'Lyft', '2026-03-03', 12.5, { rejected: [10] })], [txn(10, '2026-03-04', 'LYFT', 12.5)])).toEqual([])
    expect(planAutoLinks([receipt(1, 'Lyft', '2026-03-03', 12.5)], [txn(10, '2026-04-30', 'LYFT', 12.5)])).toEqual([])
    expect(planAutoLinks([receipt(1, 'Lyft', '2026-03-03', 12.5, { ignored: 'user' })], [txn(10, '2026-03-04', 'LYFT', 12.5)])).toEqual([])
  })

  it('offers same-amount charges as candidates even when it will not link them', () => {
    const cands = candidatesFor(receipt(1, 'Acme', '2026-03-03', 19.99), [
      txn(10, '2026-03-20', 'PURCHASE', 19.99),
      txn(11, '2026-03-04', 'ACME TOOLS', 19.99),
      txn(12, '2026-03-04', 'OTHER', 20),
    ])
    expect(cands.map((c) => c.transaction.id)).toEqual([11, 10])
  })
})

describe('saving receipts', () => {
  it('stores the receipt and original email, and skips emails already saved', async () => {
    const email = receiptEmail({ messageId: 'abc@amazon.com' })
    const first = await save(email)
    expect(first).toMatchObject({ added: 1, known: 0, noTotal: 0, duplicates: 0, linked: 0 })
    const [r] = await receipts()
    expect(r).toMatchObject({ merchant: 'Amazon', total: 43.58, tax: 3.6, date: '2026-03-03', messageId: 'abc@amazon.com', ignored: null })
    expect(new TextDecoder().decode(await getOriginal(r.id!, database))).toContain('Subject: Your Amazon.com order')
    expect(await save(email)).toMatchObject({ added: 0, known: 1 })
  })

  it('sets aside emails with no total and repeat emails for the same order', async () => {
    const result = await save(
      receiptEmail(),
      receiptEmail({ subject: 'Your invoice for order #112-1234567-7654321' }),
      { from: 'Shop <news@shop.com>', subject: 'Your next order ships free', html: '<p>Sale!</p>' },
    )
    expect(result).toMatchObject({ added: 3, noTotal: 1, duplicates: 1 })
    expect((await receipts()).map((r) => r.ignored)).toEqual([null, 'duplicate', 'no-total'])
  })

  it('uses a PDF attachment when the email body has no total', async () => {
    const email: TestEmail = {
      from: 'Acme Hosting <billing@acmehosting.com>',
      subject: 'Your invoice is attached',
      text: 'Hi, your invoice for March is attached. Thanks!',
      attachments: [{ filename: 'invoice-2041.pdf', mimeType: 'application/pdf', content: new TextEncoder().encode('%PDF-fake') }],
    }
    const pdfText = async () => ['Invoice number: INV-2041', 'Subtotal $20.00', 'Total due $20.00']
    await saveEmails([{ raw: emailBytes(email) }], database, pdfText)
    const [r] = await receipts()
    expect(r).toMatchObject({ merchant: 'Acme Hosting', total: 20, orderNumber: 'INV-2041', attachments: ['invoice-2041.pdf'], ignored: null })
  })

  it('reports emails that cannot be read without failing the rest', async () => {
    const notEmail = new TextEncoder().encode('Date,Description,Amount\n2026-01-01,Coffee,-5.00')
    const result = await saveEmails([{ raw: notEmail, name: 'card.csv' }, { raw: emailBytes(receiptEmail()) }], database)
    expect(result.added).toBe(1)
    expect(result.failed).toEqual(['card.csv: this does not look like an email (no From, Subject or Date header).'])
  })
})

describe('linking receipts to charges', () => {
  it('links new receipts to charges already imported', async () => {
    await importCard()
    expect(await save(receiptEmail())).toMatchObject({ linked: 1 })
    const [r] = await receipts()
    expect(r).toMatchObject({ link: 'auto', transactionId: (await txnBy('AMZN')).id })
  })

  it('links saved receipts when the card statement is imported later', async () => {
    await save(receiptEmail())
    await importCard()
    expect((await receipts())[0]).toMatchObject({ link: 'auto', transactionId: (await txnBy('AMZN')).id })
  })

  it('does not re-link a charge the user unlinked', async () => {
    await importCard()
    await save(receiptEmail())
    const [r] = await receipts()
    await unlinkReceipt(r.id!, database)
    await importCard('Date,Description,Amount\n2026-03-20,OTHER,-1.00')
    expect((await receipts())[0]).toMatchObject({ transactionId: null, link: null, rejected: [r.transactionId] })
  })

  it('goes back to needing a match when the linked import is deleted', async () => {
    const rec = await importCard()
    await save(receiptEmail())
    await deleteImport(rec.id!, database)
    expect((await receipts())[0]).toMatchObject({ transactionId: null, link: null })
  })

  it('ignores card payments and transfers', async () => {
    await importCard('Date,Description,Amount\n2026-03-04,ACME CORP ONLINE TRANSFER,-120.00')
    await setCategory([(await txnBy('ACME')).id!], 'transfer', database)
    await save(receiptEmail({ from: 'Acme Corp <billing@acmecorp.com>', subject: 'Receipt', total: '$120.00', order: '1' }))
    expect((await receipts())[0].transactionId).toBeNull()
    // The same charge links once it is categorized as a purchase.
    await setCategory([(await txnBy('ACME')).id!], 'sc-18', database)
    await importCard('Date,Description,Amount\n2026-03-20,OTHER,-1.00')
    expect((await receipts())[0].transactionId).toBe((await txnBy('ACME')).id)
  })
})

describe('adding a receipt as a transaction', () => {
  it('creates a categorized transaction that counts in the summary', async () => {
    await save(receiptEmail())
    const [r] = await receipts()
    const id = await addReceiptAsTransaction(r.id!, { account: 'Cash', categoryId: 'sc-18' }, database)
    const t = await database.transactions.get(id)
    expect(t).toMatchObject({ account: 'Cash', date: '2026-03-03', description: 'Amazon', amount: 43.58, categoryId: 'sc-18' })
    expect(await database.imports.get(t!.importId)).toMatchObject({ fileName: RECEIPT_IMPORT_NAME, account: 'Cash', added: 1 })
    expect((await receipts())[0]).toMatchObject({ link: 'added', transactionId: id })
    const summary = summarize(await database.transactions.toArray(), await database.categories.toArray(), '2026')
    expect(summary.groups.find((g) => g.group === 'Schedule C')?.total).toBe(43.58)
  })

  it('keeps the transaction in step with corrections to the receipt', async () => {
    await save(receiptEmail())
    const [r] = await receipts()
    const id = await addReceiptAsTransaction(r.id!, { account: '', categoryId: null }, database)
    await updateReceipt(r.id!, { total: 45, merchant: 'Amazon Business' }, database)
    expect(await database.transactions.get(id)).toMatchObject({ amount: 45, description: 'Amazon Business', account: 'Email receipts' })
  })

  it('removes the added transaction when unlinked, or when switched to an imported charge', async () => {
    await save(receiptEmail())
    const [r] = await receipts()
    const added = await addReceiptAsTransaction(r.id!, { account: 'Cash', categoryId: null }, database)
    await unlinkReceipt(r.id!, database)
    expect(await database.transactions.get(added)).toBeUndefined()

    const again = await addReceiptAsTransaction(r.id!, { account: 'Cash', categoryId: 'sc-18' }, database)
    await importCard()
    const charge = await txnBy('AMZN')
    await linkReceipt(r.id!, charge.id!, database)
    expect(await database.transactions.get(again)).toBeUndefined()
    expect((await receipts())[0]).toMatchObject({ link: 'manual', transactionId: charge.id })
    // The category picked for the added transaction moves to the imported charge.
    expect((await database.transactions.get(charge.id!))?.categoryId).toBe('sc-18')
  })
})

describe('editing, ignoring and deleting', () => {
  it('a corrected total brings a receipt back and links it', async () => {
    await importCard()
    await save({ from: 'Delta <receipts@delta.com>', subject: 'Your trip receipt', text: 'Thanks for flying with us.' })
    const [r] = await receipts()
    expect(r.ignored).toBe('no-total')
    await updateReceipt(r.id!, { total: 289, date: '2026-03-08' }, database)
    expect((await receipts())[0]).toMatchObject({ ignored: null, link: 'auto', transactionId: (await txnBy('DELTA')).id })
  })

  it('ignores and restores receipts', async () => {
    await save(receiptEmail())
    const [r] = await receipts()
    await setIgnored([r.id!], true, database)
    await importCard()
    expect((await receipts())[0]).toMatchObject({ ignored: 'user', transactionId: null })
    await setIgnored([r.id!], false, database)
    expect((await receipts())[0]).toMatchObject({ ignored: null, link: 'auto' })
  })

  it('deleting a receipt removes its saved email but keeps transactions', async () => {
    await importCard()
    await save(receiptEmail())
    const [r] = await receipts()
    await deleteReceipts([r.id!], database)
    expect(await database.receipts.count()).toBe(0)
    expect(await getOriginal(r.id!, database)).toBeUndefined()
    expect(await database.transactions.count()).toBe(4)
  })
})

describe('backup with receipts', () => {
  it('round-trips receipts and original emails', async () => {
    await importCard()
    await save(receiptEmail())
    await setSetting('googleClientId', 'abc.apps.googleusercontent.com', database)
    await setSetting('gmailLastSync', '2026-03-10T00:00:00Z', database)
    const [r] = await receipts()
    const original = await getOriginal(r.id!, database)
    const json = JSON.stringify(await exportBackup(database))

    await clearAll(database)
    expect(await database.receipts.count()).toBe(0)
    expect(await database.settings.count()).toBe(0)

    await restoreBackup(parseBackup(json), database)
    expect(await receipts()).toEqual([r])
    expect(await getOriginal(r.id!, database)).toEqual(original)
    expect(await database.settings.get('googleClientId')).toBeDefined()
    expect(await database.settings.get('gmailLastSync')).toBeUndefined()
  })

  it('still restores backups made before receipts existed', async () => {
    await importCard()
    const v1 = { ...(await exportBackup(database)), version: 1 }
    delete (v1 as { receipts?: unknown }).receipts
    delete (v1 as { originals?: unknown }).originals
    await save(receiptEmail())
    await restoreBackup(parseBackup(JSON.stringify(v1)), database)
    expect(await database.transactions.count()).toBe(4)
    expect(await database.receipts.count()).toBe(0)
  })
})

describe('upgrading an existing browser database', () => {
  it('keeps transactions from before receipts existed', async () => {
    const name = `upgrade-test-${n++}`
    const old = new Dexie(name)
    old.version(1).stores({
      categories: 'id, group',
      transactions: '++id, importId, categoryId, fingerprint, merchantKey, date',
      imports: '++id',
    })
    await old.table('imports').add({ fileName: 'old.csv', account: 'Visa', importedAt: '2026-01-01T00:00:00Z', added: 1, duplicates: 0 })
    await old.table('transactions').add({
      importId: 1, account: 'Visa', date: '2026-03-04', description: 'AMZN Mktp US', amount: 43.58, categoryId: 'sc-18',
      suggestedId: null, suggestionSource: null, notes: '', merchantKey: 'amzn mktp us', fingerprint: 'x',
    })
    old.close()

    const upgraded = new ExpenserDB(name)
    try {
      expect(await upgraded.transactions.count()).toBe(1)
      await saveEmails([{ raw: emailBytes(receiptEmail()) }], upgraded)
      expect((await upgraded.receipts.toArray())[0]).toMatchObject({ link: 'auto', transactionId: 1 })
    } finally {
      await upgraded.delete()
    }
  })
})
