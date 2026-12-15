# Expenser

Sort the expenses in your bank and credit card CSV exports into IRS tax
categories, plus categories you make up yourself, then export totals by tax
line. Pull purchase receipts out of your Gmail and keep each one with the
charge it paid for.

Expenser is a static web app. It runs entirely in your browser and is hosted on
GitHub Pages. Your transactions and receipts are stored in the browser
(IndexedDB) and are never uploaded anywhere, including GitHub.

## What it does

- **Imports CSVs** from most US banks and cards. It finds the date,
  description and amount columns on its own (including separate debit/credit
  columns and summary lines above the header). It detects whether spending
  shows as negative or positive, and lets you correct anything it got wrong
  before importing. Re-importing an overlapping export skips rows you already
  have.
- **Imports PDF statements** too, read in the browser with pdf.js. It picks
  out lines that start with a date and end with an amount, fills in the year
  when the statement leaves it out (December dates on a January statement go
  to the previous year), and uses running balances to tell deposits from
  withdrawals. Every row is shown before import so you can untick anything
  that isn't a transaction. Scanned (image-only) PDFs have no text to read;
  use the bank's CSV download for those. CSV is still the most reliable
  format.
- **Built-in tax categories:**
  - Schedule C (business expenses), lines 8–30 plus cost of goods sold, with
    meals at 50%.
  - Schedule A (itemized deductions): medical, state and local taxes, mortgage
    interest, charity and more.
  - "Personal", "Transfer or card payment" and "Income" for everything else.
- **Your own categories.** Give each one a name, an optional IRS line it counts
  toward, a deductible percentage, and keywords. For example, "Music gear"
  counting toward Schedule C line 22, or "Kids' activities" with no tax line,
  just for tracking. Built-in categories you don't need can be hidden.
- **Review queue with suggestions.** Each uncategorized transaction gets a
  suggestion, accepted with one click. Suggestions come first from what you
  picked for that merchant before, then from keywords. You can filter, search,
  group by merchant, bulk-assign, accept all suggestions, and add notes such as
  the business purpose of a meal.
- **Receipts from your email.** Expenser searches your Gmail for purchase
  emails (receipts, order confirmations, invoices) and reads the merchant,
  purchase date, total, sales tax and order number from each one. If the email
  body has no total, it reads an attached PDF invoice instead. Other mail
  services work too: save receipts as `.eml` files and drop them in.
  - Each receipt is **linked to the card charge that paid for it** when the
    amount matches to the cent, the charge posted within a few days, and the
    merchant name matches the charge description (including statement
    abbreviations such as `AMZN` and processor prefixes such as `SQ *` and
    `PAYPAL *`). Charges with the same amount but no merchant match are offered
    as one-click suggestions rather than linked automatically.
  - A receipt with no matching charge, for something paid in cash or from an
    account you don't import, can be **added as a transaction**. If the charge
    turns up in a later import, Expenser offers to switch to it so the purchase
    isn't counted twice.
  - Emails with no total (marketing, shipping notices) and repeat emails for an
    order already saved are kept but **set aside**. You can correct anything
    that was read wrong, and the original email is always one click away.
  - The **year-end download** is a zip with a folder per tax line. Each receipt
    is there as the original email (`.eml`), a page that opens in any browser,
    and its PDF attachments, plus `receipts.csv` listing every receipt with its
    charge and tax line. The transactions CSV also gets a Receipt column.
- **Summary by tax year.** Totals by form and line, with custom categories
  rolled into the line they count toward. Export to CSV for your preparer.
- **Backup and restore** as a JSON file, receipts and their emails included.
  Use it to keep a copy or to move between computers.

## Using it

1. Download transactions as CSV (or a PDF statement) from your bank or card's website.
2. **Import**: drop the files in, check the preview, and click Import. Use the
   same account name each time for the same card so duplicates are caught.
   Click "Try sample data" to try it out without real data.
3. **Receipts** (optional): connect Gmail once (see below), then click
   **Sync Gmail** whenever you like. Each sync picks up where the last one left
   off. Link or add whatever is in "Needs a match".
4. **Review**: pick a category for each transaction, or accept the suggestion.
   Transactions with a receipt show a Receipt button.
5. **Categories**: add your own categories, or hide ones you don't use.
6. **Summary**: check totals for the tax year and download CSVs. On the
   Receipts tab, download the year's receipts as a zip.
7. **Backup**: download a backup from time to time. Data lives only in the
   browser you used, and clearing site data deletes it.

> Expenser is a bookkeeping aid, not tax advice. Totals are before limits
> applied on the return (the 7.5%-of-AGI medical floor, the state and local
> tax cap, depreciation rules and so on). Check with a tax professional.

## Connecting Gmail

Expenser has no server, so Gmail access works through a Google OAuth client ID
that you create in your own Google Cloud project. It's free and takes about ten
minutes. The Receipts tab walks you through it and shows the exact origin to
enter.

