/**
 * The single structured error for the invoicing runtime and every provider.
 *
 * `code` is a stable taxonomy for grouping (`PROVIDER_REJECTED`,
 * `TOTAL_MISMATCH`, `PDF_FETCH_FAILED`, …) — never put dynamic values in it.
 * `details` carries the dynamic payload.
 */
export interface InvoiceErrorOptions {
  /** Stable error code — used for grouping and downstream branching. */
  code?: string
  /** The provider may already hold a document. Only retry via lookup. */
  requiresReconciliation?: boolean
  /** Only true for definitive rejection before document creation. */
  notCreated?: boolean
  /** Known provider document ID when a create response cannot be fully verified. */
  externalId?: string
  /** Minimum delay before a safe retry. */
  retryAfterMs?: number
  /** Dynamic details (order id, provider response, amounts, …). */
  details?: Record<string, unknown>
  /** Original error, surfaced via ES2022 `Error.cause`. */
  cause?: unknown
}

export class InvoiceError extends Error {
  public readonly externalId?: string
  public readonly notCreated: boolean
  public readonly retryAfterMs?: number
  public readonly code: string
  public readonly requiresReconciliation: boolean
  public readonly details?: Record<string, unknown>

  constructor(message: string, options: InvoiceErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'InvoiceError'
    this.externalId = options.externalId
    this.requiresReconciliation = Boolean(options.externalId || options.requiresReconciliation)
    this.notCreated = options.notCreated === true && !this.requiresReconciliation
    this.retryAfterMs = options.retryAfterMs
    this.code = options.code ?? 'INVOICE_ERROR'
    if (options.details) {
      this.details = options.details
    }
  }
}

/** Flattens any thrown value into something safe to persist in `lastError`. */
export function describeError(err: unknown): string {
  if (err instanceof Error) {
    const code = 'code' in err && typeof err.code === 'string' ? `[${err.code}] ` : ''
    return `${code}${err.message}`
  }
  return typeof err === 'string' ? err : 'Unknown invoicing error'
}
