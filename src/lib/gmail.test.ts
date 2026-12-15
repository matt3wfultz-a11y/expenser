import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildEmail, tableHtml } from '../test/email'
import { ensureBuiltins, ExpenserDB, getSetting } from './db'
import { base64UrlToBytes, type GmailApi, gmailApi, GmailError, gmailQuery, syncGmail } from './gmail'

function toBase64Url(text: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(text)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const noDelay = async () => {}

describe('gmailQuery', () => {
  it('adds a start date a day early', () => {
    expect(gmailQuery('subject:receipt', '2026-03-01')).toBe('subject:receipt after:2026/2/28')
    expect(gmailQuery(' subject:receipt ', '2026-01-01')).toBe('subject:receipt after:2025/12/31')
  })
})

describe('base64UrlToBytes', () => {
  it('decodes unpadded base64url', () => {
    expect(new TextDecoder().decode(base64UrlToBytes(toBase64Url('Hello, receipts? ~~~>')))).toBe('Hello, receipts? ~~~>')
  })
})

describe('gmailApi', () => {
  it('pages through search results', async () => {
    const urls: string[] = []
    const api = gmailApi(async () => 'tok', {
      fetch: async (input) => {
        const url = String(input)
        urls.push(url)
        return url.includes('pageToken=p2') ? json({ messages: [{ id: 'c' }] }) : json({ messages: [{ id: 'a' }, { id: 'b' }], nextPageToken: 'p2' })
      },
    })
    expect(await api.listIds('subject:receipt after:2026/1/1')).toEqual(['a', 'b', 'c'])
    expect(new URL(urls[0]).searchParams.get('q')).toBe('subject:receipt after:2026/1/1')
  })

  it('gets a fresh token once when Google says the old one expired', async () => {
    const tokens: boolean[] = []
    const seen: string[] = []
    const api = gmailApi(
      async (fresh) => {
        tokens.push(!!fresh)
        return fresh ? 'new' : 'old'
      },
      {
        fetch: async (_input, init) => {
          const auth = new Headers(init?.headers).get('Authorization')!
          seen.push(auth)
          return auth === 'Bearer old' ? json({}, 401) : json({ raw: toBase64Url('Subject: hi\r\n\r\nbody'), internalDate: '1772539200000' })
        },
      },
    )
    const msg = await api.getRaw('m1')
    expect(new TextDecoder().decode(msg.raw)).toContain('Subject: hi')
    expect(msg.internalDate).toBe(1772539200000)
    expect(seen).toEqual(['Bearer old', 'Bearer new'])
    expect(tokens).toEqual([false, true])
  })

  it('retries rate limits and explains common setup problems', async () => {
    let calls = 0
    const flaky = gmailApi(async () => 't', {
      delay: noDelay,
      fetch: async () => (++calls < 3 ? json({}, 429) : json({ emailAddress: 'me@example.com' })),
    })
    expect(await flaky.profile()).toEqual({ emailAddress: 'me@example.com' })

    const off = gmailApi(async () => 't', {
      fetch: async () =>
        json({ error: { code: 403, message: 'Gmail API has not been used in project 123 before or it is disabled.', errors: [{ reason: 'accessNotConfigured' }] } }, 403),
    })
    await expect(off.profile()).rejects.toThrow(/Gmail API is turned off/)
    await expect(off.profile()).rejects.toBeInstanceOf(GmailError)
  })

  /** A pretend clock: waiting moves it forward instead of sleeping. */
  function clock() {
    let t = 1_000_000
    const waits: number[] = []
    return { waits, now: () => t, delay: async (ms: number) => void (waits.push(ms), (t += ms)) }
  }

  // What Gmail sent back when a sync read mail too fast.
  const perMinuteQuota = () =>
    json(
      {
        error: {
          code: 403,
          message:
            "Quota exceeded for quota metric 'Total Query Cost' and limit 'Units per minute per user' of service 'gmail.googleapis.com' for consumer 'project_number:123'.",
          status: 'PERMISSION_DENIED',
        },
      },
      403,
    )

  it('spaces requests out to stay under Gmail’s per-minute limit', async () => {
    const c = clock()
    const starts: number[] = []
    const api = gmailApi(async () => 't', {
      ...c,
      fetch: async () => {
        starts.push(c.now() - 1_000_000)
        return json({ emailAddress: 'me@example.com' })
      },
    })
    for (let i = 0; i < 3; i++) await api.profile()
    expect(starts).toEqual([0, 40, 80])
  })

  it('pauses and retries when Gmail says it is reading too fast', async () => {
    const c = clock()
    const slowDowns: number[] = []
    let calls = 0
    const api = gmailApi(async () => 't', {
      ...c,
      onSlowDown: (ms) => slowDowns.push(ms),
      fetch: async () => (++calls <= 2 ? perMinuteQuota() : json({ emailAddress: 'me@example.com' })),
    })
    expect(await api.profile()).toEqual({ emailAddress: 'me@example.com' })
    expect(c.waits).toEqual([5000, 15000])
    expect(slowDowns).toEqual([5000, 15000])
  })

  it('slows down once when several downloads are refused together', async () => {
    // The clock stands still here, as the three refusals arrive together.
    const waits: number[] = []
    const slowDowns: number[] = []
    let calls = 0
    const api = gmailApi(async () => 't', {
      now: () => 1_000_000,
      delay: async (ms) => void waits.push(ms),
      onSlowDown: (ms) => slowDowns.push(ms),
      fetch: async () => (++calls <= 3 ? perMinuteQuota() : json({ raw: '', internalDate: '1' })),
    })
    await Promise.all([api.getRaw('a'), api.getRaw('b'), api.getRaw('c')])
    expect(slowDowns).toEqual([5000, 5000, 5000])
    // Later requests go 80 ms apart: twice as slow as before, not 8 times.
    await api.getRaw('d')
    await api.getRaw('e')
    expect(waits.at(-1)! - waits.at(-2)!).toBe(80)
  })

  it('waits as long as Gmail asks', async () => {
    const c = clock()
    let calls = 0
    const api = gmailApi(async () => 't', {
      ...c,
      fetch: async () => (++calls === 1 ? new Response('', { status: 429, headers: { 'Retry-After': '7' } }) : json({ emailAddress: 'a' })),
    })
    await api.profile()
    expect(c.waits).toEqual([7000])
  })

  it('gives up with a clear message if Gmail keeps saying slow down', async () => {
    const c = clock()
    let calls = 0
    const api = gmailApi(async () => 't', {
      ...c,
      fetch: async () => {
        calls++
        return perMinuteQuota()
      },
    })
    await expect(api.profile()).rejects.toThrow(/limiting how fast.*read so far are saved/)
    expect(calls).toBe(7)
    expect(c.waits).toEqual([5000, 15000, 30000, 60000, 60000, 60000])
  })

  it('does not retry a daily limit', async () => {
    let calls = 0
    const api = gmailApi(async () => 't', {
      delay: noDelay,
      fetch: async () => {
        calls++
        return json({ error: { code: 403, message: 'Daily Limit Exceeded', errors: [{ reason: 'dailyLimitExceeded' }] } }, 403)
      },
    })
    await expect(api.profile()).rejects.toThrow(/allowance for today/)
    expect(calls).toBe(1)
  })

  it('stops a pause when the sync is stopped', async () => {
    const controller = new AbortController()
    const api = gmailApi(async () => 't', {
      signal: controller.signal,
      onSlowDown: () => controller.abort(),
      fetch: async () => perMinuteQuota(),
    })
    await expect(api.profile()).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('syncGmail', () => {
  let database: ExpenserDB
  let n = 0
  beforeEach(async () => {
    database = new ExpenserDB(`gmail-test-${n++}`)
    await ensureBuiltins(database)
  })
  afterEach(async () => {
    await database.delete()
  })

  const mailbox: Record<string, string> = {
    m3: buildEmail({ from: 'Lyft <no-reply@lyftmail.com>', subject: 'Your ride with Sam', messageId: 'm3@x', date: 'Thu, 05 Mar 2026 12:00:00 +0000', html: tableHtml([['Total charged', '$12.50']]) }),
    m2: buildEmail({ from: 'Shop <news@shop.com>', subject: 'Your order is waiting', messageId: 'm2@x', html: '<p>Come back!</p>' }),
    m1: buildEmail({ from: 'Acme <billing@acme.com>', subject: 'Receipt #1001', messageId: 'm1@x', text: 'Total: $20.00' }),
  }

  function fakeApi(fetched: string[]): GmailApi {
    return {
      profile: async () => ({ emailAddress: 'me@example.com' }),
      listIds: async () => Object.keys(mailbox),
      getRaw: async (id) => {
        fetched.push(id)
        return { raw: new TextEncoder().encode(mailbox[id]), internalDate: Date.UTC(2026, 2, 3) }
      },
    }
  }

  it('saves new emails oldest first, then only downloads what is new', async () => {
    const fetched: string[] = []
    const progress: string[] = []
    const result = await syncGmail({
      api: fakeApi(fetched),
      query: 'subject:receipt',
      since: '2026-01-01',
      database,
      onProgress: (p) => progress.push(`${p.phase} ${p.done}/${p.total}`),
    })
    expect(result).toMatchObject({ found: 3, added: 3, known: 0, noTotal: 1, stopped: false })
    expect(fetched.sort()).toEqual(['m1', 'm2', 'm3'])
    expect((await database.receipts.toArray()).map((r) => [r.gmailId, r.merchant, r.total])).toEqual([
      ['m1', 'Acme', 20],
      ['m2', 'Shop', null],
      ['m3', 'Lyft', 12.5],
    ])
    expect(progress).toEqual(['searching 0/0', 'downloading 0/3', 'downloading 3/3'])
    expect(await getSetting('gmailLastSync', database)).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    const again: string[] = []
    expect(await syncGmail({ api: fakeApi(again), query: 'q', since: '2026-01-01', database })).toMatchObject({ found: 3, added: 0, known: 3 })
    expect(again).toEqual([])
  })

  it('stops between batches when asked, without moving the last-sync date', async () => {
    const controller = new AbortController()
    controller.abort()
    const result = await syncGmail({ api: fakeApi([]), query: 'q', since: '2026-01-01', database, signal: controller.signal })
    expect(result).toMatchObject({ stopped: true, added: 0 })
    expect(await getSetting('gmailLastSync', database)).toBeUndefined()
  })

  it('reports a stop in the middle of a batch as stopped, not as an error', async () => {
    const controller = new AbortController()
    const api: GmailApi = {
      ...fakeApi([]),
      getRaw: async () => {
        controller.abort()
        throw controller.signal.reason
      },
    }
    const result = await syncGmail({ api, query: 'q', since: '2026-01-01', database, signal: controller.signal })
    expect(result).toMatchObject({ stopped: true, added: 0 })
    expect(await getSetting('gmailLastSync', database)).toBeUndefined()
  })
})
