import { parseDate, round2 } from './csv'
import type { ParsedEmail } from './email'

// Rules that read a purchase email: who it's from, when, how much was paid,
// the tax and the order number. They run on the email's text lines, after
// table cells have been flattened, so "Order Total  $43.58" is one line.

export interface Extracted {
  merchant: string
  /** Purchase date, ISO yyyy-mm-dd ("" when the email has no usable date). */
  date: string
  /** Amount paid; negative for a refund. Null when no total was found. */
  total: number | null
  tax: number | null
  orderNumber: string
}

type EmailHead = Pick<ParsedEmail, 'fromName' | 'fromAddress' | 'subject' | 'sentAt'>

// ── Amounts ───────────────────────────────────────────────────────────────────

// "$1,234.56", "$45", "USD 45.00", or a bare "45.00" (cents required without a
// currency sign, so order numbers, quantities and years are not amounts).
const AMOUNT_RE =
  /(?:US\$|USD\s?|\$)\s?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{2})?(?!\d)|(?<![\w$.,/#-])(\d{1,3}(?:,\d{3})+|\d+)(\.\d{2})(?![\d%]|\.\d)(?:\s?USD)?/g

export interface AmountMatch {
  value: number
  index: number
  end: number
}

export function findAmounts(line: string): AmountMatch[] {
  const out: AmountMatch[] = []
  for (const m of line.matchAll(AMOUNT_RE)) {
    const digits = (m[1] ?? m[3]).replace(/,/g, '') + (m[2] ?? m[4] ?? '')
    out.push({ value: parseFloat(digits), index: m.index, end: m.index + m[0].length })
  }
  return out
}

function isAmountOnly(line: string): boolean {
  const amounts = findAmounts(line)
  return amounts.length === 1 && line.replace(AMOUNT_RE, '').replace(/[\s()\-−–:]/g, '') === ''
}

function isLabelOnly(line: string): boolean {
  return line.length <= 48 && /[a-z]/i.test(line) && findAmounts(line).length === 0
}

/**
 * Join labels and amounts that ended up on separate lines. Handles a label
 * followed by its amount ("Total" / "$43.58") and two-column layouts where a
 * run of labels is followed by a run of amounts ("Subtotal", "Tax", "Total",
 * then "$40.00", "$3.58", "$43.58"): the last labels pair with the amounts.
 */
export function pairColumns(lines: string[]): string[] {
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    let j = i
    while (j < lines.length && isLabelOnly(lines[j])) j++
    if (j === i) {
      out.push(lines[i++])
      continue
    }
    let m = j
    while (m < lines.length && m - j < j - i && isAmountOnly(lines[m])) m++
    const pairs = m - j
    const firstPaired = j - pairs
    for (let k = i; k < firstPaired; k++) out.push(lines[k])
    for (let k = 0; k < pairs; k++) out.push(`${lines[firstPaired + k]} ${lines[j + k]}`)
    i = m
  }
  return out
}

/** Each amount on a line with the label text just before it. */
function labelled(line: string): { label: string; value: number }[] {
  let prevEnd = 0
  return findAmounts(line).map((a) => {
    const label = line.slice(prevEnd, a.index).toLowerCase()
    prevEnd = a.end
    return { label, value: a.value }
  })
}

// What was actually paid ranks above an order total, which ranks above a bare "Total".
const PAID =
  /\b(grand total|amount charged|total charged|charged|amount paid|total paid|you paid|payment amount|payment total|total payment|amount refunded|refund total|total refund(?:ed)?|refunded amount|refund amount|refunded)\b/
const ORDER_TOTAL = /\b(order total|invoice total|total amount|purchase total|transaction total|amount due|total due|balance due)\b/
const TOTAL = /\btotal\b/
const NOT_TOTAL =
  /sub[-\s]?total|saving|saved|discount|before tax|pre-?tax|excl\.?(?:uding)? tax|total tax|tax total|total items|qty|quantity|points|rewards?|miles|previous|minimum|credit limit|available|per (?:month|year)/

const TAX = /\b(sales tax|estimated tax|taxes|tax|vat|gst|hst)\b/
const NOT_TAX = /before tax|pre-?tax|excl|incl|tax[- ]?(?:id|exempt|free)|after tax/

const NEAR = 40

export function findTotal(lines: string[], subject = ''): number | null {
  let best: { rank: number; value: number; refund: boolean } | null = null
  for (const line of lines) {
    for (const { label, value } of labelled(line)) {
      // Only the words right before the amount count as its label.
      const near = label.slice(-NEAR)
      if (value === 0 || !/[a-z]/.test(near) || NOT_TOTAL.test(near)) continue
      const rank = PAID.test(near) ? 3 : ORDER_TOTAL.test(near) ? 2 : TOTAL.test(near) ? 1 : 0
      if (!rank) continue
      if (!best || rank > best.rank || (rank === best.rank && value > best.value)) {
        best = { rank, value, refund: /refund/.test(near) }
      }
    }
  }
  if (!best) return null
  return best.refund || /\brefund/i.test(subject) ? -best.value : best.value
}

export function findTax(lines: string[]): number | null {
  let best: number | null = null
  for (const line of lines) {
    for (const { label, value } of labelled(line)) {
      const near = label.slice(-NEAR)
      if (TAX.test(near) && !NOT_TAX.test(near) && (best === null || value > best)) best = value
    }
  }
  return best
}

// ── Order number ──────────────────────────────────────────────────────────────

const ORDER_RE =
  /\b(?:order|invoice|receipt|confirmation|transaction|reference|booking|ref)\b\s*(?:number|no\.?|num|#|id|code)?\s*[:#.]?\s*#?\s*([A-Z0-9][A-Z0-9-]{3,})\b/gi
const HASH_RE = /#\s?([A-Z0-9][A-Z0-9-]{3,})\b/gi

function firstWithDigit(text: string, re: RegExp): string | null {
  for (const m of text.matchAll(re)) {
    const token = m[1].replace(/-+$/, '')
    if (/\d/.test(token) && token.length >= 4) return token
  }
  return null
}

export function findOrderNumber(subject: string, lines: string[]): string {
  return (
    firstWithDigit(subject, ORDER_RE) ??
    firstWithDigit(subject, HASH_RE) ??
    lines.map((l) => firstWithDigit(l, ORDER_RE)).find((x) => x !== null) ??
    ''
  )
}

// ── Dates ─────────────────────────────────────────────────────────────────────

/** ISO date (yyyy-mm-dd) of a datetime in this browser's time zone. */
export function localDate(isoDateTime: string): string {
  const d = new Date(isoDateTime)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const DATE_LABEL =
  /\b(order date|order placed|date ordered|ordered on|placed on|purchase date|date of purchase|purchased on|transaction date|payment date|date paid|paid on|invoice date|date issued|issued on)\b/i
const MONTHS = 'jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december'
const DATE_TOKEN = new RegExp(
  String.raw`\b((?:${MONTHS})\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+(?:${MONTHS})\.?,?\s+\d{4}|\d{4}-\d{1,2}-\d{1,2}|\d{1,2}/\d{1,2}/\d{2,4})\b`,
  'i',
)

export function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000)
}

/**
 * The purchase date: a labelled date ("Order date: March 2, 2026") when one is
 * close before the email was sent, otherwise the day the email was sent.
 */
export function findDate(lines: string[], sentAt: string): string {
  const sent = localDate(sentAt)
  for (let i = 0; i < lines.length; i++) {
    const label = DATE_LABEL.exec(lines[i])
    if (!label) continue
    const after = lines[i].slice(label.index + label[0].length)
    const token = DATE_TOKEN.exec(after) ?? (i + 1 < lines.length ? DATE_TOKEN.exec(lines[i + 1]) : null)
    if (!token) continue
    const iso = parseDate(token[1].replace(/,?\s+/g, ' '))
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) continue
    if (!sent) return iso
    const lag = daysBetween(iso, sent)
    if (lag >= -1 && lag <= 90) return iso
  }
  return sent
}

