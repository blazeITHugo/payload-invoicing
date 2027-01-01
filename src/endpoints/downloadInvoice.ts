import { createHash, timingSafeEqual } from 'node:crypto'
import { resolve } from 'node:path'
import { createLocalReq, getFileByPath, NotFound, type Endpoint, type PayloadRequest } from 'payload'

import { isCustomer } from '../customerAccess'

import { acceptReference, issueOrder, attachInvoice, repairInvoice, rearmFailed, confirmAbsent, issueInvoiceForOrder, processPendingInvoices, type InvoiceDoc } from '../issueInvoice'
import type { ResolvedInvoicingConfig } from '../types/config'
import { describeError } from '../utils/errors'

/**
 * `GET /api/<invoicesSlug>/:id/pdf`
 *
 * The only route a customer ever uses. Authorises three ways — staff, the
 * signed-in owner of the order, or a request carrying the order's guest token —
 * and then streams the archived file.
 *
 * The provider's own PDF URL is never redirected to or disclosed. For
 * SuperFaktúra that URL is permanent and unauthenticated, and the document
 * carries the customer's full name and address, so handing it out would make
 * every invoice ever issued public to anyone who saw one link.
 */
export function buildDownloadEndpoint(config: ResolvedInvoicingConfig): Endpoint {
  const { invoicesSlug, invoiceFilesSlug, ordersSlug, customerField, guestTokenField, isAdmin } =
    config

  return {
    path: '/:id/pdf',
    method: 'get',
    handler: async (req: PayloadRequest) => {
      const { payload, user } = req
      const id = req.routeParams?.id as string | undefined
      if (!id) return jsonError('Missing invoice id', 400)

      const invoice = (await payload.findByID({
        collection: invoicesSlug,
        id,
        depth: 0,
        overrideAccess: true,
        disableErrors: true,
        req,
      })) as InvoiceDoc | null

      if (!invoice) return jsonError('Not found', 404)

      const orderId = invoice.order as string | number | null
      if (!orderId) return jsonError('Not found', 404)

      const order = (await payload.findByID({
        collection: ordersSlug,
        showHiddenFields: true,
        id: orderId,
        depth: 0,
        overrideAccess: true,
        disableErrors: true,
        req,
      })) as Record<string, unknown> | null

      if (!order) return jsonError('Not found', 404)

      const staff = Boolean(user && isAdmin(user, req.payload.config.admin.user))
      const owner = Boolean(user && isCustomer(req, config) && idOf(order[customerField]) === String(user.id))

      const suppliedToken = req.headers.get('X-Invoice-Token')
      const guestToken = guestTokenField ? order[guestTokenField] : null
      const validTime = !config.guestTokenExpiresAtField ||
        Date.parse(String(order[config.guestTokenExpiresAtField])) > Date.now()
      const guest = validTime && typeof guestToken === 'string' && guestToken && suppliedToken &&
        timingSafeEqual(digest(guestToken), digest(suppliedToken))

      if (!staff && !owner && !guest) return jsonError('Not found', 404)

      const fileId = idOf(invoice.pdf)
      if (!fileId) {
        return jsonError(
          invoice.status === 'failed'
            ? 'This invoice could not be issued.'
            : 'This invoice is not ready yet.',
          409,
        )
      }

      const file = (await payload.findByID({
        collection: invoiceFilesSlug,
        id: fileId,
        depth: 0,
        overrideAccess: true,
        disableErrors: true,
        req,
      })) as InvoiceDoc | null

      if (!file) return jsonError('Not found', 404)

      const filename = file.filename
      if (typeof filename !== 'string' || !/^[a-zA-Z0-9._-]+\.pdf$/i.test(filename)) {
        return jsonError('Invalid archived filename', 502)
      }

      const upstream = await readArchive(req, invoiceFilesSlug, file, filename).catch(() => null)
      if (upstream?.status !== 200 || !upstream.body) {
        return jsonError('Could not read the archived invoice', 502)
      }

      return new Response(upstream.body, {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'inline; filename="invoice.pdf"',
          ...privateHeaders,
        },
      })
    },
  }
}

/** Use only stored metadata. Never pass guest query parameters to an adapter. */
async function readArchive(req: PayloadRequest, collection: string, file: InvoiceDoc, filename: string) {
  const { upload } = req.payload.collections[collection].config
  if (!upload) return null

  if (upload.handlers?.length) {
    const prefix = typeof file.prefix === 'string' ? file.prefix : undefined
    const params = { collection, filename, prefix }
    const localReq = await createLocalReq({}, req.payload)
    localReq.routeParams = { collection, filename }
    const headers = new Headers()
    for (const handler of upload.handlers) {
      const response = await handler(localReq, { doc: file, headers, params })
      if (response instanceof Response) return response
    }
  }

  if (upload.disableLocalStorage) return null
  const local = await getFileByPath(resolve(upload.staticDir || collection, filename))
  return local && new Response(new Uint8Array(local.data))
}

/**
 * `POST /api/<invoicesSlug>/:id/retry` — staff-only.
 *
 * Re-runs issuing for a `failed` (or stale `pending`) row. Safe to hit twice:
 * the claim in phase 1 serialises, and a provider implementing
 * `findByOrderNumber` will be asked before anything new is created.
 */
