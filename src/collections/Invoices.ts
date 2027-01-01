import type { Access, CollectionConfig, FieldAccess } from 'payload'

import { isCustomer } from '../customerAccess'
import type { ResolvedInvoicingConfig } from '../types/config'

/**
 * Builds the `invoices` collection — the record of what was issued.
 *
 * Deliberately *not* an upload collection: Payload demands a file at create
 * time, and the runtime has to claim a row before it calls the provider (that
 * claim is what stops two concurrent order webhooks from minting two tax
 * documents). The PDF lands in the sibling `invoice-files` collection and is
 * referenced by the `pdf` relationship.
 */
export function buildInvoicesCollection(config: ResolvedInvoicingConfig): CollectionConfig {
  const { invoicesSlug, invoiceFilesSlug, ordersSlug, customerField, isAdmin } = config

  /** Admins see everything; a signed-in customer sees only their own orders' invoices. */
  const readAccess: Access = ({ req }) => {
    const { user } = req
    if (!user) return false
    if (isAdmin(user, req.payload.config.admin.user)) return true
    if (!isCustomer(req, config)) return false
    return {
      [`order.${customerField}`]: { equals: user.id },
    }
  }

  const adminOnlyField: FieldAccess = ({ req }) => Boolean(req.user && isAdmin(req.user, req.payload.config.admin.user))

  const defaultCollection: CollectionConfig = {
    slug: invoicesSlug,
    indexes: [{ fields: ['provider', 'externalId'], unique: true }],
    labels: {
      singular: 'Invoice',
      plural: 'Invoices',
    },
    admin: {
      useAsTitle: 'invoiceNumber',
      defaultColumns: ['invoiceNumber', 'order', 'status', 'totalGross', 'issuedAt'],
      description:
        'Issued tax documents. Rows are created by the invoicing runtime — editing them by hand does not change anything at the provider.',
    },
    access: {
      read: readAccess,
      create: () => false,
      update: () => false,
      delete: () => false,
    },
    fields: [
      {
        name: 'order',
        type: 'relationship',
        relationTo: ordersSlug,
        required: true,
        index: true,
        unique: true,
        admin: {
          readOnly: true,
          description:
            'One invoice per order. The unique constraint is the last line of defence against issuing a duplicate tax document.',
        },
      },
      {
        name: 'invoiceNumber',
        type: 'text',
        index: true,
        admin: {
          readOnly: true,
          position: 'sidebar',
          description: "The provider's legal invoice number — not the order number.",
        },
      },
      {
        name: 'status',
        type: 'select',
        required: true,
        defaultValue: 'pending',
        index: true,
        options: [
          { label: 'Mock (test only)', value: 'mock' },
          { label: 'Pending', value: 'pending' },
          { label: 'Issued', value: 'issued' },
          { label: 'Archived', value: 'archived' },
          { label: 'Cancelled', value: 'cancelled' },
          { label: 'Failed', value: 'failed' },
          { label: 'Needs staff attention', value: 'needs-attention' },
        ],
        admin: {
          position: 'sidebar',
          description:
            'pending → queued, in flight or interrupted. issued → the provider accepted it. archived → the PDF is stored here too. failed → see lastError, retry from the endpoint.',
        },
      },
      {
        name: 'provider',
        type: 'text',
        index: true,
        admin: { readOnly: true, position: 'sidebar' },
      },
      {
        name: 'issuedAt',
        type: 'date',
        admin: { readOnly: true, position: 'sidebar' },
      },
      {
        name: 'externalId',
        type: 'text',
        index: true,
        access: { read: adminOnlyField },
        admin: { readOnly: true, description: "The provider's own invoice id." },
      },
      {
        name: 'externalToken',
        type: 'text',
        access: { read: adminOnlyField, update: adminOnlyField },
        admin: {
          readOnly: true,
          description:
            'Provider PDF access token. Treat as a secret — for SuperFaktúra it forms a permanent, unauthenticated public URL to a document carrying the customer’s full name and address.',
        },
      },
      {
        name: 'pdf',
        type: 'relationship',
        relationTo: invoiceFilesSlug,
        access: { read: adminOnlyField },
        admin: {
          readOnly: true,
          description:
            'The archived document. Customers reach it through the download endpoint, never through this relationship.',
        },
      },
      {
        name: 'currency',
        type: 'text',
        admin: { readOnly: true },
      },
      {
        name: 'totalBase',
        type: 'number',
        admin: { readOnly: true, description: 'Net total, minor units.' },
      },
      {
        name: 'totalVat',
        type: 'number',
        admin: { readOnly: true, description: 'VAT total, minor units.' },
      },
      {
        name: 'totalGross',
        type: 'number',
        admin: { readOnly: true, description: 'Gross total, minor units.' },
      },
      {
        name: 'attempts',
        type: 'number',
        defaultValue: 0,
        admin: { readOnly: true, position: 'sidebar' },
      },
      ...(['reconciliationId', 'inputHash', 'documentLanguage', 'orderNumber'] as const).map(name => ({
        name, type: 'text' as const, access: { read: adminOnlyField }, admin: { readOnly: true },
      })),
      {
        name: 'mappingFailed', type: 'checkbox', defaultValue: false,
        access: { read: adminOnlyField },
        admin: { readOnly: true, description: 'Mapping failed before any provider request.' },
      },
      {
        name: 'invoiceInput', type: 'json', access: { read: adminOnlyField },
        admin: { readOnly: true, description: 'Frozen invoice request. Contains customer details.' },
      },
      {
        name: 'paidGross', type: 'number', access: { read: adminOnlyField },
        admin: { readOnly: true, description: 'Gross at enqueue, in minor units.' },
      },
      {
        name: 'nextAttemptAt', type: 'date', index: true,
        access: { read: adminOnlyField }, admin: { readOnly: true },
      },
      {
        name: 'reconciliationLog', type: 'json',
        access: { read: adminOnlyField }, admin: { readOnly: true },
      },
      {
        name: 'createStartedAt', type: 'date', access: { read: adminOnlyField },
        admin: { readOnly: true },
      },
      {
        name: 'claimedAt',
        type: 'date',
        access: { read: adminOnlyField },
        admin: {
          readOnly: true,
          description:
            'When the current attempt claimed this row. A `pending` claim older than the configured timeout is assumed dead and may be re-claimed.',
        },
      },
      {
        name: 'referenceMatches', type: 'checkbox', defaultValue: false,
        access: { read: adminOnlyField },
        admin: { readOnly: true, description: 'Live provider currency and any returned marker matched the snapshot.' },
      },
      {
        name: 'onHold', type: 'checkbox', defaultValue: false,
        access: { read: adminOnlyField }, admin: { readOnly: true },
      },
      {
        name: 'requiresReconciliation',
        type: 'checkbox',
        defaultValue: false,
        access: { read: adminOnlyField },
        admin: { readOnly: true, description: 'Retry may only recover an existing provider document.' },
      },
      {
        name: 'lastError',
        type: 'textarea',
        access: { read: adminOnlyField },
        admin: { readOnly: true },
      },
      {
        name: 'raw',
        type: 'json',
        access: { read: adminOnlyField },
        admin: {
          readOnly: true,
          description: 'Verbatim provider response, kept for audit.',
        },
      },
    ],
  }

  return config.invoicesCollectionOverride
    ? config.invoicesCollectionOverride({ defaultCollection })
    : defaultCollection
}
