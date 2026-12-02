import { describe, expect, it } from 'vitest'
import { emailBytes, tableHtml, type TestEmail } from '../test/email'
import { bodyLines, htmlToText, parseEmail } from './email'
import {
  cleanDisplayName,
  extractReceipt,
  findAmounts,
  findDate,
  findMerchant,
  findOrderNumber,
  findTotal,
  nameFromAddress,
  pairColumns,
} from './receiptExtract'

async function extract(e: TestEmail) {
  const email = await parseEmail(emailBytes(e))
  return extractReceipt(email, bodyLines(email))
}

describe('htmlToText', () => {
  it('keeps table cells of a row on one line and drops styles, comments and hidden padding', () => {
    const lines = htmlToText(
      '<html><head><style>.x{color:red}</style></head><body><!-- tracking --><table><tr><td>Order Total:</td><td>&#36;43.58</td></tr>' +
        '<tr><td>Tax</td><td>$3.58&zwnj;</td></tr></table><p>Thanks&nbsp;&amp; bye<br>See&nbsp;you</p></body></html>',
    )
    expect(lines).toEqual(['Order Total: $43.58', 'Tax $3.58', 'Thanks & bye', 'See you'])
  })
})

describe('findAmounts', () => {
  it('reads dollar amounts and bare amounts with cents, but not order numbers, dates or percentages', () => {
    const values = (s: string) => findAmounts(s).map((a) => a.value)
    expect(values('Total $1,234.56')).toEqual([1234.56])
    expect(values('Total: $45')).toEqual([45])
    expect(values('Total 45.00 USD')).toEqual([45])
    expect(values('Total:45.00')).toEqual([45])
    expect(values('Order #112-1234567 placed 2026')).toEqual([])
    expect(values('Tax rate 8.25%')).toEqual([])
    expect(values('Date 03.14.2026')).toEqual([])
  })
})

describe('pairColumns', () => {
  it('pairs a label with the amount on the next line', () => {
    expect(pairColumns(['Payment summary', 'Total', '$43.58', 'Thanks'])).toEqual(['Payment summary', 'Total $43.58', 'Thanks'])
  })
  it('pairs a column of labels with a column of amounts', () => {
    expect(pairColumns(['Subtotal', 'Tax', 'Total', '$40.00', '$3.58', '$43.58'])).toEqual([
      'Subtotal $40.00',
      'Tax $3.58',
      'Total $43.58',
    ])
  })
})

describe('findTotal', () => {
  it('prefers what was charged over order totals, and order totals over a bare total', () => {
    expect(findTotal(['Item total $19.99', 'Total $50.00', 'Gift card -$10.00', 'Order Total $50.00', 'Amount charged $40.00'])).toBe(40)
    expect(findTotal(['Item total $19.99', 'Item total $23.59', 'Total $43.58'])).toBe(43.58)
  })
  it('ignores subtotals, savings, tax lines and zero balances', () => {
    expect(findTotal(['Subtotal $50.00', 'You saved $10.00', 'Total before tax $40.00', 'Total $43.20'])).toBe(43.2)
    expect(findTotal(['Total $45.00', 'Amount paid $45.00', 'Amount due $0.00'])).toBe(45)
  })
  it('only reads the words right before the amount', () => {
    expect(findTotal(['Earn reward points on every purchase with us. Order total: $43.58'])).toBe(43.58)
  })
  it('returns a negative total for refunds', () => {
    expect(findTotal(['Refund total: $20.00'])).toBe(-20)
    expect(findTotal(['Total $20.00'], 'Your refund for order 123-456')).toBe(-20)
  })
  it('returns null when there is no total', () => {
    expect(findTotal(['Save 20% on your next order', 'Shop now'])).toBeNull()
  })
})

describe('findOrderNumber', () => {
  it('finds order, invoice and receipt numbers that contain a digit', () => {
    expect(findOrderNumber('Your Amazon.com order #112-1234567-7654321', [])).toBe('112-1234567-7654321')
    expect(findOrderNumber('Your receipt from Acme Software #1234-5678', [])).toBe('1234-5678')
    expect(findOrderNumber('Thanks!', ['Order Summary', 'Order placed: March 2, 2026', 'Invoice number: INV-20431'])).toBe('INV-20431')
    expect(findOrderNumber('Order confirmation', ['Order Summary'])).toBe('')
  })
})

describe('findDate', () => {
  it('uses a labelled order date shortly before the email', () => {
    expect(findDate(['Order Date: Monday, March 2, 2026'], '2026-03-04T12:00:00Z')).toBe('2026-03-02')
    expect(findDate(['Order placed', '03/01/2026'], '2026-03-04T12:00:00Z')).toBe('2026-03-01')
  })
  it('falls back to the day the email was sent', () => {
    expect(findDate(['Thanks for your order'], '2026-03-04T12:00:00Z')).toBe('2026-03-04')
    // A date far from the email (a membership start date, say) is not the purchase date.
    expect(findDate(['Order date: January 5, 2024'], '2026-03-04T12:00:00Z')).toBe('2026-03-04')
  })
})

