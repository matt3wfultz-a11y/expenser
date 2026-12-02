export type CategoryGroup = 'Schedule C' | 'Schedule A' | 'Custom' | 'Other'

export interface Category {
  /** Stable id. Built-ins use fixed ids (e.g. "sc-18"); custom ones are "custom-<uuid>". */
  id: string
  name: string
  group: CategoryGroup
  /** IRS form line (e.g. "24b"). Null for custom and non-tax categories. */
  line: string | null
  description: string
  /** Share of the amount that counts as deductible, 0–100 (meals are 50). */
  deductiblePct: number
  /** Custom categories can roll up into a built-in tax category's line. */
  parentId: string | null
  /** Case-insensitive whole-word matches used to suggest this category. */
  keywords: string[]
  builtin: boolean
  /** Hidden categories are left out of pickers but keep their transactions. */
  hidden: boolean
  /** Transfers, card payments and income are left out of expense totals. */
  excluded: boolean
}

export type SuggestionSource = 'history' | 'keyword'

export interface Transaction {
  id?: number
  importId: number
  account: string
  /** ISO yyyy-mm-dd when the source date could be parsed, otherwise the raw text. */
  date: string
  description: string
  /** Positive = money out (an expense). Negative = money in (refund, credit). */
  amount: number
  categoryId: string | null
  suggestedId: string | null
  suggestionSource: SuggestionSource | null
  notes: string
  merchantKey: string
  fingerprint: string
}

/** Why a receipt is set aside: no total found, a repeat email for the same order, or the user's choice. */
export type IgnoreReason = 'no-total' | 'duplicate' | 'user'

/** How a receipt got its transaction: matched automatically, picked by hand, or added as a new transaction. */
export type ReceiptLink = 'auto' | 'manual' | 'added'

export interface Receipt {
  id?: number
  /** Message-ID header (or a hash of the email): an email is only ever saved once. */
  messageId: string
  /** Gmail's id for the message, when it came from a Gmail sync. */
  gmailId: string | null
  fromName: string
  fromAddress: string
  subject: string
  /** When the email was sent (ISO datetime), or "" if unknown. */
  sentAt: string
  merchant: string
  /** Purchase date, ISO yyyy-mm-dd. */
  date: string
  /** Amount paid; negative for a refund. Null when no total was found. */
  total: number | null
  tax: number | null
  orderNumber: string
  /** File names of the email's attachments (PDF invoices and the like). */
  attachments: string[]
  /** Size of the original email in bytes. */
  size: number
  transactionId: number | null
  link: ReceiptLink | null
  /** Transactions the user unlinked from this receipt; never matched to it again automatically. */
  rejected: number[]
  ignored: IgnoreReason | null
  notes: string
}

/** The original email, stored apart from the receipt so lists stay fast. */
export interface ReceiptOriginal {
  /** Same as the receipt's id. */
  id: number
  raw: Uint8Array
}

export interface Setting {
  key: string
  value: unknown
}

export interface ImportRecord {
  id?: number
  fileName: string
  account: string
  importedAt: string
  added: number
  duplicates: number
}
