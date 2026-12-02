// Builds raw RFC 822 emails for tests. Test-only; the app never imports this.

export interface TestEmail {
  from: string
  subject: string
  /** RFC 2822 date, e.g. "Tue, 03 Mar 2026 12:00:00 +0000". */
  date?: string
  messageId?: string | null
  html?: string
  text?: string
  attachments?: { filename: string; mimeType: string; content: Uint8Array }[]
}

function base64(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/.{76}/g, '$&\r\n')
}

function part(type: string, body: string): string {
  return `Content-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64(new TextEncoder().encode(body))}`
}

export function buildEmail(e: TestEmail): string {
  const headers = [
    `From: ${e.from}`,
    'To: me@example.com',
    `Subject: ${e.subject}`,
    `Date: ${e.date ?? 'Tue, 03 Mar 2026 12:00:00 +0000'}`,
    ...(e.messageId === null ? [] : [`Message-ID: <${e.messageId ?? `${Math.random().toString(36).slice(2)}@test`}>`]),
    'MIME-Version: 1.0',
  ]
  const bodies: string[] = []
  if (e.text !== undefined) bodies.push(part('text/plain', e.text))
  if (e.html !== undefined) bodies.push(part('text/html', e.html))
  const alt = 'alt-boundary'
  let body = bodies.length === 1 ? bodies[0] : `Content-Type: multipart/alternative; boundary="${alt}"\r\n\r\n${bodies.map((b) => `--${alt}\r\n${b}`).join('\r\n')}\r\n--${alt}--`
  if (e.attachments?.length) {
    const mixed = 'mixed-boundary'
    const atts = e.attachments.map(
      (a) =>
        `Content-Type: ${a.mimeType}; name="${a.filename}"\r\nContent-Disposition: attachment; filename="${a.filename}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64(a.content)}`,
    )
    body = `Content-Type: multipart/mixed; boundary="${mixed}"\r\n\r\n${[body, ...atts].map((b) => `--${mixed}\r\n${b}`).join('\r\n')}\r\n--${mixed}--`
  }
  return `${headers.join('\r\n')}\r\n${body}\r\n`
}

export function emailBytes(e: TestEmail): Uint8Array {
  return new TextEncoder().encode(buildEmail(e))
}

/** An HTML receipt laid out as a table, the way most stores send them. */
export function tableHtml(rows: [string, string][], intro = 'Thanks for your order!'): string {
  return `<!doctype html><html><head><style>td{padding:4px}</style><title>Receipt</title></head><body>
<div style="display:none">Your receipt is ready&zwnj;&nbsp;&zwnj;&nbsp;</div>
<p>${intro}</p>
<table>${rows.map(([a, b]) => `<tr><td>${a}</td><td align="right">${b}</td></tr>`).join('\n')}</table>
<p>Questions? Visit our help center. <a href="https://example.com/unsubscribe">Unsubscribe</a></p>
</body></html>`
}
