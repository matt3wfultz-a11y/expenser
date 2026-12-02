// Reading raw emails (RFC 822, as Gmail returns them or as saved .eml files)
// and turning their HTML into plain text lines for the receipt rules.
// postal-mime does the MIME decoding and is loaded on demand.

export interface EmailAttachment {
  filename: string
  mimeType: string
  content: Uint8Array
  /** Images referenced from the HTML (logos and the like), not real attachments. */
  inline: boolean
  /** Content-ID without angle brackets, for "cid:" references in the HTML. */
  contentId: string
}

export interface ParsedEmail {
  /** Message-ID header without angle brackets, or "sha256:<hash>" of the raw email when missing. */
  messageId: string
  fromName: string
  fromAddress: string
  subject: string
  /** When the email was sent, as an ISO datetime, or "" if unknown. */
  sentAt: string
  html: string
  text: string
  attachments: EmailAttachment[]
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function toBytes(content: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof content === 'string') return new TextEncoder().encode(content)
  return content instanceof Uint8Array ? content : new Uint8Array(content)
}

/**
 * Parse a raw email. `fallbackDate` (milliseconds) is used when the Date header
 * is missing or unreadable; Gmail supplies one as the message's internalDate.
 */
export async function parseEmail(raw: Uint8Array, fallbackDate?: number): Promise<ParsedEmail> {
  const { default: PostalMime } = await import('postal-mime')
  const email = await PostalMime.parse(raw)
  if (!email.headers.some((h) => h.key === 'from' || h.key === 'subject' || h.key === 'date')) {
    throw new Error('this does not look like an email (no From, Subject or Date header).')
  }
  const from = email.from?.address !== undefined ? email.from : (email.from?.group?.[0] ?? email.sender)
  const messageId = email.messageId?.trim().replace(/^<|>$/g, '') || `sha256:${await sha256Hex(raw)}`
  const parsedDate = email.date ? Date.parse(email.date) : NaN
  const sent = Number.isNaN(parsedDate) ? fallbackDate : parsedDate
  return {
    messageId,
    fromName: (from && 'name' in from ? from.name : '')?.trim() ?? '',
    fromAddress: (from && 'address' in from ? from.address : '')?.trim().toLowerCase() ?? '',
    subject: email.subject?.replace(/\s+/g, ' ').trim() ?? '',
    sentAt: sent === undefined ? '' : new Date(sent).toISOString(),
    html: email.html ?? '',
    text: email.text ?? '',
    attachments: email.attachments.map((a) => ({
      filename: a.filename ?? '',
      mimeType: a.mimeType,
      content: toBytes(a.content),
      inline: !!a.related || (a.disposition === 'inline' && a.mimeType.startsWith('image/')),
      contentId: a.contentId?.trim().replace(/^<|>$/g, '') ?? '',
    })),
  }
}

// ── HTML to text ──────────────────────────────────────────────────────────────

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", dollar: '$', cent: '¢', pound: '£', euro: '€',
  ndash: '–', mdash: '—', minus: '−', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', hellip: '…', bull: '•',
  middot: '·', trade: '™', reg: '®', copy: '©', times: '×', zwnj: '', zwj: '', shy: '', num: '#', colon: ':',
  comma: ',', period: '.', lpar: '(', rpar: ')', ensp: ' ', emsp: ' ', thinsp: ' ',
}

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? whole
  })
}

// Invisible characters marketing emails pad their preview text with.
const INVISIBLE = /[\u200b-\u200d\u2060\ufeff\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180e]|\u034f/g

const BLOCK = 'p|div|tr|li|ul|ol|h[1-6]|table|tbody|thead|tfoot|section|article|header|footer|center|blockquote|dt|dd|pre|address'

/** Plain text lines from an email's HTML. Table cells on one row stay on one line. */
export function htmlToText(html: string): string[] {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|head|title|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<br\b[^>]*>/gi, '\n')
    .replace(new RegExp(`<\\/?(?:${BLOCK})\\b[^>]*>`, 'gi'), '\n')
    .replace(/<\/t[dh]\s*>/gi, '  ')
    .replace(/<[^>]*>/g, '')
  return textLines(decodeEntities(text))
}

/** Split text into trimmed, whitespace-collapsed, non-empty lines. */
export function textLines(text: string): string[] {
  return text
    .replace(INVISIBLE, '')
    .split(/\r?\n/)
    .map((l) => l.replace(/[\s\u00a0]+/g, ' ').trim())
    .filter((l) => l !== '')
}

/** The lines the receipt rules read: the HTML part when there is one, else the plain text. */
export function bodyLines(email: Pick<ParsedEmail, 'html' | 'text'>): string[] {
  const fromHtml = email.html ? htmlToText(email.html) : []
  return fromHtml.length ? fromHtml : textLines(email.text)
}

export function isPdf(a: Pick<EmailAttachment, 'filename' | 'mimeType'>): boolean {
  return a.mimeType === 'application/pdf' || /\.pdf$/i.test(a.filename)
}
