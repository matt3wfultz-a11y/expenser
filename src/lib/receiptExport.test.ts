import { unzipSync, strFromU8 } from 'fflate'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { emailBytes, tableHtml } from '../test/email'
import { detectColumns, readCsv, toRows } from './csv'
import { ensureBuiltins, ExpenserDB, importRows, setCategory } from './db'
import { buildReceiptsZip, emailHtml, safeName, stripRemoteContent } from './receiptExport'
import { saveEmails } from './receipts'

describe('stripRemoteContent', () => {
  it('removes images, stylesheets and backgrounds that load from the web, but keeps links', () => {
    const html =
      '<link rel="stylesheet" href="https://x.com/a.css"><style>@import url(https://x.com/b.css); .h{background:url("https://x.com/bg.png") no-repeat}</style>' +
      '<img src="https://track.example.com/open.gif?u=1" width=1><img src=//cdn.example.com/logo.png><img src="data:image/png;base64,AAAA">' +
      '<td background="http://x.com/t.png"></td><svg><image xlink:href="https://x.com/s.png"/></svg>' +
      '<a href="https://shop.example.com/orders/1">View order</a>'
    const out = stripRemoteContent(html)
    expect(out).not.toMatch(/x\.com|track\.example|cdn\.example/)
    expect(out).toContain('<a href="https://shop.example.com/orders/1">View order</a>')
    expect(out).toContain('src="data:image/png;base64,AAAA"')
  })

  it('keeps remote content when asked', () => {
    const email = { html: '<img src="https://cdn.example.com/logo.png">', text: '', attachments: [] }
    expect(emailHtml(email)).toBe('<img src="">')
    expect(emailHtml(email, true)).toBe(email.html)
  })

  it('shows plain-text emails as escaped text', () => {
    expect(emailHtml({ html: '', text: 'Total <b>$5</b>', attachments: [] })).toContain('Total &lt;b&gt;$5&lt;/b&gt;')
  })
})

describe('safeName', () => {
  it('makes text safe for file names', () => {
    expect(safeName('2026-03-03 A/B: "Shop" <x>?')).toBe('2026-03-03 A B Shop x')
    expect(safeName('...')).toBe('receipt')
  })
})

describe('buildReceiptsZip', () => {
  let database: ExpenserDB
  let n = 0
  beforeEach(async () => {
    database = new ExpenserDB(`export-test-${n++}`)
    await ensureBuiltins(database)
  })
  afterEach(async () => {
    await database.delete()
  })

  it('files receipts by category with the original email, a readable page, attachments and an index', async () => {
    const t = readCsv('Date,Description,Amount\n2026-03-04,STAPLES 00123,-129.90')
    await importRows('card.csv', 'Visa', toRows(t, detectColumns(t.headers), 'auto').rows, database)
    await setCategory([(await database.transactions.toCollection().first())!.id!], 'sc-18', database)
    await saveEmails(
      [
        {
          raw: emailBytes({
            from: 'Staples <orders@staples.com>',
            subject: 'Your Staples order #7781234',
            html: tableHtml([['Order Total', '$129.90']]),
            attachments: [{ filename: 'receipt.pdf', mimeType: 'application/pdf', content: new TextEncoder().encode('%PDF-1.4 fake') }],
          }),
        },
        { raw: emailBytes({ from: 'Cafe <hi@cafe.com>', subject: 'Receipt', text: 'Total $4.50' }) },
        { raw: emailBytes({ from: 'News <n@news.com>', subject: 'Your order news', text: 'Nothing to see' }) },
      ],
      database,
    )
    const zip = unzipSync(await buildReceiptsZip(await database.receipts.toArray(), await database.transactions.toArray(), await database.categories.toArray(), database))
    expect(Object.keys(zip).sort()).toEqual([
      'Not linked to a charge/2026-03-03 Cafe 4.50.eml',
      'Not linked to a charge/2026-03-03 Cafe 4.50.html',
      'Sch C 18 Office expense/2026-03-03 Staples 129.90 - receipt.pdf',
      'Sch C 18 Office expense/2026-03-03 Staples 129.90.eml',
      'Sch C 18 Office expense/2026-03-03 Staples 129.90.html',
      'receipts.csv',
    ])
    const csv = strFromU8(zip['receipts.csv'])
    expect(csv.split('\r\n')[0]).toBe(
      'Date,Merchant,Total,Tax,Order number,Charge date,Charge description,Account,Category,Form,Line,Email from,Email subject,Notes,Files',
    )
    expect(csv).toContain('2026-03-03,Staples,129.90,,7781234,2026-03-04,STAPLES 00123,Visa,Office expense,Schedule C,18,orders@staples.com')
    expect(strFromU8(zip['Not linked to a charge/2026-03-03 Cafe 4.50.html'])).toContain('<b>Subject:</b> Receipt')
  })
})
