/**
 * Provider-agnostic invoicing runtime for PayloadCMS.
 *
 * Issues one invoice per order through a pluggable provider, archives the PDF
 * through Payload's own storage layer, and serves it from an access-controlled
 * endpoint. The provider decides *what* an invoice is; this package decides
 * when it happens, that it happens exactly once, and who may read it.
 *
 * @packageDocumentation
 */

export { invoicingPlugin, resolveConfig } from './plugin'
export { default } from './plugin'

export { confirmAbsent, issueInvoiceForOrder, processPendingInvoices } from './issueInvoice'
export type { InvoiceDoc, IssueInvoiceArgs } from './issueInvoice'

export { buildInvoicesCollection } from './collections/Invoices'
export { buildInvoiceFilesCollection } from './collections/InvoiceFiles'

export { issueInvoiceOnOrder, defaultShouldIssue, skipInvoicing } from './hooks/issueInvoiceOnOrder'

export { buildDownloadEndpoint, buildRearmEndpoint, buildRetryEndpoint, buildWorkerEndpoint } from './endpoints/downloadInvoice'

export {
  buildLine,
  buildVatSummary,
  isoDate,
  splitVat,
  toMinor,
  totalsOf,
  variableSymbolFrom,
} from './utils/money'
export type { AmountUnit } from './utils/money'

export { InvoiceError, describeError } from './utils/errors'
export type { InvoiceErrorOptions } from './utils/errors'

export type {
  BuildInvoiceInputArgs,
  InvoiceLogger,
  InvoicingPluginConfig,
  OrderDoc,
  ResolvedInvoicingConfig,
  ShouldIssueArgs,
} from './types/config'

export type {
  FetchPdfRef,
  InvoiceAddress,
  InvoiceCustomer,
  InvoiceDeliveryMethod,
  InvoiceInput,
  InvoiceLine,
  InvoicePaymentMethod,
  InvoiceProvider,
  InvoiceSupplier,
  InvoiceVatSummaryRow,
  IssuedInvoice,
  OtherInvoice,
} from './types/provider'
