import { useLiveQuery } from 'dexie-react-hooks'
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import type { CategoryOptions } from '../categoryOptions'
import { CategorySelect } from '../components/CategorySelect'
import { ReceiptDialog } from '../components/ReceiptDialog'
import { money, plural } from '../format'
import { parseAmount } from '../lib/csv'
import { db, setSetting } from '../lib/db'
import { downloadBytes } from '../lib/export'
import {
  DEFAULT_GMAIL_QUERY,
  gmailApi,
  googleSignIn,
  loadGoogleSignIn,
  looksLikeClientId,
  type SyncProgress,
  type SyncResult,
  syncGmail,
} from '../lib/gmail'
import { extractPdfLines } from '../lib/pdfText'
import { daysBetween } from '../lib/receiptExtract'
import { buildReceiptsZip, receiptYear } from '../lib/receiptExport'
import { type Candidate, candidatesFor } from '../lib/receiptMatch'
import {
  addReceiptAsTransaction,
  DEFAULT_RECEIPT_ACCOUNT,
  linkReceipt,
  type PdfTextReader,
  RECEIPT_IMPORT_NAME,
  type SaveResult,
  saveEmails,
  setIgnored,
  unlinkReceipt,
} from '../lib/receipts'
import { makeSuggester, merchantKey } from '../lib/suggest'
import type { Category, ImportRecord, Receipt, Transaction } from '../lib/types'

type Status = 'open' | 'linked' | 'ignored' | 'all'

const PAGE_SIZE = 50

const IGNORE_TEXT = {
  'no-total': 'No total found in this email.',
  duplicate: 'Another email for the same order is already saved.',
  user: 'Set aside by you.',
}
const LINK_TEXT = { auto: 'matched automatically', manual: 'linked by you', added: 'added from this receipt' }

// PDF invoices are read with pdf.js, loaded only when an email has one and no total in its body.
const pdfText: PdfTextReader = (bytes) => extractPdfLines(bytes.slice().buffer as ArrayBuffer)

interface Props {
  receipts: Receipt[]
  transactions: Transaction[]
  categories: Category[]
  imports: ImportRecord[]
  options: CategoryOptions
}

function statusOf(r: Receipt): Exclude<Status, 'all'> {
  if (r.transactionId !== null) return 'linked'
  return r.ignored ? 'ignored' : 'open'
}