// ── Merchant ──────────────────────────────────────────────────────────────────

const PROCESSOR_NAMES =
  /^(paypal|square|stripe|venmo|shop ?pay|shopify|toast|clover|google pay|google payments|apple pay|zelle|cash app|gumroad|paddle|fastspring|link)$/i
const GENERIC_NAMES =
  /^(no[-\s]?reply|do[-\s]?not[-\s]?reply|donotreply|receipts?|orders?|info|support|billing|sales|service|customer service|notifications?|notify|mailer|auto[-\s]?confirm|accounts?|team|hello|help|store|shop|payments?|invoices?|digital|confirmation|messages?)$/i
const NAME_SUFFIX =
  /[\s,|:–—-]+(receipts?|orders?|order confirmations?|confirmations?|transactions?|billing|payments?|invoices?|no-?reply|notifications?|customer (?:service|care|support)|support|team|online store)$/i

export function cleanDisplayName(name: string): string {
  let s = name.replace(/^["'\s]+|["'\s]+$/g, '').replace(/\s+via\s+.+$/i, '')
  let prev = ''
  while (s !== prev) {
    prev = s
    s = s.replace(NAME_SUFFIX, '').trim()
  }
  return s.replace(/\.(com|net|org|co|io|us)$/i, '').trim()
}

const MULTI_TLD = /\.(co|com|org|net|gov|ac)\.[a-z]{2}$/i

/** "auto-confirm@amazon.com" -> "Amazon". */
export function nameFromAddress(address: string): string {
  const domain = address.split('@')[1]?.toLowerCase() ?? ''
  const labels = domain.replace(MULTI_TLD, '.x').split('.').filter(Boolean)
  const label = labels.length >= 2 ? labels[labels.length - 2] : (labels[0] ?? '')
  return label ? label[0].toUpperCase() + label.slice(1) : ''
}

const SUBJECT_MERCHANT =
  /\b(?:receipt|payment|order|purchase|invoice)\s+(?:from|to|at|with)\s+(.+?)(?=\s*(?:[#([|]|\s[-–—]\s|\bon\b|\bfor\b|$))/i

export function findMerchant(email: Pick<EmailHead, 'fromName' | 'fromAddress' | 'subject'>): string {
  const name = cleanDisplayName(email.fromName)
  const fromAddress = nameFromAddress(email.fromAddress)
  const fromSubject = SUBJECT_MERCHANT.exec(email.subject)?.[1]?.trim()
  if (name && !GENERIC_NAMES.test(name) && !PROCESSOR_NAMES.test(name)) return name
  if (fromSubject) return fromSubject
  if (name && PROCESSOR_NAMES.test(name)) return name
  return fromAddress || name || email.fromAddress
}

// ── All together ──────────────────────────────────────────────────────────────

export function extractReceipt(email: EmailHead, body: string[]): Extracted {
  const lines = pairColumns(body)
  const total = findTotal(lines, email.subject)
  let tax = findTax(lines)
  if (tax !== null && total !== null && tax >= Math.abs(total)) tax = null
  return {
    merchant: findMerchant(email),
    date: findDate(lines, email.sentAt),
    total: total === null ? null : round2(total),
    tax,
    orderNumber: findOrderNumber(email.subject, lines),
  }
}
