import { APIError, flattenTopLevelFields } from 'payload'
import type { CollectionConfig, Config, Plugin } from 'payload'

import { buildInvoiceFilesCollection } from './collections/InvoiceFiles'
import { buildInvoicesCollection } from './collections/Invoices'
import { buildRearmEndpoint, buildDownloadEndpoint, buildRetryEndpoint, buildWorkerEndpoint } from './endpoints/downloadInvoice'
import { issueInvoiceOnOrder } from './hooks/issueInvoiceOnOrder'
import type { InvoicingPluginConfig, InvoiceLogger, ResolvedInvoicingConfig } from './types/config'
import { InvoiceError } from './utils/errors'

const defaultLogger: InvoiceLogger = {
  info: (msg, meta) => console.info(`[payload-invoicing] ${msg}`, meta ?? ''),
  warn: (msg, meta) => console.warn(`[payload-invoicing] ${msg}`, meta ?? ''),
  error: (msg, meta) => console.error(`[payload-invoicing] ${msg}`, meta ?? ''),
}

function defaultIsAdmin(user: unknown, adminCollection = 'users'): boolean {
  if (!user || typeof user !== 'object') return false
  const u = user as { roles?: unknown; role?: unknown; collection?: unknown }
  if (u.collection !== adminCollection) return false
  if (Array.isArray(u.roles)) return u.roles.includes('admin')
  return u.role === 'admin'
}

const resolvedConfigs = new WeakSet<InvoicingPluginConfig>()

export function resolveConfig(config: InvoicingPluginConfig): ResolvedInvoicingConfig {
  if (resolvedConfigs.has(config)) return config as ResolvedInvoicingConfig
  if (config.mode !== undefined && config.mode !== 'queued' && config.mode !== 'manual') {
    throw new InvoiceError('Choose queued or manual invoicing and configure a worker.', {
      code: 'INVALID_MODE',
    })
  }
  if (config.issueFrom !== undefined &&
      (!(config.issueFrom instanceof Date) || !Number.isFinite(config.issueFrom.getTime()))) {
    throw new InvoiceError('issueFrom must be a valid Date')
  }
  const pendingTimeoutMs = config.pendingTimeoutMs ?? 300_000
  if (!Number.isSafeInteger(pendingTimeoutMs) || pendingTimeoutMs < 60_000 || pendingTimeoutMs > 86_400_000) {
    throw new InvoiceError('pendingTimeoutMs must be between 60000 and 86400000')
  }
  const tolerance = config.totalMismatchToleranceMinor ?? 0
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new InvoiceError('Invalid totalMismatchToleranceMinor', { code: 'INVALID_TOLERANCE' })
  }
  const source = config.provider
  let provider: ResolvedInvoicingConfig['provider'] | undefined
  const resolved: ResolvedInvoicingConfig = {
    ...config,
    get provider() {
      return provider ??= typeof source === 'function' ? source() : source
    },
    ordersSlug: config.ordersSlug ?? 'orders',
    invoicesSlug: config.invoicesSlug ?? 'invoices',
    invoiceFilesSlug: config.invoiceFilesSlug ?? 'invoice-files',
    customerField: config.customerField ?? 'customer',
    isAdmin: config.isAdmin ?? defaultIsAdmin,
    totalMismatchToleranceMinor: tolerance,
    pendingTimeoutMs,
    skipPdfArchive: config.skipPdfArchive ?? false,
    mode: config.mode ?? 'queued',
    logger: config.logger ?? defaultLogger,
  }
  resolvedConfigs.add(resolved)
  return resolved
}

/**
 * Adds invoicing to a Payload config: the `invoices` + `invoice-files`
 * collections, the order hook that issues them, and the gated download and
 * retry endpoints.
 *
 * **Ordering matters.** If your orders collection comes from another plugin
 * (`@payloadcms/plugin-ecommerce` does), list this plugin *after* it — the hook
 * is attached to whatever orders collection exists at the time this runs.
 *
 * Storage is the host's: add the invoice-files slug to your storage plugin's
 * `collections` map, or the PDFs land on local disk.
 */
export const invoicingPlugin =
  (pluginConfig: InvoicingPluginConfig): Plugin =>
  (incomingConfig: Config): Config => {
    const disabled = pluginConfig.enabled === false
    const config = resolveConfig(disabled ? {
      ...pluginConfig, disableEndpoints: true, mode: 'manual',
      provider: { name: 'disabled', async issue() { throw new InvoiceError('Invoicing disabled') } },
    } : pluginConfig)
    if (config.mode === 'queued') {
      if (!config.issueFrom) {
        config.logger.warn('Set issueFrom to the installation date to allow automatic catch-up. Without it only new paid transitions enqueue invoices.')
      }
      const endpoint = config.disableEndpoints ? '' : ` or POST /api/${config.invoicesSlug}/process-pending`
      config.logger.warn(`Queued invoicing cannot verify worker activity. Schedule processPendingInvoices${endpoint} to issue invoices.`)
    }
    const collections = incomingConfig.collections ?? []

    const orders = collections.find((c) => c.slug === config.ordersSlug)
    if (!orders) {
      throw new InvoiceError(
        `payload-invoicing: no "${config.ordersSlug}" collection found. If it comes from another plugin, list invoicingPlugin after that plugin.`,
        { code: 'ORDERS_COLLECTION_MISSING', details: { ordersSlug: config.ordersSlug } },
      )
    }

    if (config.mode === 'queued' && config.issueFrom && orders.timestamps === false && !config.getOrderPaidAt &&
        !flattenTopLevelFields(orders.fields).some(field => field.name === 'paidAt')) {
      throw new InvoiceError('issueFrom requires order timestamps, a paidAt field or a getOrderPaidAt accessor.')
    }

    const ordersWithHook: CollectionConfig = {
      ...orders,
      hooks: {
        ...orders.hooks,
        afterChange: [...(orders.hooks?.afterChange ?? []), ...(disabled ? [] : [issueInvoiceOnOrder(config)])],
        beforeDelete: [...(orders.hooks?.beforeDelete ?? []), async ({ id, req }) => {
          const { docs } = await req.payload.find({
            collection: config.invoicesSlug, where: { order: { equals: id } },
            limit: 1, depth: 0, overrideAccess: true, req,
          })
          if (docs.length) throw new APIError('Cannot delete an order that has an invoice.', 409)
        }],
      },
    }

    const invoices = buildInvoicesCollection(config)

    const withEndpoints: CollectionConfig = config.disableEndpoints
      ? invoices
      : {
          ...invoices,
          endpoints: [
            ...(Array.isArray(invoices.endpoints) ? invoices.endpoints : []),
            buildDownloadEndpoint(config),
            buildRetryEndpoint(config),
            buildRetryEndpoint(config, 'issue-order'),
            buildRetryEndpoint(config, true),
            buildRetryEndpoint(config, 'resnapshot'),
            buildRetryEndpoint(config, 'requeue'),
            buildRetryEndpoint(config, 'attach'),
            buildRetryEndpoint(config, 'accept-reference'),
            buildRetryEndpoint(config, 'hold'),
            buildRetryEndpoint(config, 'release'),
            buildRearmEndpoint(config),
            ...(config.mode === 'queued' ? [buildWorkerEndpoint(config), buildWorkerEndpoint(config, 'get')] : []),
          ],
        }

    return {
      ...incomingConfig,
      collections: [
        ...collections.map((c) => (c.slug === config.ordersSlug ? ordersWithHook : c)),
        withEndpoints,
        buildInvoiceFilesCollection(config),
      ],
    }
  }

export default invoicingPlugin
