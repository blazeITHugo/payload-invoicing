/**
 * The provider seam.
 *
 * `payload-invoicing` owns the order → invoice lifecycle (when to issue, how to
 * stay idempotent, where to archive the PDF, who may download it). It knows
 * nothing about *how* an invoice is produced. That is a provider:
 *
 *   - `payload-superfaktura-adapter` posts to the SuperFaktúra API and gets
 *     back a real, sequence-numbered tax document plus a PDF.
 *   - an in-app renderer (e.g. `@react-pdf/renderer`) produces the PDF locally
 *     and reuses the order number as the invoice number.
 *
 * Both satisfy `InvoiceProvider`, so switching is a config change.
 */

/**
 * Canonical payment methods. Deliberately small — providers map these onto
 * their own vocabulary (SuperFaktúra, for instance, has ~15 payment types).
 */
export type InvoicePaymentMethod =
  | 'card'
  | 'transfer'
  | 'cod'
  | 'cash'
  | 'paypal'
  | 'other'

/** Canonical delivery methods, same rationale as `InvoicePaymentMethod`. */
export type InvoiceDeliveryMethod =
  | 'courier'
  | 'mail'
  | 'personal'
  | 'pickup_point'
  | 'haulage'

/**
 * One priced invoice row.
 *
 * `unitPriceMinor` is **VAT-INCLUSIVE** and in **minor units** (cents). The customer sees and is charged a gross figure,
 * and VAT is *extracted* from it, never added on top. Providers that want a net
 * unit price (SuperFaktúra does) derive it; they must never re-derive the gross,
 * because the gross is what was actually charged.
 */
export interface InvoiceLine {
  name: string
  /** Free-text detail rendered under the row (exploded bundle contents, harvest year, …). */
  description?: string | null
  sku?: string | null
  /** Unit of measure, e.g. `ks`, `l`. Provider default applies when omitted. */
  unit?: string | null
  quantity: number
  /** VAT-inclusive unit price, minor units. */
  unitPriceMinor: number
  /** VAT rate as a percentage, e.g. `19` — never a fraction. */
  vatRate: number
  /** `unitPriceMinor * quantity`. */
  grossMinor: number
  /** Net portion of `grossMinor`. */
  baseMinor: number
  /** `grossMinor - baseMinor`. */
  vatMinor: number
}

export interface InvoiceVatSummaryRow {
  vatRate: number
  baseMinor: number
  vatMinor: number
  grossMinor: number
}

export interface InvoiceAddress {
  street?: string | null
  street2?: string | null
  city?: string | null
  zip?: string | null
  /** ISO-3166-1 alpha-2, e.g. `SK`. Providers map to their own country ids. */
  countryCode?: string | null
}

export interface InvoiceCustomer {
  /** Person or company name as it should appear on the document. */
  name: string
  email?: string | null
  phone?: string | null
  /** Business id (IČO). */
  companyId?: string | null
  /** Tax id (DIČ). */
  taxId?: string | null
  /** VAT id (IČ DPH). */
  vatId?: string | null
  address?: InvoiceAddress | null
  deliveryAddress?: InvoiceAddress | null
}

/**
 * Issuer identity. Usually redundant with what the provider already holds on
 * the account side (SuperFaktúra keeps it as `MyData`), so it is optional —
 * supply it only when the local record should win.
 */
export interface InvoiceSupplier {
  legalName?: string | null
  address?: InvoiceAddress | null
  companyId?: string | null
  taxId?: string | null
  vatId?: string | null
  registerEntry?: string | null
  email?: string | null
  phone?: string | null
  web?: string | null
  issuedBy?: string | null
}

/**
 * The normalised invoice request. Everything downstream of the order mapping
 * speaks this — it is the only shape a provider ever sees.
 *
 * All money is **minor units**, all dates are `YYYY-MM-DD`.
 */
