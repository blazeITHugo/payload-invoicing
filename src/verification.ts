import { createHash, randomUUID } from 'node:crypto'
import type { PayloadRequest } from 'payload'
import type { OrderDoc, ResolvedInvoicingConfig } from './types/config'
import type { InvoiceInput, IssuedInvoice } from './types/provider'
import type { InvoiceDoc } from './issueInvoice'
import { InvoiceError } from './utils/errors'

export function isPaid(order: OrderDoc) {
  return ['processing', 'completed', 'paid'].includes(String(order.status))
}

export async function mapOrder(order: OrderDoc, req: PayloadRequest, config: ResolvedInvoicingConfig) {
  const transaction = await req.transactionID
  const input = await config.buildInvoiceInput({ order, req })
  if ((await req.transactionID) !== transaction) throw new InvoiceError('Order transaction changed during mapping')
  if (String(order.id) !== String(input.orderId) || typeof input.orderNumber !== 'string' || !input.orderNumber.trim() ||
      !Number.isSafeInteger(input.totalGrossMinor) || !/^[A-Z]{3}$/.test(input.currency)) {
    throw new InvoiceError('Invalid invoice input', { code: 'INVALID_INPUT' })
  }
  const total = (config.getOrderTotalMinor ?? config.orderTotalMinor)?.(order)
  if (total != null && (!Number.isSafeInteger(total) || total !== input.totalGrossMinor)) {
    throw new InvoiceError('Mapped gross differs from the order total in minor units', { code: 'ORDER_TOTAL_MISMATCH' })
  }
  return {
    ...input,
    language: input.language ?? config.defaultLanguage,
    supplier: input.supplier ?? config.supplier,
  }
}

export function snapshot(input: InvoiceInput) {
  const canonical = JSON.stringify(input, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
  })
  return {
    paidGross: input.totalGrossMinor,
    currency: input.currency,
    inputHash: createHash('sha256').update(canonical).digest('hex'),
  }
}

export function newSnapshot(input: InvoiceInput) {
  // Detach mapper-owned objects and hash the same JSON representation that Postgres stores.
  const invoiceInput: InvoiceInput = JSON.parse(JSON.stringify(input))
  return { ...snapshot(invoiceInput), invoiceInput, mappingFailed: false, reconciliationId: randomUUID() }
}

export function checkDocument(
  document: IssuedInvoice, row: InvoiceDoc, tolerance: number, found: boolean,
) {
  const totals = document?.totals
  if (!totals || ![totals.baseMinor, totals.vatMinor, totals.grossMinor].every(Number.isSafeInteger)) {
    throw new InvoiceError('Provider totals missing or invalid', {
      code: 'TOTALS_REQUIRED', requiresReconciliation: true,
    })
  }
  const drift = Math.abs(totals.grossMinor - Number(row.paidGross))
  if (!Number.isFinite(drift) || drift > tolerance) {
    throw new InvoiceError(
      `Provider total ${totals.grossMinor} disagrees with order total ${row.paidGross} by ${drift} minor units`,
      { code: 'TOTAL_MISMATCH', requiresReconciliation: true },
    )
  }
  if (document.currency !== row.currency ||
      ((found || document.reconciliationId != null) && document.reconciliationId !== row.reconciliationId)) {
    throw new InvoiceError('Invoice currency or reconciliation marker does not match', {
      code: 'DOCUMENT_MISMATCH', requiresReconciliation: true,
    })
  }
}
