import type { CollectionConfig, PayloadRequest, TypeWithID } from 'payload'

import type { InvoiceInput, InvoiceProvider, InvoiceSupplier } from './provider'

/** An order document as far as this package is concerned: an id and whatever else. */
export type OrderDoc = TypeWithID & Record<string, unknown>

export interface BuildInvoiceInputArgs {
  order: OrderDoc
  req: PayloadRequest
}

export interface ShouldIssueArgs {
  doc: OrderDoc
  previousDoc?: OrderDoc
  operation: 'create' | 'update'
}

export interface InvoiceLogger {
  info: (msg: string, meta?: Record<string, unknown>) => void
  warn: (msg: string, meta?: Record<string, unknown>) => void
  error: (msg: string, meta?: Record<string, unknown>) => void
}

export interface InvoicingPluginConfig {
  /** Set `false` to keep the collections but disable issuing and endpoints. */
  enabled?: boolean

  /**
   * The issuing provider. Pass a factory to defer construction (and env
   * reads) until first use.
   */
  provider: InvoiceProvider | (() => InvoiceProvider)

  /**
   * Maps a populated order document onto the normalised `InvoiceInput`.
   *
   * Required and host-specific by design: this package cannot guess your field
   * names, your VAT rates, or which of billing/shipping wins. Getting it wrong
   * produces a wrong tax document, so it is never inferred.
   *
   * The order is re-fetched at `depth: 2` before this is called, so
   * relationships (products, variants) are populated.
   */
  buildInvoiceInput: (args: BuildInvoiceInputArgs) => InvoiceInput | Promise<InvoiceInput>

  /** Orders collection slug. Default `orders`. */
  ordersSlug?: string
  /** Invoices collection slug. Default `invoices`. */
  invoicesSlug?: string
  /** Archived-PDF upload collection slug. Default `invoice-files`. */
  invoiceFilesSlug?: string

  /**
   * Whether this order change should issue an invoice.
   * Default: the order is paid, processing or completed.
   * Return `false` to keep issuing manual.
   */
  shouldIssue?: (args: ShouldIssueArgs) => boolean

  /** Inclusive cutoff for historical creates and catch-up saves. */
  issueFrom?: Date
  /** Payment date as a Date, ISO string or epoch milliseconds. Nullish falls back to createdAt. */
  getOrderPaidAt?: (order: OrderDoc) => Date | string | number | null | undefined

  /** Optional gross check. Return the paid amount in minor units, or null to skip. */
  getOrderTotalMinor?: (order: OrderDoc) => number | null | undefined
  /** @deprecated Use getOrderTotalMinor. */
  orderTotalMinor?: (order: OrderDoc) => number | null | undefined
  /** Record mapping failures on the row by default. Throw to roll back the transaction. */
  onEnqueueError?: 'record' | 'throw'

  /** Optional extra eligibility gate at claim time. Explicit cancellations and refunds always win. */
  isOrderEligible?: (order: OrderDoc) => boolean

  /** Optional bearer secret scoped to process-pending. Use a high-entropy random value. */
  workerSecret?: string

  /** Queue in the order transaction (default), or manage issuing yourself. */
  mode?: 'queued' | 'manual'

  /**
   * Field on the order holding an unguessable guest token. When set, a download request carrying a matching X-Invoice-Token header
   * is authorised. Omit to require a logged-in owner or an admin.
   */
  guestTokenField?: string
  /** Optional ISO timestamp field. Missing or invalid expiry denies guest access when configured. */
  guestTokenExpiresAtField?: string

  /** Field on the order pointing at the customer user. Default `customer`. */
  customerField?: string

  /**
   * Decides whether the authenticated user is staff. Default: membership in the Payload admin collection with a
   * `roles` array containing `admin`, or `role === 'admin'`.
   */
  isAdmin?: (user: unknown, adminCollection?: string) => boolean

  /** Issuer identity, when the local record should win over the provider's. */
  supplier?: InvoiceSupplier

  /** ISO-639-2 document language, e.g. `slo`. */
  defaultLanguage?: string

  /**
   * Accepted drift between the provider's reported gross total and the order's,
   * in minor units. Anything larger is recorded as a `failed` invoice rather
   * than silently accepted — a tax document that disagrees with what the card
   * was charged is worse than no tax document. Default `0`.
   */
  totalMismatchToleranceMinor?: number

  /**
   * Skip archiving the PDF. The download endpoint then returns 409. Default `false`.
   */
  skipPdfArchive?: boolean

  /**
   * How long a `pending` claim stays authoritative. A crash between claiming a
   * row and hearing back from the provider would otherwise wedge that order
   * forever. After this window the row may be re-claimed — at which point the
   * runtime asks the provider whether it already issued this order (see
   * `InvoiceProvider.findByOrderNumber`) rather than blindly issuing again.
   * Default 5 minutes.
   */
  pendingTimeoutMs?: number

  /** Reshape the generated Invoices collection (add fields, admin config, …). */
  invoicesCollectionOverride?: (args: {
    defaultCollection: CollectionConfig
  }) => CollectionConfig

  /** Reshape the generated invoice-files upload collection. */
  invoiceFilesCollectionOverride?: (args: {
    defaultCollection: CollectionConfig
  }) => CollectionConfig

  /** Set `true` to skip registering the download/retry endpoints. */
  disableEndpoints?: boolean

  logger?: InvoiceLogger
}

/** Config after defaults have been applied — what the internals actually read. */
export interface ResolvedInvoicingConfig
  extends Omit<InvoicingPluginConfig, 'provider' | 'enabled'> {
  provider: InvoiceProvider
  ordersSlug: string
  invoicesSlug: string
  invoiceFilesSlug: string
  customerField: string
  isAdmin: (user: unknown, adminCollection?: string) => boolean
  totalMismatchToleranceMinor: number
  pendingTimeoutMs: number
  skipPdfArchive: boolean
  mode: 'queued' | 'manual'
  logger: InvoiceLogger
}
