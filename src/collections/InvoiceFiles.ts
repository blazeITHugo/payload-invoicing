import type { Access, CollectionConfig } from 'payload'

import type { ResolvedInvoicingConfig } from '../types/config'

/**
 * The archived PDFs.
 *
 * Split out from `invoices` because Payload requires a file at create time on
 * an upload collection, and the invoicing runtime must be able to *claim* an
 * invoice row before it has a document to attach — that claim is what stops two
 * concurrent order webhooks from issuing two tax documents.
 *
 * The host must add this slug to its storage plugin's `collections` map:
 * `vercelBlobStorage({ collections: { media: true, 'invoice-files': true } })`.
 *
 * Direct read is staff-only. Customers never touch this collection; they go
 * through `GET /api/<invoicesSlug>/:id/pdf`, which authorises against the order
 * and then streams the file.
 */
export function buildInvoiceFilesCollection(config: ResolvedInvoicingConfig): CollectionConfig {
  const { invoiceFilesSlug, isAdmin } = config

  const adminOnly: Access = ({ req }) => Boolean(req.user && isAdmin(req.user, req.payload.config.admin.user))

  const defaultCollection: CollectionConfig = {
    slug: invoiceFilesSlug,
    labels: {
      singular: 'Invoice file',
      plural: 'Invoice files',
    },
    admin: {
      useAsTitle: 'filename',
      hidden: true,
      description:
        'Archived invoice PDFs. Managed by the invoicing runtime — do not upload here by hand.',
    },
    access: {
      read: adminOnly,
      create: adminOnly,
      update: adminOnly,
      delete: adminOnly,
    },
    upload: {
      mimeTypes: ['application/pdf'],
      // A random suffix keeps the underlying object key unguessable, which
      // matters because most blob stores serve the object directly and would
      // otherwise bypass Payload's access control entirely. It also sidesteps
      // the "blob already exists" throw on re-issue, since the Vercel Blob
      // adapter's put() does not pass allowOverwrite.
      disableLocalStorage: false,
    },
    fields: [
      {
        name: 'invoiceNumber',
        type: 'text',
        index: true,
        admin: { readOnly: true },
      },
    ],
  }

  return config.invoiceFilesCollectionOverride
    ? config.invoiceFilesCollectionOverride({ defaultCollection })
    : defaultCollection
}