export function ReceiptsView({ receipts, transactions, categories, imports, options }: Props) {
  const [status, setStatus] = useState<Status>('open')
  const [year, setYear] = useState('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [expanded, setExpanded] = useState<{ id: number; mode: 'add' | 'find' } | null>(null)
  const [viewing, setViewing] = useState<number | null>(null)
  const [flash, setFlash] = useState<string | null>(null)

  const txnById = useMemo(() => new Map(transactions.map((t) => [t.id!, t])), [transactions])
  const receiptImports = useMemo(() => new Set(imports.filter((i) => i.fileName === RECEIPT_IMPORT_NAME).map((i) => i.id!)), [imports])
  const linkedTxnIds = useMemo(() => new Set(receipts.flatMap((r) => (r.transactionId === null ? [] : [r.transactionId]))), [receipts])
  // Imported charges a receipt could still be linked to: not a transfer or payment, and no receipt yet.
  const openCharges = useMemo(() => {
    const excluded = new Set(categories.filter((c) => c.excluded).map((c) => c.id))
    return transactions.filter(
      (t) => !linkedTxnIds.has(t.id!) && !receiptImports.has(t.importId) && !(t.categoryId && excluded.has(t.categoryId)),
    )
  }, [transactions, categories, linkedTxnIds, receiptImports])
  const accounts = useMemo(() => [...new Set([DEFAULT_RECEIPT_ACCOUNT, ...transactions.map((t) => t.account)])].sort(), [transactions])

  const counts = useMemo(() => {
    const c = { open: 0, linked: 0, ignored: 0, all: receipts.length }
    for (const r of receipts) c[statusOf(r)]++
    return c
  }, [receipts])
  const years = useMemo(() => [...new Set(receipts.map(receiptYear))].sort().reverse(), [receipts])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return receipts
      .filter((r) => {
        if (status !== 'all' && statusOf(r) !== status) return false
        if (year && receiptYear(r) !== year) return false
        if (q) {
          const hay = `${r.merchant} ${r.subject} ${r.fromAddress} ${r.orderNumber} ${r.notes} ${r.total?.toFixed(2) ?? ''}`.toLowerCase()
          if (!hay.includes(q)) return false
        }
        return true
      })
      .sort((a, b) => b.date.localeCompare(a.date) || (b.id ?? 0) - (a.id ?? 0))
  }, [receipts, status, year, search])

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const current = Math.min(page, pages - 1)
  const visible = filtered.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE)
  const viewed = viewing === null ? undefined : receipts.find((r) => r.id === viewing)
  const viewedTxn = viewed?.transactionId != null ? txnById.get(viewed.transactionId) : undefined

  async function act(work: () => Promise<unknown>, message: string) {
    try {
      await work()
      setFlash(message)
      setExpanded(null)
    } catch (e) {
      setFlash(e instanceof Error ? e.message : String(e))
    }
  }

  const ctx: RowContext = {
    txnById,
    openCharges,
    options,
    expanded,
    setExpanded,
    view: setViewing,
    act,
  }

  return (
    <section>
      <div className="section-head">
        <h2>Receipts</h2>
        <span className="muted">
          {receipts.length === 0
            ? 'Purchase emails, matched to the charges that paid for them'
            : counts.open
              ? `${plural(counts.open, 'receipt')} not linked to a charge yet`
              : 'Every receipt is linked or set aside'}
        </span>
      </div>

      <GmailCard />

      {receipts.length > 0 && (
        <>
          <div className="filters">
            <div className="segmented" role="group" aria-label="Status">
              {(
                [
                  ['open', 'Needs a match'],
                  ['linked', 'Linked'],
                  ['ignored', 'Set aside'],
                  ['all', 'All'],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  className={status === value ? 'active' : ''}
                  onClick={() => {
                    setStatus(value)
                    setPage(0)
                  }}
                >
                  {label} <span className="count">{counts[value].toLocaleString()}</span>
                </button>
              ))}
            </div>
            <input
              type="search"
              placeholder="Search merchant, subject, order number, amount…"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value)
                setPage(0)
              }}
              aria-label="Search receipts"
            />
            <select
              value={year}
              onChange={(e) => {
                setYear(e.target.value)
                setPage(0)
              }}
              aria-label="Year"
            >
              <option value="">All years</option>
              {years.map((y) => (
                <option key={y}>{y}</option>
              ))}
            </select>
          </div>

          {flash && (
            <p key={flash} className="notice success flash" onAnimationEnd={() => setFlash(null)}>
              {flash}
            </p>
          )}

          {filtered.length === 0 ? (
            <p className="empty">
              {status === 'open' && !search && !year ? 'Nothing waiting. Every receipt is linked to a charge or set aside.' : 'No receipts match these filters.'}
            </p>
          ) : (
            <div className="table-wrap">
              <table className="receipts">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Receipt</th>
                    <th className="num">Total</th>
                    <th>Card charge</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {visible.map((r) => (
                    <ReceiptRow key={r.id} r={r} ctx={ctx}>
                      {expanded && expanded.id === r.id && (
                        <tr className="panel-row">
                          <td colSpan={5}>
                            {expanded.mode === 'add' ? (
                              <AddPanel
                                receipt={r}
                                accounts={accounts}
                                options={options}
                                categories={categories}
                                transactions={transactions}
                                onCancel={() => setExpanded(null)}
                                onAdd={(account, categoryId) =>
                                  act(() => addReceiptAsTransaction(r.id!, { account, categoryId }), `Added ${r.merchant} as a transaction.`)
                                }
                              />
                            ) : (
                              <FindPanel
                                receipt={r}
                                transactions={transactions}
                                linkedTxnIds={linkedTxnIds}
                                onCancel={() => setExpanded(null)}
                                onLink={(t) => act(() => linkReceipt(r.id!, t.id!), `Linked ${r.merchant} to ${t.description}.`)}
                              />
                            )}
                          </td>
                        </tr>
                      )}
                    </ReceiptRow>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {pages > 1 && (
            <div className="pager">
              <button disabled={current === 0} onClick={() => setPage(current - 1)}>
                Previous
              </button>
              <span>
                Page {current + 1} of {pages}
              </span>
              <button disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>
                Next
              </button>
            </div>
          )}

          <ExportCard receipts={receipts} transactions={transactions} categories={categories} years={years} />
        </>
      )}

      {viewed && (
        <ReceiptDialog
          key={viewed.id}
          receipt={viewed}
          transaction={viewedTxn}
          categoryLabel={viewedTxn?.categoryId ? options.labels.get(viewedTxn.categoryId) : undefined}
          onClose={() => setViewing(null)}
        />
      )}
    </section>
  )
}

// ── One receipt ───────────────────────────────────────────────────────────────

interface RowContext {
  txnById: Map<number, Transaction>
  openCharges: Transaction[]
  options: CategoryOptions
  expanded: { id: number; mode: 'add' | 'find' } | null
  setExpanded: (e: { id: number; mode: 'add' | 'find' } | null) => void
  view: (id: number) => void
  act: (work: () => Promise<unknown>, message: string) => Promise<void>
}

function dayText(days: number): string {
  if (days === 0) return 'same day'
  return days > 0 ? `${plural(days, 'day')} later` : `${plural(-days, 'day')} before`
}

function ChargeText({ t }: { t: Transaction }) {
  return (
    <>
      {t.date} · {t.description} <span className="muted">({t.account})</span>
    </>
  )
}

function ReceiptRow({ r, ctx, children }: { r: Receipt; ctx: RowContext; children?: ReactNode }) {
  const { txnById, openCharges, options, expanded, setExpanded, view, act } = ctx
  const linked = r.transactionId === null ? undefined : txnById.get(r.transactionId)
  const isOpen = expanded?.id === r.id
  const toggle = (mode: 'add' | 'find') => setExpanded(isOpen && expanded?.mode === mode ? null : { id: r.id!, mode })
  // Only computed for rows on screen.
  const candidates: Candidate[] = !linked && !r.ignored ? candidatesFor(r, openCharges).slice(0, 3) : []
  // A receipt added as its own transaction whose real charge was imported later.
  const importedTwin = r.link === 'added' ? candidatesFor(r, openCharges).find((c) => c.merchant) : undefined

  return (
    <Fragment>
      <tr className={isOpen ? 'selected' : ''}>
        <td className="date">{r.date}</td>
        <td>
          <button className="link merchant" onClick={() => view(r.id!)}>
            {r.merchant}
          </button>
          <div className="muted small">{r.subject}</div>
          <div className="muted small">
            {r.orderNumber && <span>Order {r.orderNumber}</span>}
            {r.attachments.length > 0 && <span className="tag">{plural(r.attachments.length, 'attachment')}</span>}
          </div>
        </td>
        <td className={`num${r.total !== null && r.total < 0 ? ' credit' : ''}`}>
          {r.total === null ? <span className="muted">—</span> : money(r.total)}
          {r.tax !== null && <div className="muted small">tax {money(r.tax)}</div>}
        </td>
        <td className="match">
          {linked ? (
            <>
              <div>
                <span className="ok" aria-hidden>
                  ✓
                </span>{' '}
                <ChargeText t={linked} />
              </div>
              <div className="muted small">
                {r.link ? LINK_TEXT[r.link] : 'linked'} ·{' '}
                {linked.categoryId ? (
                  options.labels.get(linked.categoryId)
                ) : (
                  <a href="#/review">needs a category</a>
                )}
              </div>
              {importedTwin && (
                <div className="notice warn small">
                  This purchase now shows up in your imported {importedTwin.transaction.account} charges too:{' '}
                  <ChargeText t={importedTwin.transaction} />. Switch to it so it isn't counted twice.{' '}
                  <button
                    className="small"
                    onClick={() =>
                      void act(() => linkReceipt(r.id!, importedTwin.transaction.id!), 'Switched to the imported charge and removed the added one.')
                    }
                  >
                    Use the imported charge
                  </button>
                </div>
              )}
            </>
          ) : r.ignored ? (
            <span className="muted">{IGNORE_TEXT[r.ignored]}</span>
          ) : candidates.length ? (
            <div className="candidates">
              <span className="muted small">Same amount:</span>
              {candidates.map((c) => (
                <button
                  key={c.transaction.id}
                  className="suggestion"
                  onClick={() => void act(() => linkReceipt(r.id!, c.transaction.id!), `Linked ${r.merchant} to ${c.transaction.description}.`)}
                  title="Link this receipt to this charge"
                >
                  <span>
                    Link to <ChargeText t={c.transaction} />
                  </span>
                  <span className="source">
                    {dayText(c.days)}
                    {c.merchant ? ', same merchant' : ''}
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <span className="muted small">
              {r.total === null ? 'Enter the total to match it.' : 'No imported charge for this amount yet. Import the card it was paid with, or add it.'}
            </span>
          )}
        </td>
        <td className="actions">
          {linked ? (
            <button
              className="small"
              onClick={() => {
                if (r.link === 'added' && !confirm('Unlinking deletes the transaction that was added from this receipt. Continue?')) return
                void act(() => unlinkReceipt(r.id!), `Unlinked ${r.merchant}.`)
              }}
            >
              Unlink
            </button>
          ) : r.ignored ? (
            r.ignored === 'no-total' ? (
              <button className="small" onClick={() => view(r.id!)}>
                Enter total
              </button>
            ) : (
              <button className="small" onClick={() => void act(() => setIgnored([r.id!], false), `${r.merchant} is back in the list.`)}>
                Restore
              </button>
            )
          ) : (
            <>
              <button className="small" disabled={r.total === null} onClick={() => toggle('add')}>
                Add as transaction
              </button>
              <button className="small" onClick={() => toggle('find')}>
                Find charge
              </button>
              <button className="small" onClick={() => void act(() => setIgnored([r.id!], true), `Set aside ${r.merchant}.`)}>
                Set aside
              </button>
            </>
          )}
        </td>
      </tr>
      {children}
    </Fragment>
  )
}

function AddPanel(props: {
  receipt: Receipt
  accounts: string[]
  options: CategoryOptions
  categories: Category[]
  transactions: Transaction[]
  onAdd: (account: string, categoryId: string | null) => Promise<void>
  onCancel: () => void
}) {
  const { receipt, accounts, options, categories, transactions, onAdd, onCancel } = props
  const suggestion = useMemo(
    () => makeSuggester(categories, transactions)({ description: receipt.merchant, merchantKey: merchantKey(receipt.merchant) }),
    [categories, transactions, receipt.merchant],
  )
  const [account, setAccount] = useState(DEFAULT_RECEIPT_ACCOUNT)
  const [categoryId, setCategoryId] = useState<string | null>(suggestion?.id ?? null)
  return (
    <div className="panel">
      <p>
        Record {money(receipt.total ?? 0)} at {receipt.merchant} on {receipt.date} as a transaction.
      </p>
      <div className="form-grid">
        <label>
          Paid from
          <input list="receipt-accounts" value={account} onChange={(e) => setAccount(e.target.value)} />
          <datalist id="receipt-accounts">
            {accounts.map((a) => (
              <option key={a} value={a} />
            ))}
          </datalist>
        </label>
        <label>
          Category
          <CategorySelect options={options} value={categoryId} onChange={setCategoryId} aria-label="Category" />
          {suggestion && <small className="muted">Suggested from {suggestion.source === 'history' ? 'your past picks' : 'keywords'}.</small>}
        </label>
      </div>
      <p className="muted small">
        Only for purchases paid from an account you don't import (cash, a gift card, another card). If the charge turns up in a later import,
        Expenser offers to switch the receipt to it so the purchase isn't counted twice.
      </p>
      <div className="row">
        <button className="primary" onClick={() => void onAdd(account, categoryId)}>
          Add transaction
        </button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </div>
  )
}

function FindPanel(props: {
  receipt: Receipt
  transactions: Transaction[]
  linkedTxnIds: Set<number>
  onLink: (t: Transaction) => Promise<void>
  onCancel: () => void
}) {
  const { receipt, transactions, linkedTxnIds, onLink, onCancel } = props
  const [q, setQ] = useState(receipt.total === null ? '' : Math.abs(receipt.total).toFixed(2))
  const results = useMemo(() => {
    const text = q.trim().toLowerCase()
    const amount = parseAmount(q)
    const near = (t: Transaction) => (/^\d{4}-\d{2}-\d{2}$/.test(t.date) ? Math.abs(daysBetween(receipt.date, t.date)) : 9999)
    return transactions
      .filter((t) => t.id !== receipt.transactionId)
      .filter((t) => (amount !== null ? Math.abs(Math.abs(t.amount) - Math.abs(amount)) < 1 : !text || t.description.toLowerCase().includes(text)))
      .sort((a, b) => near(a) - near(b))
      .slice(0, 8)
  }, [q, transactions, receipt])
  return (
    <div className="panel">
      <label className="row">
        Find a charge by amount (within $1, for tips) or description:
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Find a charge" autoFocus />
      </label>
      {results.length === 0 ? (
        <p className="muted small">No transactions match.</p>
      ) : (
        <table className="compact">
          <tbody>
            {results.map((t) => (
              <tr key={t.id}>
                <td className="date">{t.date}</td>
                <td>
                  {t.description} <span className="muted small">({t.account})</span>
                  {linkedTxnIds.has(t.id!) && <span className="tag">has a receipt</span>}
                </td>
                <td className={`num${t.amount < 0 ? ' credit' : ''}`}>{money(t.amount)}</td>
                <td className="actions">
                  <button className="small" onClick={() => void onLink(t)}>
                    Link
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="row">
        <button onClick={onCancel}>Cancel</button>
      </div>
    </div>
  )
}

// ── Gmail ─────────────────────────────────────────────────────────────────────

const ENV_CLIENT_ID = (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined)?.trim() ?? ''

/** Where a sync starts: a couple of days before the last one, else the start of the tax year still being filed. */
function defaultSince(lastSync: string | undefined): string {
  if (lastSync) {
    const d = new Date(lastSync)
    d.setDate(d.getDate() - 2)
    return d.toISOString().slice(0, 10)
  }
  const now = new Date()
  return `${now.getMonth() < 4 ? now.getFullYear() - 1 : now.getFullYear()}-01-01`
}

/** Counts down while Gmail has asked Expenser to pause. */
function SlowDownNote({ until }: { until: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const left = Math.ceil((until - now) / 1000)
  if (left <= 0) return null
  return (
    <>
      <br />
      <span className="small">
        Gmail asked Expenser to slow down, so it is pausing for {plural(left, 'second')} and will then carry on.
      </span>
    </>
  )
}

function describe(r: SaveResult & { found?: number; stopped?: boolean }): string {
  const parts: string[] = []
  if (r.found !== undefined) parts.push(`Found ${plural(r.found, 'matching email')}.`)
  const kept = r.added - r.noTotal - r.duplicates
  parts.push(kept ? `Saved ${plural(kept, 'new receipt')}.` : 'No new receipts.')
  if (r.linked) parts.push(`Linked ${plural(r.linked, 'receipt')} to card charges.`)
  const aside = [r.noTotal && `${r.noTotal} without a total`, r.duplicates && `${r.duplicates} repeating an order already saved`].filter(Boolean)
  if (aside.length) parts.push(`Set aside ${aside.join(' and ')}.`)
  if (r.known) parts.push(`${plural(r.known, 'email was', 'emails were')} already saved.`)
  if (r.stopped) parts.push('Stopped before the end; sync again to continue.')
  return parts.join(' ')
}

function GmailCard() {
  const settings = useLiveQuery(() => db.settings.toArray(), [])
  const values = useMemo(() => new Map((settings ?? []).map((s) => [s.key, s.value])), [settings])
  const clientId = (values.get('googleClientId') as string | undefined) || ENV_CLIENT_ID
  const query = (values.get('gmailQuery') as string | undefined) || DEFAULT_GMAIL_QUERY
  const lastSync = values.get('gmailLastSync') as string | undefined
  const account = values.get('gmailAccount') as string | undefined

  const [since, setSince] = useState<string | null>(null)
  const [progress, setProgress] = useState<SyncProgress | null>(null)
  const [slowUntil, setSlowUntil] = useState<number | null>(null)
  const [result, setResult] = useState<string | null>(null)
  const [failures, setFailures] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [editingId, setEditingId] = useState(false)
  const abort = useRef<AbortController | null>(null)
  const sinceValue = since ?? defaultSince(lastSync)

  // Load Google's sign-in script ahead of the click, so the popup isn't blocked.
  useEffect(() => {
    if (clientId) loadGoogleSignIn().catch(() => {})
  }, [clientId])

  function report(r: SyncResult | SaveResult) {
    setResult(describe(r))
    setFailures(r.failed)
  }

  async function sync() {
    setError(null)
    setResult(null)
    setFailures([])
    setSlowUntil(null)
    const signIn = googleSignIn(clientId)
    const controller = new AbortController()
    abort.current = controller
    try {
      setProgress({ phase: 'searching', done: 0, total: 0 })
      // Ask for the token first, while the click still counts as the user's, so the popup can open.
      await signIn.getToken()
      const api = gmailApi(signIn.getToken, { signal: controller.signal, onSlowDown: (ms) => setSlowUntil(Date.now() + ms) })
      const profile = await api.profile()
      await setSetting('gmailAccount', profile.emailAddress)
      const r: SyncResult = await syncGmail({ api, query, since: sinceValue, pdfText, onProgress: setProgress, signal: controller.signal })
      report(r)
      setSince(null)
      void navigator.storage?.persist?.()
    } catch (e) {
      if (controller.signal.aborted) setResult('Sync stopped. The receipts read so far are saved; sync again to continue.')
      else setError(e instanceof Error ? e.message : String(e))
    } finally {
      setProgress(null)
      setSlowUntil(null)
      abort.current = null
    }
  }

  async function signOut() {
    await googleSignIn(clientId).signOut()
    await db.settings.delete('gmailAccount')
    setResult('Signed out of Google. Expenser no longer has access to your Gmail until you sync again.')
  }

  if (!settings) return null

  return (
    <div className="card">
      <div className="card-head">
        <h3>Get receipts from Gmail</h3>
        {account && <span className="muted small">Connected to {account}</span>}
      </div>

      {!clientId || editingId ? (
        <ClientIdSetup current={clientId} onDone={() => setEditingId(false)} />
      ) : (
        <>
          <p className="muted">
            Searches your Gmail for purchase emails, saves the receipts in this browser and links them to your card charges. Google shows the
            sign-in window; Expenser can only read mail, and the emails go straight from Google to this browser.
          </p>
          <div className="row">
            <button className="primary" disabled={!!progress} onClick={() => void sync()}>
              {progress ? 'Syncing…' : 'Sync Gmail'}
            </button>
            <label className="row small">
              Emails since
              <input type="date" value={sinceValue} onChange={(e) => setSince(e.target.value || null)} disabled={!!progress} />
            </label>
            {lastSync && <span className="muted small">Last synced {new Date(lastSync).toLocaleString()}</span>}
          </div>
          {progress && (
            <p className="notice">
              {progress.phase === 'searching'
                ? 'Searching Gmail…'
                : `Downloading and reading emails: ${progress.done.toLocaleString()} of ${progress.total.toLocaleString()}…`}{' '}
              <button className="link small" onClick={() => abort.current?.abort()}>
                Stop
              </button>
              {slowUntil && <SlowDownNote key={slowUntil} until={slowUntil} />}
            </p>
          )}
          <details className="settings">
            <summary>Search and connection settings</summary>
            <QueryEditor query={query} />
            <div className="row small">
              <span className="muted">Client ID: {clientId}</span>
              <button className="small" onClick={() => setEditingId(true)}>
                Change
              </button>
              {account && (
                <button className="small" onClick={() => void signOut()}>
                  Sign out of Google
                </button>
              )}
            </div>
          </details>
        </>
      )}

      {error && <p className="notice error">{error}</p>}
      {result && <p className="notice success">{result}</p>}
      {failures.length > 0 && (
        <details className="notice warn">
          <summary>{plural(failures.length, 'email')} could not be read</summary>
          <ul>
            {failures.map((f, i) => (
              <li key={i}>{f}</li>
            ))}
          </ul>
        </details>
      )}

      <EmlDrop onSaved={report} onError={setError} />
    </div>
  )
}

function QueryEditor({ query }: { query: string }) {
  const [draft, setDraft] = useState(query)
  return (
    <div className="form-grid">
      <label className="wide">
        Gmail search used to find receipts
        <textarea rows={2} value={draft} onChange={(e) => setDraft(e.target.value)} />
        <small className="muted">
          Uses Gmail's search syntax. Emails without a total are saved but set aside, so a broad search is fine. The start date is added on
          sync.
        </small>
      </label>
      <div className="row">
        <button className="small" disabled={draft === query} onClick={() => void setSetting('gmailQuery', draft.trim())}>
          Save search
        </button>
        <button
          className="small"
          disabled={query === DEFAULT_GMAIL_QUERY}
          onClick={() => {
            setDraft(DEFAULT_GMAIL_QUERY)
            void db.settings.delete('gmailQuery')
          }}
        >
          Reset to default
        </button>
      </div>
    </div>
  )
}

function ClientIdSetup({ current, onDone }: { current: string; onDone: () => void }) {
  const [draft, setDraft] = useState(current)
  const [problem, setProblem] = useState<string | null>(null)
  const origin = window.location.origin

  async function save() {
    if (!looksLikeClientId(draft)) {
      setProblem('That does not look like a Google client ID. It ends in ".apps.googleusercontent.com".')
      return
    }
    await setSetting('googleClientId', draft.trim())
    onDone()
  }

  return (
    <>
      <p>
        To read your Gmail, Expenser needs a Google "client ID" that belongs to you. It's free and takes about ten minutes, once. It lets
        Google's sign-in window give this page read-only access to your mail. Nothing goes through any other server.
      </p>
      <details className="setup" open={!current}>
        <summary>How to get a client ID</summary>
        <ol>
          <li>
            Open the{' '}
            <a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noreferrer">
              Google Cloud console
            </a>{' '}
            and create a project (call it "Expenser").
          </li>
          <li>
            Turn on the{' '}
            <a href="https://console.cloud.google.com/apis/library/gmail.googleapis.com" target="_blank" rel="noreferrer">
              Gmail API
            </a>{' '}
            for that project.
          </li>
          <li>
            Open{' '}
            <a href="https://console.cloud.google.com/auth/overview" target="_blank" rel="noreferrer">
              Google Auth Platform
            </a>{' '}
            (the OAuth consent screen) and click Get started: app name "Expenser", your email as the support and contact address, audience{' '}
            <b>External</b>. Under <b>Audience</b>, leave it in <b>Testing</b> and add your Gmail address as a test user.
          </li>
          <li>
            Under <b>Clients</b>, create a client of type <b>Web application</b>. Under <b>Authorized JavaScript origins</b> add{' '}
            <code>{origin}</code>. No redirect URI is needed.
          </li>
          <li>Copy the client ID (it ends in .apps.googleusercontent.com) and paste it here.</li>
        </ol>
        <p className="muted small">
          When you first sync, Google warns that it hasn't verified the app. That's expected for an app only you use: click Continue. While the
          project is in Testing, Google asks you to approve again about once a week.
        </p>
      </details>
      <div className="row">
        <input
          className="grow"
          placeholder="1234567890-abc123.apps.googleusercontent.com"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value)
            setProblem(null)
          }}
          aria-label="Google client ID"
        />
        <button className="primary" onClick={() => void save()}>
          Save client ID
        </button>
        {current && <button onClick={onDone}>Cancel</button>}
      </div>
      {problem && <p className="notice error">{problem}</p>}
    </>
  )
}

function EmlDrop({ onSaved, onError }: { onSaved: (r: SaveResult) => void; onError: (e: string) => void }) {
  const [dragging, setDragging] = useState(false)
  const [busy, setBusy] = useState(false)
  const input = useRef<HTMLInputElement>(null)

  async function add(files: Iterable<File>) {
    setBusy(true)
    try {
      const emails = await Promise.all([...files].map(async (f) => ({ raw: new Uint8Array(await f.arrayBuffer()), name: f.name })))
      if (emails.length) onSaved(await saveEmails(emails, undefined, pdfText))
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className={`dropzone small-drop${dragging ? ' dragging' : ''}`}
      onDragOver={(e) => {
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault()
        setDragging(false)
        void add(e.dataTransfer.files)
      }}
    >
      <span className="muted">Other email account? Save receipts as .eml files and drop them here, or</span>{' '}
      <button className="small" disabled={busy} onClick={() => input.current?.click()}>
        {busy ? 'Reading…' : 'Choose .eml files…'}
      </button>
      <input
        ref={input}
        type="file"
        accept=".eml,message/rfc822"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files) void add(e.target.files)
          e.target.value = ''
        }}
      />
    </div>
  )
}

// ── Year-end export ───────────────────────────────────────────────────────────

function ExportCard(props: { receipts: Receipt[]; transactions: Transaction[]; categories: Category[]; years: string[] }) {
  const { receipts, transactions, categories, years } = props
  const [picked, setPicked] = useState<string | null>(null)
  const year = picked ?? years[0] ?? ''
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const list = receipts.filter((r) => !r.ignored && (!year || receiptYear(r) === year))

  async function download() {
    setBusy(true)
    setError(null)
    try {
      const zip = await buildReceiptsZip(list, transactions, categories)
      downloadBytes(`expenser-receipts-${year || 'all-years'}.zip`, zip, 'application/zip')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="card">
      <h3>Download receipts</h3>
      <p className="muted">
        A zip with a folder per category. Each receipt is there as the original email (.eml), a page that opens in any browser (.html) and
        its attachments, plus receipts.csv listing them with the charge and tax line each one backs up.
      </p>
      <div className="row">
        <select value={year} onChange={(e) => setPicked(e.target.value)} aria-label="Year to download">
          {years.map((y) => (
            <option key={y} value={y}>
              {y}
            </option>
          ))}
          <option value="">All years</option>
        </select>
        <button className="primary" disabled={busy || !list.length} onClick={() => void download()}>
          {busy ? 'Building zip…' : `Download ${plural(list.length, 'receipt')} (.zip)`}
        </button>
      </div>
      {error && <p className="notice error">{error}</p>}
    </div>
  )
}