describe('merchant', () => {
  it('cleans display names', () => {
    expect(cleanDisplayName('"Amazon.com"')).toBe('Amazon')
    expect(cleanDisplayName('Uber Receipts')).toBe('Uber')
    expect(cleanDisplayName('Home Depot Customer Care')).toBe('Home Depot')
    expect(cleanDisplayName("Joe's Coffee via Square")).toBe("Joe's Coffee")
    expect(cleanDisplayName('Best Buy Order Confirmation')).toBe('Best Buy')
    expect(cleanDisplayName('The Container Store')).toBe('The Container Store')
  })
  it('names a merchant from the address when the display name is generic or missing', () => {
    expect(nameFromAddress('auto-confirm@amazon.com')).toBe('Amazon')
    expect(nameFromAddress('orders@shop.example.co.uk')).toBe('Example')
    expect(findMerchant({ fromName: 'No-Reply', fromAddress: 'noreply@uber.com', subject: 'Your Thursday evening trip with Uber' })).toBe('Uber')
  })
  it('reads the real merchant from payment-processor subjects', () => {
    expect(findMerchant({ fromName: 'PayPal', fromAddress: 'service@paypal.com', subject: "Receipt for your payment to Jane's Bakery" })).toBe(
      "Jane's Bakery",
    )
    expect(findMerchant({ fromName: '', fromAddress: 'receipts@messaging.squareup.com', subject: "Receipt from Joe's Coffee on Mar 3" })).toBe(
      "Joe's Coffee",
    )
  })
})

describe('extractReceipt on whole emails', () => {
  it('reads an online-store order confirmation', async () => {
    const r = await extract({
      from: '"Amazon.com" <auto-confirm@amazon.com>',
      subject: 'Your Amazon.com order #112-1234567-7654321',
      html: tableHtml([
        ['Items Subtotal:', '$39.98'],
        ['Shipping &amp; Handling:', '$0.00'],
        ['Total before tax:', '$39.98'],
        ['Estimated tax to be collected:', '$3.60'],
        ['<b>Order Total:</b>', '<b>$43.58</b>'],
      ]),
    })
    expect(r).toEqual({ merchant: 'Amazon', date: '2026-03-03', total: 43.58, tax: 3.6, orderNumber: '112-1234567-7654321' })
  })

  it('reads a receipt whose labels and amounts are in separate columns', async () => {
    const r = await extract({
      from: 'Office Depot <orders@officedepot.com>',
      subject: 'Order confirmation',
      html: '<table><tr><td><div>Subtotal</div><div>Sales Tax</div><div>Total</div></td><td><div>$120.00</div><div>$9.90</div><div>$129.90</div></td></tr></table>',
    })
    expect(r).toMatchObject({ merchant: 'Office Depot', total: 129.9, tax: 9.9 })
  })

  it('reads a payment-processor receipt sent as plain text', async () => {
    const r = await extract({
      from: 'Acme Software <invoice+statements@stripe.com>',
      subject: 'Your receipt from Acme Software #1234-5678',
      date: 'Wed, 04 Mar 2026 15:30:00 -0500',
      text: 'Receipt from Acme Software\n\nAmount paid\n$49.00\n\nDate paid\nMar 2, 2026\n\nPayment method\nVisa - 4242\n\nPro plan  $49.00\nTotal  $49.00\nAmount paid  $49.00',
    })
    expect(r).toEqual({ merchant: 'Acme Software', date: '2026-03-02', total: 49, tax: null, orderNumber: '1234-5678' })
  })

  it('reads a ride receipt with a generic sender', async () => {
    const r = await extract({
      from: 'Uber Receipts <noreply@uber.com>',
      subject: 'Your Thursday evening trip with Uber',
      html: tableHtml(
        [
          ['Total', '$23.45'],
          ['Trip fare', '$18.00'],
          ['Subtotal', '$18.00'],
          ['Booking Fee', '$2.45'],
          ['Tip', '$3.00'],
        ],
        'Thanks for riding, Pat',
      ),
    })
    expect(r).toMatchObject({ merchant: 'Uber', total: 23.45 })
  })

  it('finds no total in a marketing email', async () => {
    const r = await extract({
      from: 'Big Store <deals@bigstore.com>',
      subject: 'Your next order ships free',
      html: '<h1>20% off everything</h1><p>Use code SAVE20 on your next order.</p>',
    })
    expect(r.total).toBeNull()
  })
})