export interface InvoiceInput {
  /** Runtime-generated row identity. Persist with the provider for future lookup. */
  reconciliationId?: string
  orderId: string | number
  /** Our order number, e.g. `ORD-000123`. Not necessarily the invoice number. */
  orderNumber: string
  /** Optional bank matching symbol. Use variableSymbolFrom for an order-based value. */
  variableSymbol?: string | null
  constantSymbol?: string | null
  specificSymbol?: string | null
  /** ISO-4217, e.g. `EUR`. */
  currency: string
  /** ISO-639-2 three-letter code, e.g. `slo`. Provider default applies when omitted. */
  language?: string | null

  issueDate: string
  deliveryDate?: string | null
  dueDate?: string | null

  /** Whether the order was already paid at issue time (card) or not (COD). */
  paid: boolean
  paidAt?: string | null
  paymentMethod: InvoicePaymentMethod
  deliveryMethod?: InvoiceDeliveryMethod | null

  customer: InvoiceCustomer
  supplier?: InvoiceSupplier | null

  lines: InvoiceLine[]
  vatSummary: InvoiceVatSummaryRow[]
  totalBaseMinor: number
  totalVatMinor: number
  totalGrossMinor: number

  /** Rendered above the line items. */
  note?: string | null
  /** Never rendered on the document. */
  internalNote?: string | null
}

/** What a provider hands back after issuing. */
export interface IssuedInvoice {
  /** Provider-reported ISO currency. */
  currency: string
  /** Read from provider data, required for adoption. */
  reconciliationId?: string
  /** If supplied, must be non-empty and unique across all documents for this provider name. */
  externalId?: string | null
  /** Provider-side access token — treated as a secret by the core. */
  externalToken?: string | null
  /**
   * The legal invoice number. For SuperFaktúra this is `invoice_no_formatted`
   * off its own gapless sequence; for a local renderer it is the order number.
   */
  invoiceNumber: string
  /** The document itself. Omit only if `fetchPdf` can retrieve it later. */
  pdf?: Buffer
  /** Provider-reported totals, minor units — the core asserts these against the order. */
  totals: {
    baseMinor: number
    vatMinor: number
    grossMinor: number
  }
  /** Raw provider response, stored verbatim for audit. */
  raw?: unknown
}

export interface FetchPdfRef {
  externalId: string
  token?: string | null
  language?: string | null
}

/** Exact order number, but no document bearing this queue row's marker. */
export interface OtherInvoice {
  kind: 'other-document'
}

export interface InvoiceProvider {
  /** Test provider. Its documents are never archived as real invoices. */
  mock?: boolean
  /** Stable identifier stored on every invoice this provider issued. */
  name: string
  /**
   * Issue the invoice. **Not assumed to be idempotent** — the core serialises
   * and de-duplicates calls, because for a real accounting system a second call
   * mints a second legal document. With deferPdf, providers implementing
   * fetchPdf should return the reference before fetching the file.
   */
  issue(input: InvoiceInput, options?: { deferPdf: boolean }): Promise<IssuedInvoice>
  /** Re-fetch the PDF for an already-issued invoice. */
  fetchPdf?(ref: FetchPdfRef): Promise<Buffer>
  /**
   * Look up an invoice the provider may already hold for this order.
   *
   * The recovery path: if the process dies between calling the provider and
   * recording the result, the provider has a document we have no record of.
   * Return null only for absence. Return { kind: 'other-document' } for
   * an order-number collision that requires a staff decision.
   */
  findByOrderNumber?(orderNumber: string, reconciliationId: string): Promise<IssuedInvoice | OtherInvoice | null>
  /** Staff-selected document. Verify provider ID, type and order number before returning it. */
  findById?(externalId: string, orderNumber: string): Promise<IssuedInvoice | null>
  /** Reserved for future credit note support. Unused in 0.2.0. */
  credit?(input: InvoiceInput, parentExternalId: string): Promise<IssuedInvoice>
}
