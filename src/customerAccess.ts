import type { PayloadRequest } from 'payload'
import type { ResolvedInvoicingConfig } from './types/config'

/** Only a single-target relationship gives an unambiguous owner for an ID-only query. */
export function isCustomer(req: PayloadRequest, config: ResolvedInvoicingConfig): boolean {
  const fields = req.payload.collections[config.ordersSlug].config.flattenedFields
  const field = fields.find((field) => field.name === config.customerField)
  return Boolean(req.user && field?.type === 'relationship' && !field.hasMany &&
    typeof field.relationTo === 'string' && req.user.collection === field.relationTo)
}
