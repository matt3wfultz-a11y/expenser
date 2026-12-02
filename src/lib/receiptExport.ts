import Papa from 'papaparse'
import { taxTarget, toMap } from './categories'
import { db, type ExpenserDB, toBase64 } from './db'
import { type ParsedEmail, parseEmail } from './email'
import { safeText } from './export'
import { getOriginal } from './receipts'
import type { Category, Receipt, Transaction } from './types'

// The year-end receipts bundle: a zip with one folder per category, each
// receipt as its original email (.eml), a page that opens in any browser
// (.html) and its attachments, plus receipts.csv listing them all.

export function receiptYear(r: Pick<Receipt, 'date'>): string {
  return /^\d{4}-/.test(r.date) ? r.date.slice(0, 4) : 'Unknown'
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// Remote images, stylesheets and fonts in an email can report when and where it was opened.
const REMOTE_ATTR = /(\s(?:src|srcset|background|poster|data|(?:xlink:)?href)\s*=\s*)(["'])\s*(?:https?:)?\/\/[^"']*\2/gi
const REMOTE_ATTR_BARE = /(\s(?:src|srcset|background|poster|data)\s*=\s*)(?:https?:)?\/\/[^\s>]*/gi
const REMOTE_CSS_URL = /url\(\s*(["']?)\s*(?:https?:)?\/\/[^)]*\)/gi
const CSS_IMPORT = /@import\s[^;]*;?/gi
const LINK_TAG = /<link\b[^>]*>/gi

/** Remove everything in email HTML that would load from the web. Links (<a href>) still work when clicked. */
export function stripRemoteContent(html: string): string {
  return html
    .replace(LINK_TAG, '')
    .replace(CSS_IMPORT, '')
    .replace(REMOTE_CSS_URL, 'none')
    .replace(/<a\b[^>]*>/gi, (tag) => tag.replace(/\shref\s*=/i, ' data-keep-href='))
    .replace(REMOTE_ATTR, '$1$2$2')
    .replace(REMOTE_ATTR_BARE, '$1""')
    .replace(/\sdata-keep-href=/gi, ' href=')
}

/**
 * Email HTML with "cid:" images turned into inline data, or the text in a
 * <pre>. Remote content is removed unless `remote` is true.
 */
export function emailHtml(email: Pick<ParsedEmail, 'html' | 'text' | 'attachments'>, remote = false): string {
  if (!email.html) {
    return `<pre style="white-space:pre-wrap;font:14px/1.5 system-ui,sans-serif;margin:16px">${escapeHtml(email.text)}</pre>`
  }
  const byCid = new Map(email.attachments.filter((a) => a.contentId).map((a) => [a.contentId.toLowerCase(), a]))
  const html = email.html.replace(/cid:([^"'\s)>]+)/gi, (whole, id: string) => {
    const a = byCid.get(decodeURIComponent(id).toLowerCase())
    return a ? `data:${a.mimeType};base64,${toBase64(a.content)}` : whole
  })
  return remote ? html : stripRemoteContent(html)
}

/** File-name-safe text: no path separators or characters Windows refuses. */
export function safeName(s: string, max = 80): string {
  const clean = [...s]
    .map((ch) => (ch.charCodeAt(0) < 32 ? ' ' : ch))
    .join('')
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
  return (clean.length > max ? clean.slice(0, max).trim() : clean) || 'receipt'
}

function categoryFolder(t: Transaction | undefined, categories: Map<string, Category>): string {
  if (!t) return 'Not linked to a charge'
  const c = t.categoryId ? categories.get(t.categoryId) : undefined
  if (!c) return 'Uncategorized'
  const target = taxTarget(c, categories)
  const form = target.group === 'Schedule C' ? 'Sch C' : target.group === 'Schedule A' ? 'Sch A' : ''
  return safeName(target.line && form ? `${form} ${target.line} ${c.name}` : c.name)
}

function amountText(total: number | null): string {
  return total === null ? 'no total' : total < 0 ? `refund ${Math.abs(total).toFixed(2)}` : total.toFixed(2)
}

/** Build the zip for these receipts (ignored ones are left out). */
export async function buildReceiptsZip(
  receipts: Receipt[],
  transactions: Transaction[],
  categories: Category[],
  database: ExpenserDB = db,
): Promise<Uint8Array> {
  const { zipSync, strToU8 } = await import('fflate')
  const txns = new Map(transactions.map((t) => [t.id!, t]))
  const catMap = toMap(categories)
  const files: Record<string, Uint8Array> = {}
  const taken = new Set<string>()
  const unique = (path: string) => {
    let candidate = path
    for (let i = 2; taken.has(candidate.toLowerCase()); i++) candidate = `${path} (${i})`
    taken.add(candidate.toLowerCase())
    return candidate
  }

  const rows: Record<string, string>[] = []
  const list = receipts.filter((r) => !r.ignored).sort((a, b) => a.date.localeCompare(b.date) || (a.id ?? 0) - (b.id ?? 0))
  for (const r of list) {
    const t = r.transactionId === null ? undefined : txns.get(r.transactionId)
    const c = t?.categoryId ? catMap.get(t.categoryId) : undefined
    const target = c ? taxTarget(c, catMap) : undefined
    const folder = categoryFolder(t, catMap)
    const base = unique(`${folder}/${safeName(`${r.date} ${r.merchant} ${amountText(r.total)}`)}`)
    const saved: string[] = []

    const raw = await getOriginal(r.id!, database)
    if (raw) {
      files[`${base}.eml`] = raw
      saved.push(`${base}.eml`)
      const email = await parseEmail(raw)
      const header =
        `<div style="font:13px/1.5 system-ui,sans-serif;border-bottom:1px solid #ccc;padding:8px 12px;margin-bottom:8px;background:#f6f7f9;color:#1c2430">` +
        `<b>From:</b> ${escapeHtml(email.fromName ? `${email.fromName} <${email.fromAddress}>` : email.fromAddress)}<br>` +
        `<b>Sent:</b> ${escapeHtml(email.sentAt ? new Date(email.sentAt).toLocaleString() : '')}<br>` +
        `<b>Subject:</b> ${escapeHtml(email.subject)}</div>`
      files[`${base}.html`] = strToU8(
        `<!doctype html><meta charset="utf-8"><title>${escapeHtml(email.subject)}</title>${header}${emailHtml(email)}`,
      )
      saved.push(`${base}.html`)
      for (const a of email.attachments.filter((x) => !x.inline)) {
        const name = unique(`${base} - ${safeName(a.filename || a.mimeType.replace('/', '.'), 60)}`)
        files[name] = a.content
        saved.push(name)
      }
    }

    rows.push({
      Date: r.date,
      Merchant: safeText(r.merchant),
      Total: r.total === null ? '' : r.total.toFixed(2),
      Tax: r.tax === null ? '' : r.tax.toFixed(2),
      'Order number': safeText(r.orderNumber),
      'Charge date': t?.date ?? '',
      'Charge description': safeText(t?.description ?? ''),
      Account: safeText(t?.account ?? ''),
      Category: safeText(c?.name ?? ''),
      Form: target?.line ? target.group : '',
      Line: target?.line ?? '',
      'Email from': safeText(r.fromAddress),
      'Email subject': safeText(r.subject),
      Notes: safeText(r.notes),
      Files: saved.join('; '),
    })
  }
  files['receipts.csv'] = strToU8(Papa.unparse(rows, { newline: '\r\n' }))
  return zipSync(files)
}