export function buildRearmEndpoint(config: ResolvedInvoicingConfig): Endpoint {
  return {
    path: '/rearm', method: 'post',
    async handler(req) {
      if (!req.user || !config.isAdmin(req.user, req.payload.config.admin.user)) return jsonError('Not found', 404)
      let includeNeedsAttention = false
      if (req.body) {
        try {
          const body = await req.json?.()
          includeNeedsAttention = typeof body === 'object' && body !== null &&
            'includeNeedsAttention' in body && body.includeNeedsAttention === true
        } catch {
          return jsonError('Invalid rearm request', 400)
        }
      }
      return Response.json(await rearmFailed({ payload: req.payload, req, config, includeNeedsAttention }))
    },
  }
}

function validOrderId(req: PayloadRequest, slug: string, id: string) {
  if (!id.trim() || id.includes('\0')) return false
  const { collections, db } = req.payload
  const custom = collections[slug].customIDType
  if (custom === 'text') return true
  if (custom === 'number' || db.defaultIDType === 'number') {
    return /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)) && (custom === 'number' || Number(id) <= 2147483647)
  }
  // The PostgreSQL adapter uses UUIDs for its built-in text IDs.
  return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)
}

export function buildRetryEndpoint(
  config: ResolvedInvoicingConfig, action: boolean | 'issue-order' | 'resnapshot' | 'requeue' | 'attach' | 'accept-reference' | 'hold' | 'release' = false,
): Endpoint {
  const { invoicesSlug, isAdmin } = config

  return {
    path: action === 'issue-order' ? '/issue-order/:orderId' : action === false ? '/:id/retry' : action === 'attach' ? '/:id/attach/:externalId'
      : '/:id/' + (action === true ? 'confirm-absent' : action) + '/:attempt',
    method: 'post',
    handler: async (req: PayloadRequest) => {
      const { payload, user } = req
      if (!user || !isAdmin(user, req.payload.config.admin.user)) return user ? jsonError('Not found', 404) : jsonError('Forbidden', 403)

      try {
        if (action === 'issue-order') {
          const orderId = String(req.routeParams?.orderId ?? '')
          if (!validOrderId(req, config.ordersSlug, orderId)) return jsonError('Invalid order id', 400)
          const result = await issueOrder({ payload, req, orderId, config })
          return Response.json({ ok: true, status: result?.status ?? null })
        }
        const id = req.routeParams?.id as string | undefined
        if (!id) return jsonError('Missing invoice id', 400)

        const invoice = (await payload.findByID({
          collection: invoicesSlug,
          id,
          depth: 0,
          overrideAccess: true,
          disableErrors: true,
          req,
        })) as InvoiceDoc | null

        if (!invoice) return jsonError('Not found', 404)

        const orderId = invoice.order as string | number | null
        if (!orderId) return jsonError('Invoice has no order', 409)

        const args = { payload, req, orderId, config }
        const attempt = Number(req.routeParams?.attempt)
        let result
        if (action === true) result = await confirmAbsent(args, invoice.id, attempt)
        else if (action === false) result = await issueInvoiceForOrder(args)
        else if (action === 'accept-reference') result = await acceptReference(args, invoice.id, attempt)
        else if (action === 'attach') result = await attachInvoice(args, invoice.id, String(req.routeParams?.externalId ?? ''))
        else result = await repairInvoice(args, invoice.id, attempt, action)
        return Response.json({ ok: true, status: result?.status ?? null })
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'STALE_CONFIRMATION') {
          return jsonError('Refresh the invoice and review its current state.', 409)
        }
        if (action === 'issue-order') {
          if (err instanceof NotFound) return jsonError('Order not found', 404)
          config.logger.error('invoicing: issue-order failed', { orderId: req.routeParams?.orderId, error: describeError(err) })
          return jsonError('Could not issue invoice for this order', 502)
        }
        return Response.json({ ok: false, error: describeError(err) }, { status: 502 })
      }
    },
  }
}

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status, headers: privateHeaders })
}

function idOf(value: unknown): string | null {
  if (value == null) return null
  if (typeof value === 'object') {
    const id = (value as { id?: unknown }).id
    return id == null ? null : String(id)
  }
  return String(value)
}

const privateHeaders = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
}

function digest(value: string) {
  return createHash('sha256').update(value).digest()
}

export function buildWorkerEndpoint(config: ResolvedInvoicingConfig, method: 'post' | 'get' = 'post'): Endpoint {
  return {
    path: '/process-pending',
    method,
    handler: async (req) => {
      const { user, payload } = req
      const auth = req.headers.get('authorization') ?? ''
      const secret = config.workerSecret
      const scheduler = secret?.trim() && timingSafeEqual(digest(auth), digest('Bearer ' + secret))
      // A GET must carry explicit credentials. Browser cookies alone could trigger a cross-site run.
      const staff = user && (method === 'post' || auth) && config.isAdmin(user, payload.config.admin.user)
      if (!scheduler && !staff) return user ? jsonError('Not found', 404) : jsonError('Forbidden', 403)
      const limit = Number(req.searchParams?.get('limit') ?? 20)
      const budgetMs = Number(req.searchParams?.get('budgetMs') ?? 30_000)
      try {
        return Response.json(await processPendingInvoices({ payload, config, limit, budgetMs }), { headers: privateHeaders })
      } catch (error) {
        if (error instanceof RangeError) return jsonError(error.message, 400)
        throw error
      }
    },
  }
}