1. In the [Google Cloud console](https://console.cloud.google.com/projectcreate),
   create a project, for example "Expenser".
2. Turn on the [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com)
   for it.
3. In [Google Auth Platform](https://console.cloud.google.com/auth/overview)
   (the OAuth consent screen), click Get started. Enter an app name and your
   email, and choose audience **External**. Leave the app in **Testing** and add
   your Gmail address as a test user.
4. Under **Clients**, create a **Web application** client. Add your site's
   origin under **Authorized JavaScript origins**, for example
   `https://<your-username>.github.io`, plus `http://localhost:5173` if you run
   it locally. No redirect URI is needed.
5. Paste the client ID (`….apps.googleusercontent.com`) into the Receipts tab.
   To build it into the site instead, so you don't have to paste it on each
   device, add a repository variable named `GOOGLE_CLIENT_ID` under
   **Settings → Secrets and variables → Actions → Variables**. Client IDs are
   not secret.

On the first sync, Google warns that it hasn't verified the app. That's
expected for an app only you use: click Continue and allow "View your email
messages and settings". While the project is in Testing, Google asks you to
approve again about once a week.

How the access works:

- Expenser asks for the read-only Gmail scope (`gmail.readonly`). It can't
  send, delete or change mail.
- Google's sign-in popup gives the page an access token that lasts an hour. It
  is kept in memory only, never saved. **Sign out of Google** (under Search and
  connection settings) revokes it.
- Emails go straight from Google's API to your browser. Nothing goes through
  any other server.
- Gmail limits how fast one account can be read. Expenser paces its downloads
  to stay under that limit, and if Gmail still asks it to slow down, it pauses
  and carries on by itself. If Gmail keeps refusing, the sync stops with a
  message; the receipts read so far are kept, so sync again a few minutes later.
- When you view a receipt, images and styles that would load from the web are
  removed, since they can report that the email was opened. Tick **Load images
  from the web** to see them.
- The search Expenser uses is editable. By default it looks for subjects with
  receipt, order, invoice, purchase or payment, and skips shipping updates.
  Emails it can't find a total in are saved but set aside, so a broad search is
  fine.

## Publishing on GitHub Pages

The workflow in `.github/workflows/deploy.yml` lints, tests and builds every
push. On the repository's default branch it also deploys the site to Pages.

One-time setup: in the repository on GitHub, open **Settings → Pages** and set
**Source** to **GitHub Actions**. The next push to the default branch (or a
manual run of the workflow from the Actions tab) publishes the site at
`https://<your-username>.github.io/expenser/`.

The build uses relative asset paths and hash-based URLs (`#/review`), so it works
under any repository name without configuration.

## Development

Requires Node.js 22 or newer.

```bash
npm install
npm run dev       # local dev server
npm test          # unit tests (Vitest)
npm run lint      # oxlint
npm run build     # type-check and build into dist/
npm run preview   # serve the production build
```

### Layout

| Path | What's there |
| --- | --- |
| `src/lib/csv.ts` | CSV reading, column detection, amount/date parsing, sign handling |
| `src/lib/pdfText.ts`, `src/lib/statement.ts` | PDF text extraction and statement-line parsing |
| `src/lib/taxCategories.ts` | Built-in Schedule C / Schedule A categories and keywords |
| `src/lib/suggest.ts` | Merchant normalization and suggestions (past picks, then keywords) |
| `src/lib/db.ts` | IndexedDB storage (Dexie): import with de-duplication, categorizing, receipt auto-linking, settings, backup |
| `src/lib/email.ts` | Raw email parsing (postal-mime) and HTML-to-text for the receipt rules |
| `src/lib/receiptExtract.ts` | Rules that read merchant, date, total, tax and order number from an email |
| `src/lib/receiptMatch.ts` | Pairing receipts with card charges (amount, date window, merchant name) |
| `src/lib/receipts.ts` | Saving emails as receipts, linking, adding as transactions, editing |
| `src/lib/gmail.ts` | Google sign-in (token kept in memory), Gmail REST calls and incremental sync |
| `src/lib/receiptExport.ts` | Year-end receipts zip, and stripping remote content from email HTML |
| `src/lib/summary.ts` | Totals by tax line, including custom-category roll-ups |
| `src/lib/export.ts` | CSV exports |
| `src/views/` | The Import, Receipts, Review, Categories, Summary and Backup screens |
| `src/components/ReceiptDialog.tsx` | Receipt viewer and editor (email in a sandboxed frame) |
| `public/sample-transactions.csv` | Sample data used by "Try sample data" |

## Credits

Started from the official [Vite](https://vite.dev) React + TypeScript template.
The CSV parsing rules and the starting Schedule C keyword lists are ported from
[realtonkaa/smart-expense-categorizer](https://github.com/realtonkaa/smart-expense-categorizer)
(MIT). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
