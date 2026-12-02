import { type InputHTMLAttributes, useEffect, useMemo, useRef, useState } from 'react'
import { money } from '../format'
import { parseAmount } from '../lib/csv'
import { type ParsedEmail, parseEmail } from '../lib/email'
import { downloadBytes } from '../lib/export'
import { emailHtml, safeName } from '../lib/receiptExport'
import { deleteReceipts, getOriginal, updateReceipt } from '../lib/receipts'
import type { Receipt, Transaction } from '../lib/types'

interface Props {
  receipt: Receipt
  /** The charge the receipt is linked to, if any. */
  transaction?: Transaction
  categoryLabel?: string
  onClose: () => void
}

const LINK_TEXT = { auto: 'matched automatically', manual: 'linked by you', added: 'added from this receipt' }

/**
 * Email shown in a sandboxed frame: no scripts, and nothing loaded from the web
 * unless asked, since remote images can report that the email was opened.
 * Remote content is removed from the HTML, and the content policy blocks anything missed.
 */
function previewDoc(email: ParsedEmail, remoteImages: boolean): string {
  const csp = `default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:${remoteImages ? ' https: http:' : ''}`
  return (
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    '<meta name="color-scheme" content="light"><base target="_blank">' +
    '<style>body{margin:8px;background:#fff;color:#111}</style>' +
    emailHtml(email, remoteImages)
  )
}

export function ReceiptDialog({ receipt, transaction, categoryLabel, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [email, setEmail] = useState<ParsedEmail | null>(null)
  const [raw, setRaw] = useState<Uint8Array | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [remoteImages, setRemoteImages] = useState(false)
  const [form, setForm] = useState(() => ({
    merchant: receipt.merchant,
    date: receipt.date,
    total: receipt.total === null ? '' : receipt.total.toFixed(2),
    tax: receipt.tax === null ? '' : receipt.tax.toFixed(2),
    orderNumber: receipt.orderNumber,
    notes: receipt.notes,
  }))
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    const d = dialog.current
    if (d && !d.open) d.showModal()
  }, [])

  useEffect(() => {
    let live = true
    getOriginal(receipt.id!)
      .then(async (bytes) => {
        if (!bytes) throw new Error('The original email is not saved in this browser.')
        const parsed = await parseEmail(bytes)
        if (live) {
          setRaw(bytes)
          setEmail(parsed)
        }
      })
      .catch((e: unknown) => live && setLoadError(e instanceof Error ? e.message : String(e)))
    return () => {
      live = false
    }
  }, [receipt.id])

  const doc = useMemo(() => (email ? previewDoc(email, remoteImages) : ''), [email, remoteImages])
  const files = email?.attachments.filter((a) => !a.inline) ?? []
  const baseName = safeName(`${receipt.date} ${receipt.merchant}`)

  async function save() {
    setError(null)
    setSaved(false)
    const total = form.total.trim() ? parseAmount(form.total) : null
    const tax = form.tax.trim() ? parseAmount(form.tax) : null
    if (form.total.trim() && total === null) return setError('The total is not a number.')
    if (form.tax.trim() && tax === null) return setError('The tax is not a number.')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(form.date)) return setError('Pick a purchase date.')
    try {
      await updateReceipt(receipt.id!, {
        merchant: form.merchant.trim() || receipt.merchant,
        date: form.date,
        total,
        tax,
        orderNumber: form.orderNumber.trim(),
        notes: form.notes,
      })
      setSaved(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  async function remove() {
    const keeps = transaction ? ' The transaction it is linked to stays.' : ''
    if (!confirm(`Delete this receipt and its saved email?${keeps}`)) return
    await deleteReceipts([receipt.id!])
    onClose()
  }

  const field = (key: keyof typeof form, label: string, props: InputHTMLAttributes<HTMLInputElement> = {}) => (
    <label>
      {label}
      <input value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })} {...props} />
    </label>
  )

  return (
    <dialog ref={dialog} className="receipt-dialog" onClose={onClose} aria-labelledby="receipt-title">
      <div className="dialog-head">
        <div>
          <h2 id="receipt-title">{receipt.merchant}</h2>
          <p className="muted small">
            {receipt.subject} · {receipt.fromAddress}
          </p>
        </div>
        <button className="small" onClick={() => dialog.current?.close()} aria-label="Close">
          Close
        </button>
      </div>

      <div className="dialog-body">
        <div className="receipt-details">
          <p className={transaction ? 'notice success' : 'notice warn'}>
            {transaction ? (
              <>
                Linked to {transaction.date} · {transaction.description} · {money(transaction.amount)} ({transaction.account}),{' '}
                {receipt.link ? LINK_TEXT[receipt.link] : 'linked'}. Category: {categoryLabel ?? 'not picked yet'}.
              </>
            ) : receipt.ignored ? (
              'Set aside: not matched to card charges.'
            ) : (
              'Not linked to a card charge yet.'
            )}
          </p>

          <div className="form-grid">
            {field('merchant', 'Merchant')}
            {field('date', 'Purchase date', { type: 'date' })}
            {field('total', 'Total paid', { inputMode: 'decimal', placeholder: 'e.g. 43.58' })}
            {field('tax', 'Sales tax', { inputMode: 'decimal' })}
            {field('orderNumber', 'Order number')}
            {field('notes', 'Notes', { placeholder: 'Business purpose…' })}
          </div>
          <p className="muted small">A refund is a negative total. Changing the total or date looks for a matching charge again.</p>
          {error && <p className="notice error">{error}</p>}
          {saved && <p className="notice success">Saved.</p>}
          <div className="row">
            <button className="primary" onClick={() => void save()}>
              Save changes
            </button>
            {raw && (
              <button onClick={() => downloadBytes(`${baseName}.eml`, raw, 'message/rfc822')}>Download original email (.eml)</button>
            )}
            {files.map((a, i) => (
              <button key={i} onClick={() => downloadBytes(a.filename || `${baseName} attachment ${i + 1}`, a.content, a.mimeType)}>
                Download {a.filename || a.mimeType}
              </button>
            ))}
            <button className="danger" onClick={() => void remove()}>
              Delete receipt
            </button>
          </div>
        </div>

        <div className="email-preview">
          <div className="row small muted">
            <span>
              Sent {receipt.sentAt ? new Date(receipt.sentAt).toLocaleString() : 'date unknown'}
            </span>
            <label className="inline-check">
              <input type="checkbox" checked={remoteImages} onChange={(e) => setRemoteImages(e.target.checked)} /> Load images from the
              web
            </label>
          </div>
          {loadError ? (
            <p className="notice error">{loadError}</p>
          ) : email ? (
            <iframe title={`Email: ${receipt.subject}`} sandbox="allow-popups allow-popups-to-escape-sandbox" srcDoc={doc} />
          ) : (
            <p className="muted">Loading email…</p>
          )}
        </div>
      </div>
    </dialog>
  )
}
