import { db, type ExpenserDB, setSetting } from './db'
import { type PdfTextReader, type SaveResult, saveEmails } from './receipts'

// Gmail, read straight from the browser. Google's sign-in popup hands this
// page a read-only access token, which is kept in memory only (never saved);
// emails go from Google's API to this browser and nowhere else.

export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly'
const API = 'https://gmail.googleapis.com/gmail/v1/users/me'
const GIS_SRC = 'https://accounts.google.com/gsi/client'

/** Subjects that receipts usually have, minus shipping updates. Editable in the app. */
export const DEFAULT_GMAIL_QUERY =
  'subject:(receipt OR order OR invoice OR purchase OR payment OR "your trip" OR "your ride") -subject:(shipped OR delivered OR "out for delivery" OR "on its way" OR "on the way")'

export class GmailError extends Error {}

// ── Query ─────────────────────────────────────────────────────────────────────

/** Add a start date to a search. Gmail's after: is exclusive and uses its own time zone, so start a day early. */
export function gmailQuery(query: string, since: string): string {
  const d = new Date(`${since}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return query.trim()
  d.setUTCDate(d.getUTCDate() - 1)
  return `${query.trim()} after:${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()}`.trim()
}

export function base64UrlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '')
  const binary = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

// ── REST client ───────────────────────────────────────────────────────────────

/** Returns an access token; `fresh` asks for a new one after the old one was refused. */
export type TokenProvider = (fresh?: boolean) => Promise<string>

export interface GmailApi {
  profile(): Promise<{ emailAddress: string }>
  /** Ids of all messages matching a search, newest first. */
  listIds(query: string): Promise<string[]>
  getRaw(id: string): Promise<{ raw: Uint8Array; internalDate: number }>
}

interface ApiError {
  error?: { code?: number; message?: string; status?: string; errors?: { reason?: string }[] }
}

interface ErrorInfo {
  status: number
  message: string
  reasons: string[]
  /** Google's error status, like RESOURCE_EXHAUSTED. */
  code: string
  retryAfter: string | null
}

async function readError(res: Response): Promise<ErrorInfo> {
  let body: ApiError = {}
  try {
    body = (await res.json()) as ApiError
  } catch {
    // Not JSON; go by the status code.
  }
  return {
    status: res.status,
    message: body.error?.message ?? '',
    reasons: (body.error?.errors ?? []).map((e) => e.reason ?? ''),
    code: body.error?.status ?? '',
    retryAfter: res.headers.get('Retry-After'),
  }
}

const isDailyLimit = (e: ErrorInfo) => e.reasons.includes('dailyLimitExceeded') || /per day/i.test(e.message)

const RATE_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded'])

/** Gmail's "slow down": too many requests in the last minute. Waiting fixes it. */
function isRateLimit(e: ErrorInfo): boolean {
  if (isDailyLimit(e)) return false
  if (e.status === 429) return true
  return (
    e.status === 403 &&
    (e.reasons.some((r) => RATE_REASONS.has(r)) || e.code === 'RESOURCE_EXHAUSTED' || /quota exceeded|rate limit|too many requests/i.test(e.message))
  )
}

function describeError(e: ErrorInfo): string {
  if (e.reasons.includes('accessNotConfigured') || /has not been used|is disabled/i.test(e.message)) {
    return 'The Gmail API is turned off in your Google Cloud project. Turn it on (APIs & Services → Library → Gmail API), wait a minute, and sync again.'
  }
  if (isDailyLimit(e)) {
    return 'Your Google Cloud project has used up its Gmail allowance for today. The receipts read so far are saved: sync again tomorrow to continue.'
  }
  if (isRateLimit(e)) {
    return 'Gmail is limiting how fast Expenser can read your mail. The receipts read so far are saved: wait a few minutes and click Sync Gmail again to continue.'
  }
  if (e.status === 403 && (e.reasons.includes('insufficientPermissions') || /insufficient/i.test(e.message))) {
    return 'Expenser was not given permission to read Gmail. Sync again and allow "View your email messages and settings".'
  }
  if (e.status === 401) return 'Google sign-in expired. Sync again to sign in.'
  return `Gmail returned an error (${e.status}${e.message ? `: ${e.message}` : ''}).`
}

/** Retry-After is seconds or a date; returns milliseconds within 1 s–2 min, or null. */
function retryAfterMs(header: string | null, now: number): number | null {
  if (!header) return null
  const seconds = Number(header)
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 1000), 120_000) : null
}

// Gmail allows each user 15,000 quota units a minute, and reading one email
// costs 5. Starting requests at least 40 ms apart keeps a sync at about half
// of that. If Gmail still says "slow down", every request pauses, retries,
// and the rest of the sync goes more slowly.
const SPACING_MS = 40
const MAX_SPACING_MS = 250
/** Seconds to pause after each "slow down" in a row, unless Gmail says how long. */
const SLOW_DOWN_WAITS = [5, 15, 30, 60, 60, 60]

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal!.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function gmailApi(
  getToken: TokenProvider,
  options: {
    fetch?: typeof fetch
    delay?: (ms: number) => Promise<void>
    now?: () => number
    /** Stops waiting and downloading. */
    signal?: AbortSignal
    /** Gmail asked to slow down; every request now waits about `ms`. */
    onSlowDown?: (ms: number) => void
  } = {},
): GmailApi {
  const { signal, onSlowDown } = options
  const doFetch = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init))
  const delay = options.delay ?? ((ms: number) => sleep(ms, signal))
  const now = options.now ?? Date.now

  // Shared by all requests in flight, so a pause holds every one of them.
  let nextStart = 0
  let spacing = SPACING_MS
  let pausedUntil = 0

  async function wait(ms: number) {
    if (ms > 0) await delay(ms)
    signal?.throwIfAborted()
  }

  /** Wait for this request's turn. */
  async function turn() {
    const t = now()
    const start = Math.max(t, nextStart)
    nextStart = start + spacing
    await wait(start - t)
  }

  async function call<T>(path: string): Promise<T> {
    let fresh = false
    let hiccups = 0
    let slowDowns = 0
    for (;;) {
      await turn()
      const token = await getToken(fresh)
      const res = await doFetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal })
      if (res.ok) return (await res.json()) as T
      if (res.status === 401 && !fresh) {
        fresh = true
        continue
      }
      // Server hiccups: back off briefly and retry a few times.
      if (res.status >= 500 && hiccups < 4) {
        await wait(500 * 2 ** hiccups++)
        continue
      }
      const e = await readError(res)
      if (isRateLimit(e) && slowDowns < SLOW_DOWN_WAITS.length) {
        const pause = retryAfterMs(e.retryAfter, now()) ?? SLOW_DOWN_WAITS[slowDowns] * 1000
        slowDowns++
        const t = now()
        // Requests already in flight get refused too; only a new pause slows the sync down further.
        if (t >= pausedUntil) spacing = Math.min(spacing * 2, MAX_SPACING_MS)
        pausedUntil = Math.max(pausedUntil, t + pause)
        nextStart = Math.max(nextStart, pausedUntil)
        onSlowDown?.(pausedUntil - t)
        continue
      }
      throw new GmailError(describeError(e))
    }
  }

  return {
    profile: () => call<{ emailAddress: string }>('/profile'),
    async listIds(query) {
      const ids: string[] = []
      let pageToken = ''
      do {
        const params = new URLSearchParams({ q: query, maxResults: '500' })
        if (pageToken) params.set('pageToken', pageToken)
        const page = await call<{ messages?: { id: string }[]; nextPageToken?: string }>(`/messages?${params}`)
        ids.push(...(page.messages ?? []).map((m) => m.id))
        pageToken = page.nextPageToken ?? ''
      } while (pageToken)
      return ids
    },
    async getRaw(id) {
      const msg = await call<{ raw: string; internalDate?: string }>(`/messages/${encodeURIComponent(id)}?format=raw`)
      return { raw: base64UrlToBytes(msg.raw), internalDate: Number(msg.internalDate) || Date.now() }
    },
  }
}

// ── Sync ──────────────────────────────────────────────────────────────────────

export interface SyncProgress {
  phase: 'searching' | 'downloading'
  done: number
  total: number
}

export interface SyncResult extends SaveResult {
  /** Emails that matched the search. */
  found: number
  stopped: boolean
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  let failed = false
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++
      try {
        out[i] = await fn(items[i])
      } catch (e) {
        failed = true // don't start the rest
        throw e
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

const BATCH = 20

/**
 * Search Gmail from `since` (yyyy-mm-dd), download emails not saved yet,
 * oldest first, and save them as receipts batch by batch.
 */
export async function syncGmail(options: {
  api: GmailApi
  query: string
  since: string
  database?: ExpenserDB
  pdfText?: PdfTextReader
  onProgress?: (p: SyncProgress) => void
  signal?: AbortSignal
}): Promise<SyncResult> {
  const { api, query, since, pdfText, onProgress, signal } = options
  const database = options.database ?? db
  const startedAt = new Date().toISOString()
  onProgress?.({ phase: 'searching', done: 0, total: 0 })

  const ids = (await api.listIds(gmailQuery(query, since))).reverse()
  const saved = new Set((await database.receipts.where('gmailId').anyOf(ids).toArray()).map((r) => r.gmailId))
  const todo = ids.filter((id) => !saved.has(id))
  const result: SyncResult = {
    found: ids.length, added: 0, linked: 0, known: ids.length - todo.length, noTotal: 0, duplicates: 0, failed: [], stopped: false,
  }

  for (let i = 0; i < todo.length; i += BATCH) {
    if (signal?.aborted) {
      result.stopped = true
      break
    }
    onProgress?.({ phase: 'downloading', done: i, total: todo.length })
    let batch
    try {
      batch = await mapLimit(todo.slice(i, i + BATCH), 4, async (id) => ({ gmailId: id, ...(await api.getRaw(id)) }))
    } catch (e) {
      // Stopped mid-batch: the emails saved so far are kept, the rest are read next time.
      if (signal?.aborted) {
        result.stopped = true
        break
      }
      throw e
    }
    const r = await saveEmails(batch, database, pdfText)
    result.added += r.added
    result.linked += r.linked
    result.known += r.known
    result.noTotal += r.noTotal
    result.duplicates += r.duplicates
    result.failed.push(...r.failed)
  }
  if (!result.stopped) {
    onProgress?.({ phase: 'downloading', done: todo.length, total: todo.length })
    await setSetting('gmailLastSync', startedAt, database)
  }
  return result
}

// ── Google sign-in (Google Identity Services, token model) ────────────────────

interface TokenResponse {
  access_token: string
  expires_in: number
  scope: string
  error?: string
  error_description?: string
}

interface TokenClient {
  requestAccessToken(overrides?: { prompt?: string }): void
}

interface GoogleOAuth2 {
  initTokenClient(config: {
    client_id: string
    scope: string
    callback: (response: TokenResponse) => void
    error_callback?: (error: { type: string; message?: string }) => void
  }): TokenClient
  hasGrantedAllScopes(response: TokenResponse, ...scopes: string[]): boolean
  revoke(token: string, done?: () => void): void
}

declare global {
  interface Window {
    google?: { accounts?: { oauth2?: GoogleOAuth2 } }
  }
}

let loading: Promise<GoogleOAuth2> | null = null

/** Load Google's sign-in script. Load it before the user clicks Sync so the popup opens straight away. */
export function loadGoogleSignIn(): Promise<GoogleOAuth2> {
  const ready = window.google?.accounts?.oauth2
  if (ready) return Promise.resolve(ready)
  loading ??= new Promise<GoogleOAuth2>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = GIS_SRC
    script.async = true
    script.onload = () => {
      const oauth2 = window.google?.accounts?.oauth2
      if (oauth2) resolve(oauth2)
      else reject(new GmailError('Google sign-in did not load.'))
    }
    script.onerror = () => {
      loading = null
      script.remove()
      reject(new GmailError('Could not load Google sign-in. Check your connection, or allow accounts.google.com if an ad blocker is on.'))
    }
    document.head.appendChild(script)
  })
  return loading
}

/** Holds one Google access token in memory, asking for a new one through Google's popup when needed. */
export class GoogleSignIn {
  private token: { value: string; expires: number } | null = null
  private client: TokenClient | null = null
  private waiting: { resolve: (token: string) => void; reject: (e: Error) => void } | null = null
  readonly clientId: string

  constructor(clientId: string) {
    this.clientId = clientId
  }

  get signedIn(): boolean {
    return !!this.token && Date.now() < this.token.expires
  }

  getToken: TokenProvider = async (fresh = false) => {
    if (!fresh && this.token && Date.now() < this.token.expires - 60_000) return this.token.value
    const oauth2 = await loadGoogleSignIn()
    this.client ??= oauth2.initTokenClient({
      client_id: this.clientId,
      scope: GMAIL_SCOPE,
      callback: (response) => {
        const waiting = this.waiting
        this.waiting = null
        if (response.error || !response.access_token) {
          waiting?.reject(new GmailError(`Google sign-in failed: ${response.error_description ?? response.error ?? 'no token'}.`))
        } else if (!oauth2.hasGrantedAllScopes(response, GMAIL_SCOPE)) {
          waiting?.reject(
            new GmailError('Expenser needs permission to read your Gmail. Sync again and allow "View your email messages and settings".'),
          )
        } else {
          this.token = { value: response.access_token, expires: Date.now() + response.expires_in * 1000 }
          waiting?.resolve(response.access_token)
        }
      },
      error_callback: (error) => {
        const waiting = this.waiting
        this.waiting = null
        waiting?.reject(
          new GmailError(
            error.type === 'popup_failed_to_open'
              ? 'Your browser blocked the Google sign-in window. Allow pop-ups for this site and try again.'
              : error.type === 'popup_closed'
                ? 'The Google sign-in window was closed before it finished.'
                : `Google sign-in failed${error.message ? `: ${error.message}` : ''}.`,
          ),
        )
      },
    })
    return new Promise<string>((resolve, reject) => {
      this.waiting?.reject(new GmailError('Another sign-in started.'))
      this.waiting = { resolve, reject }
      // An empty prompt only asks for consent the first time.
      this.client!.requestAccessToken({ prompt: '' })
    })
  }

  /** Revoke Expenser's access to Gmail (the next sync asks again). */
  async signOut(): Promise<void> {
    const token = this.token?.value
    this.token = null
    if (!token) return
    const oauth2 = await loadGoogleSignIn()
    await new Promise<void>((resolve) => oauth2.revoke(token, resolve))
  }
}

const sessions = new Map<string, GoogleSignIn>()

export function googleSignIn(clientId: string): GoogleSignIn {
  let s = sessions.get(clientId)
  if (!s) sessions.set(clientId, (s = new GoogleSignIn(clientId)))
  return s
}

/** A Google OAuth client id looks like "1234-abc.apps.googleusercontent.com". */
export function looksLikeClientId(id: string): boolean {
  return /^[\w-]+\.apps\.googleusercontent\.com$/.test(id.trim())
}
