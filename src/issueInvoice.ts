import type { Payload, PayloadRequest, TypeWithID } from 'payload'
import { createLocalReq } from 'payload'
import { withPaymentLock } from 'payload-payment-shared'

import type { OrderDoc, ResolvedInvoicingConfig } from './types/config'
import { checkDocument, isPaid, mapOrder, newSnapshot, snapshot } from './verification'
import type { InvoiceInput, IssuedInvoice } from './types/provider'
import { describeError, InvoiceError } from './utils/errors'

export type InvoiceDoc = TypeWithID & Record<string, unknown>

export interface IssueInvoiceArgs {
  payload: Payload
  req: PayloadRequest
  orderId: string | number
  config: ResolvedInvoicingConfig
}

type Action = 'issue-order' | 'worker' | 'retry' |
  { invoiceId: string | number; kind: 'accept-reference'; attempt: number } |
  { invoiceId: string | number; kind: 'confirmed-absent'; attempt: number } |
  { invoiceId: string | number; kind: 'attach'; externalId: string }

// An additional guard for a live but superseded request on this instance.
// Across processes the operator still needs independent provider confirmation.
const activeCreates = new Set<string>()
// Attempt 29 schedules the first daily retry. Stop after seven of them.
const maxDefiniteFailures = 36

export function issueInvoiceForOrder(args: IssueInvoiceArgs) {
  return issue(args, 'retry')
}

export function issueOrder(args: IssueInvoiceArgs) {
  return issue(args, 'issue-order')
}

export function confirmAbsent(args: IssueInvoiceArgs, invoiceId: string | number, attempt: number) {
  return issue(args, { invoiceId, attempt, kind: 'confirmed-absent' })
}

export async function processPendingInvoices({
  payload, config, limit = 20, budgetMs = 30_000,
}: Pick<IssueInvoiceArgs, 'payload' | 'config'> & { limit?: number; budgetMs?: number }) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError('Invalid batch size')
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > 300_000) throw new RangeError('Invalid time budget')
  const deadline = Date.now() + budgetMs
  const cutoff = new Date(Date.now() - config.pendingTimeoutMs).toISOString()
  const due = { less_than_equal: new Date().toISOString() }
  const available = { or: [{ claimedAt: { exists: false } }, { claimedAt: { less_than: cutoff } }] }
  const { docs } = await payload.find({
    collection: config.invoicesSlug, overrideAccess: true, depth: 0, limit, sort: 'updatedAt',
    where: {
      onHold: { not_equals: true },
      or: [
        { status: { equals: 'pending' }, ...available },
        { status: { equals: 'failed' }, requiresReconciliation: { equals: false }, nextAttemptAt: due },
        { status: { equals: 'failed' }, requiresReconciliation: { equals: false },
          attempts: { equals: 0 }, invoiceInput: { exists: false }, nextAttemptAt: { exists: false },
          claimedAt: { exists: false }, createStartedAt: { exists: false }, externalId: { exists: false },
          invoiceNumber: { exists: false }, externalToken: { exists: false }, issuedAt: { exists: false } },
        ...(config.skipPdfArchive ? [] : [{
          status: { equals: 'issued' }, pdf: { exists: false }, requiresReconciliation: { equals: false },
          and: [available, { or: [{ nextAttemptAt: { exists: false } }, { nextAttemptAt: due }] }],
        }]),
      ],
    },
  })
  let scanned = 0
  let snapshotRetries = 0
  const failed: TypeWithID['id'][] = []
  for (const row of docs) {
    if (Date.now() >= deadline) break
    scanned++
    if (needsSnapshot(row)) snapshotRetries++
    try {
      const req = await createLocalReq({}, payload)
      const result = await issue({ payload, req, orderId: row.order, config }, 'worker')
      if (result?.status === 'needs-attention' || (needsSnapshot(row) && result?.status === 'cancelled')) failed.push(row.id)
    } catch (error) {
      failed.push(row.id)
      config.logger.error('invoicing: batch item failed', { id: row.id, error: describeError(error) })
    }
  }
  const { docs: oldest } = await payload.find({
    collection: config.invoicesSlug, overrideAccess: true, depth: 0, limit: 1, sort: 'createdAt',
    where: { status: { in: ['failed', 'needs-attention'] } }, select: { createdAt: true },
  })
  const oldestFailure = oldest[0] ? { id: oldest[0].id, createdAt: oldest[0].createdAt } : null
  return { scanned, failed, snapshotRetries, oldestFailure, skippedEligible: skipStats(payload, config.invoicesSlug).count }
}

function readOrder(args: IssueInvoiceArgs, req: PayloadRequest): Promise<OrderDoc> {
  return args.payload.findByID({
    collection: args.config.ordersSlug, id: args.orderId, depth: 2, overrideAccess: true, req,
  })
}

function safeToResume(row: InvoiceDoc) {
  return !row.onHold && !row.requiresReconciliation && !row.claimedAt && !row.createStartedAt && !hasReference(row)
}

function needsSnapshot(row: InvoiceDoc) {
  // A legacy row with previous attempts and no input is not proof of a mapping failure.
  return ['failed', 'cancelled', 'needs-attention'].includes(String(row.status)) &&
    (row.attempts === 0 || row.mappingFailed === true) && !row.invoiceInput && safeToResume(row)
}

// Hook and worker may use separately resolved configs on the same Payload instance.
type SkipStats = { count: number; warned: Set<string> }
const skips = new WeakMap<Payload, Map<string, SkipStats>>()

function skipStats(payload: Payload, slug: string) {
  let collections = skips.get(payload)
  if (!collections) skips.set(payload, collections = new Map())
  let stats = collections.get(slug)
  if (!stats) collections.set(slug, stats = { count: 0, warned: new Set<string>() })
  return stats
}

export function reportSkipped({ config, payload, orderId }: IssueInvoiceArgs, reason: string, once = false) {
  const stats = skipStats(payload, config.invoicesSlug)
  stats.count++
  if (once) {
    if (stats.warned.has(String(orderId))) return
    // Bound the memory of a long-lived process. A repeated warning is harmless.
    if (stats.warned.size >= 10_000) stats.warned.clear()
    stats.warned.add(String(orderId))
  }
  config.logger.warn('invoicing: skipped eligible order — ' + reason, { orderId })
}

function toTime(date: unknown) {
  if (date == null) return null
  return date instanceof Date ? date.getTime() : typeof date === 'number' ? date : Date.parse(String(date))
}

function paidDate(order: OrderDoc, config: ResolvedInvoicingConfig) {
  return toTime(config.getOrderPaidAt ? config.getOrderPaidAt(order) : order.paidAt)
}

function orderDate(order: OrderDoc, config: ResolvedInvoicingConfig) {
  return paidDate(order, config) ?? toTime(order.createdAt)
}

export async function enqueueInvoice(args: IssueInvoiceArgs, transition = true, created?: OrderDoc) {
  const { config, payload, orderId } = args
  if ((await args.req.transactionID) == null) {
    config.logger.warn('Order already committed. Enqueuing in a separate transaction.', { orderId })
  }
  await withInvoiceRow(args, async (row, req) => {
    const revive = row?.status === 'cancelled' && safeToResume(row)
    if (row && (row.status === 'needs-attention' || (!revive && !needsSnapshot(row)))) return
    if (!row && !transition && !config.issueFrom) {
      return reportSkipped(args, 'no transition and issueFrom is unset', true)
    }
    const order = await readOrder(args, req)
    if (!row && config.issueFrom && (created || !transition)) {
      const date = orderDate(created ?? order, config)
      if (date !== null && date < config.issueFrom.getTime()) {
        return reportSkipped(args, 'order date precedes issueFrom', true)
      }
      if (date === null ? !created : !Number.isFinite(date)) {
        return reportSkipped(args, 'missing or invalid date for issueFrom')
      }
    }
    // An order paid under the previous system can still move between statuses.
    // A recorded payment date before the cut-off marks it as history.
    if (!row && config.issueFrom && transition && !created) {
      const paid = paidDate(order, config)
      if (paid !== null && Number.isFinite(paid) && paid < config.issueFrom.getTime()) {
        return reportSkipped(args, 'payment date precedes issueFrom', true)
      }
    }
    const data: Record<string, unknown> = {
      status: 'pending', nextAttemptAt: null, lastError: null,
    }
    const options = { collection: config.invoicesSlug, overrideAccess: true, req, depth: 0 }
    if (row && !needsSnapshot(row)) {
      await payload.update({ ...options, id: row.id, data })
      return
    }
    const transaction = await req.transactionID
    try {
      Object.assign(data, newSnapshot(await mapOrder(order, req, config)))
    } catch (error) {
      if ((await req.transactionID) !== transaction || config.onEnqueueError === 'throw') throw error
      data.status = 'failed'
      data.mappingFailed = true
      data.nextAttemptAt = row?.nextAttemptAt ?? (row?.attempts ? nextAttempt(row) : null)
      data.lastError = describeError(error)
      config.logger.error('invoicing: snapshot failed', { orderId, error: data.lastError })
    }
    try {
      data.provider = row?.provider ?? config.provider.name
    } catch (error) {
      if (data.invoiceInput) {
        data.status = 'failed'
        data.lastError = describeError(error)
        data.nextAttemptAt = new Date(Date.now() + 60_000).toISOString()
      }
      config.logger.error('invoicing: provider unavailable', { orderId, error: describeError(error) })
    }
    if (row) await payload.update({ ...options, id: row.id, data })
    else await payload.create({ ...options, data: { ...data, order: orderId, attempts: 0, requiresReconciliation: false } })
  })
}

type Claim =
  | { kind: 'mapping-error'; error: unknown; row: InvoiceDoc }
  | { kind: 'skip'; row: InvoiceDoc }
  | { kind: 'archive'; row: InvoiceDoc }
  | { kind: 'issue'; row: InvoiceDoc; beforeAttach?: InvoiceDoc }

/** Providers return ids as strings or numbers. Blank means no reference. */
function refId(value: unknown): string | null {
  return value == null ? null : String(value).trim() || null
}

function hasReference(row: InvoiceDoc) {
  return Boolean(row.externalId || row.invoiceNumber || row.externalToken || row.issuedAt ||
    (Array.isArray(row.reconciliationLog) && row.reconciliationLog.some(entry => entry?.action === 'unassigned-reference')))
}

function stale(): never {
  throw new InvoiceError('Refresh the invoice and review its current state.', { code: 'STALE_CONFIRMATION' })
}

function auditEntry(args: IssueInvoiceArgs, row: InvoiceDoc, action: string, externalId?: string) {
  const { user, payload } = args.req
  if (!user || !args.config.isAdmin(user, payload.config.admin.user)) stale()
  return [
    ...(Array.isArray(row.reconciliationLog) ? row.reconciliationLog : []),
    { userId: user.id, collection: user.collection, at: new Date().toISOString(), action, externalId,
      attempt: row.attempts, previousError: row.lastError, previousProvider: row.provider, previousHash: row.inputHash },
  ]
}

export function acceptReference(args: IssueInvoiceArgs, invoiceId: string | number, attempt: number) {
  return issue(args, { invoiceId, attempt, kind: 'accept-reference' })
}

export function attachInvoice(args: IssueInvoiceArgs, invoiceId: string | number, externalId: string) {
  return issue(args, { invoiceId, externalId, kind: 'attach' })
}

export function repairInvoice(
  args: IssueInvoiceArgs, invoiceId: string | number, attempt: number,
  action: 'resnapshot' | 'requeue' | 'rearm' | 'hold' | 'release',
) {
  const { payload, config } = args
  return withInvoiceRow(args, async (row, req) => {
    if (!row || row.id !== invoiceId || row.attempts !== attempt || row.claimedAt) stale()
    if (action === 'hold' || action === 'release') {
      const onHold = action === 'hold'
      if (Boolean(row.onHold) === onHold || !['pending', 'failed', 'needs-attention'].includes(String(row.status))) stale()
      return payload.update({
        collection: config.invoicesSlug, id: row.id, req, depth: 0, overrideAccess: true,
        data: { onHold, reconciliationLog: auditEntry(args, row, action) },
      })
    }
    if (row.onHold || row.requiresReconciliation || row.createStartedAt) stale()
    const mock = row.status === 'mock'
    if ((!mock && (!['failed', 'needs-attention'].includes(String(row.status)) || hasReference(row))) || (mock && action !== 'requeue')) stale()
    const reconciliationLog = auditEntry(args, row, action)
    const data: Record<string, unknown> = {
      reconciliationLog, status: 'pending', nextAttemptAt: null, lastError: null,
    }
    if (action === 'resnapshot') {
      const order = await readOrder(args, req)
      Object.assign(data, newSnapshot(await mapOrder(order, req, config)))
    } else if (action === 'requeue') {
      const provider = config.provider
      if (provider.mock || (!mock && row.provider === provider.name)) stale()
      data.provider = provider.name
      if (mock) {
        Object.assign(data, {
          externalId: null, invoiceNumber: null, issuedAt: null, externalToken: null,
          raw: null, totalBase: null, totalGross: null, totalVat: null,
        })
      }
    } else if (!row.invoiceInput) stale()
    return payload.update({ collection: config.invoicesSlug, id: row.id, req, depth: 0, overrideAccess: true, data })
  })
}

export async function rearmFailed(args: Omit<IssueInvoiceArgs, 'orderId'> & { includeNeedsAttention?: boolean }) {
  const { payload, req, config } = args
  const { docs } = await payload.find({
    collection: config.invoicesSlug, req, limit: 100, sort: 'updatedAt', depth: 0, overrideAccess: true,
    where: {
      status: { in: args.includeNeedsAttention ? ['failed', 'needs-attention'] : ['failed'] },
      requiresReconciliation: { equals: false },
      onHold: { not_equals: true }, invoiceInput: { exists: true }, claimedAt: { exists: false }, createStartedAt: { exists: false },
      externalId: { exists: false }, invoiceNumber: { exists: false },
    },
  })
  let rearmed = 0
  for (const row of docs) {
    try {
      await repairInvoice({ ...args, orderId: row.order }, row.id, row.attempts, 'rearm')
      rearmed++
    } catch (error) {
      // A worker or another operator may have won the race since the scan.
      if ((error as InvoiceError)?.code !== 'STALE_CONFIRMATION') throw error
    }
  }
  return { rearmed }
}

class MappingFailure extends Error {
  constructor(readonly row: InvoiceDoc, cause: unknown) {
    super('Invoice mapping failed', { cause })
  }
}

// A nested Payload operation can abort the claim transaction. Only record
// a retry against the unchanged, already committed queue row under a new lock.
function recordMappingFailure(args: IssueInvoiceArgs, action: Action, failure: MappingFailure) {
  const { config, orderId, payload } = args
  const { row: previous, cause: error } = failure
  return withInvoiceRow<Claim>(args, async (row, req) => {
    if (!row || !ownsClaim(row, previous) || row.updatedAt !== previous.updatedAt || !needsSnapshot(row)) {
      return { kind: 'mapping-error', error, row: previous }
    }
    const attempts = Number(row.attempts) + 1
    const exhausted = attempts >= maxDefiniteFailures
    const updated = await payload.update({
      collection: config.invoicesSlug, id: row.id, req, depth: 0, overrideAccess: true,
      data: {
        status: exhausted ? 'needs-attention' : 'failed', attempts,
        mappingFailed: true, lastError: describeError(error),
        nextAttemptAt: exhausted ? null : nextAttempt({ attempts }),
      },
    })
    if (exhausted && action === 'worker') {
      config.logger.error('invoicing: repeated mapping failure needs staff attention', { orderId, error: describeError(error) })
      return { kind: 'skip', row: updated }
    }
    return { kind: 'mapping-error', error, row: updated }
  })
}

// Recheck the scan result under the same advisory lock used by staff actions.
function claim(args: IssueInvoiceArgs, action: Action) {
  const { config, payload, orderId } = args
  return withInvoiceRow<Claim>(args, async (row, req) => {
    const now = new Date()
    const archive = row?.status === 'issued' && !row.pdf && !config.skipPdfArchive
    let reconciliationLog
    const confirm = typeof action === 'object' && action.kind === 'confirmed-absent'
    if (row?.onHold && !(typeof action === 'object' && action.kind === 'attach')) {
      if (action === 'worker') return { kind: 'skip', row }
      stale()
    }
    if (action === 'issue-order') {
      if (row) stale()
      reconciliationLog = auditEntry(args, { id: orderId, attempts: 0 }, action)
    }
    if (typeof action === 'object') {
      if (!row || row.id !== action.invoiceId || row.claimedAt) stale()
      if (action.kind === 'accept-reference') {
        if (row.attempts !== action.attempt || row.status !== 'failed' || !row.requiresReconciliation ||
            !row.referenceMatches || !row.invoiceNumber || !row.issuedAt || !row.invoiceInput ||
            ![row.totalBase, row.totalVat, row.totalGross].every(Number.isSafeInteger) ||
            config.provider.mock || config.provider.name !== row.provider ||
            config.provider.findByOrderNumber || (row.externalId && config.provider.findById)) stale()
        reconciliationLog = auditEntry(args, row, action.kind, row.externalId as string | undefined)
      } else if (action.kind === 'confirmed-absent') {
        if (row.status !== 'failed' || !row.requiresReconciliation ||
            hasReference(row) || activeCreates.has(String(row.reconciliationId)) || row.attempts !== action.attempt) stale()
        reconciliationLog = auditEntry(args, row, action.kind)
      } else {
        if (!row.invoiceInput || !row.provider || !['pending', 'failed', 'needs-attention'].includes(String(row.status)) || !action.externalId ||
            (row.externalId && row.externalId !== action.externalId)) stale()
        reconciliationLog = auditEntry(args, row, action.kind, action.externalId)
      }
    }
    if (row) {
      const active = row.claimedAt && now.getTime() - Date.parse(String(row.claimedAt)) <= config.pendingTimeoutMs
      const due = row.requiresReconciliation === false &&
        ((row.status === 'failed' && needsSnapshot(row) && !row.nextAttemptAt) || (archive && !row.nextAttemptAt) || ((archive || row.status === 'failed') &&
          Date.parse(String(row.nextAttemptAt)) <= now.getTime()))
      if ((action === 'worker' && row.status !== 'pending' && !due) ||
          ((archive || row.status === 'pending') && active) ||
          (!archive && row.status !== 'pending' && row.status !== 'failed' && row.status !== 'cancelled' && row.status !== 'needs-attention')) {
        return { kind: 'skip', row }
      }
    }

    const order = archive ? undefined : await readOrder(args, req)
    const data = {
      attempts: Number(row?.attempts ?? 0) + 1,
      claimedAt: now.toISOString(), nextAttemptAt: null,
      status: archive ? 'issued' : 'pending',
      requiresReconciliation: !archive && !confirm && Boolean(row &&
        (reconciliationLog || row.requiresReconciliation || row.createStartedAt || hasReference(row))),
      ...(confirm ? { createStartedAt: null } : {}),
      ...(reconciliationLog ? { reconciliationLog } : {}),
    }
    const options = { collection: config.invoicesSlug, req, depth: 0, overrideAccess: true }
    if (order) {
      const cancelled = ['cancelled', 'canceled', 'refunded'].includes(String(order.status))
      const eligible = config.isOrderEligible?.(order) ??
        (config.mode === 'manual' || Boolean(row && row.status !== 'cancelled' && !needsSnapshot(row)) ||
          (config.shouldIssue?.({ doc: order, operation: 'update' }) ?? isPaid(order)))
      if (cancelled || !eligible) {
        if (!row) throw new InvoiceError('Order is not eligible for invoicing')
        if (typeof action === 'object') stale()
        if (row.status === 'cancelled') return { kind: 'skip', row }
        const stopMapping = needsSnapshot(row)
        const updated = await payload.update({ ...options, id: row.id, data: {
          status: cancelled && !data.requiresReconciliation ? 'cancelled' : stopMapping ? 'needs-attention' : 'failed',
          claimedAt: null, lastError: 'Order no longer eligible',
          nextAttemptAt: cancelled || stopMapping || data.requiresReconciliation ? null : nextAttempt(row),
          requiresReconciliation: Boolean(row.requiresReconciliation || row.createStartedAt || hasReference(row)),
        } })
        return { kind: 'skip', row: updated }
      }
    }
    if (row) {
      // Staff may acknowledge a gross discrepancy, never an identity mismatch.
      // Commit directly as issued. Only PDF retrieval may follow this claim.
      if (typeof action === 'object' && action.kind === 'accept-reference') {
        const input = row.invoiceInput as InvoiceInput
        const current = snapshot(input)
        if (!row.reconciliationId || current.inputHash !== row.inputHash || current.currency !== row.currency ||
            current.paidGross !== row.paidGross || input.orderNumber !== row.orderNumber) stale()
        const fetchPdf = !config.skipPdfArchive && row.externalId && config.provider.fetchPdf
        const accepted = await payload.update({ ...options, id: row.id, data: {
          ...data, status: 'issued', lastError: null, createStartedAt: null, requiresReconciliation: false,
          invoiceInput: null, claimedAt: fetchPdf ? data.claimedAt : null,
        } })
        return { kind: fetchPdf ? 'archive' : 'skip', row: accepted }
      }
      if (order && needsSnapshot(row)) {
        try {
          Object.assign(data, newSnapshot(await mapOrder(order, req, config)))
        } catch (error) {
          throw new MappingFailure(row, error)
        }
      }
      const updated = await payload.update({ ...options, id: row.id, data })
      if (!order) return { kind: 'archive', row: updated }
      return { kind: 'issue', row: updated,
        beforeAttach: typeof action === 'object' && action.kind === 'attach' ? row : undefined }
    }
    if (!order || action === 'worker') throw new InvoiceError('Missing queued invoice')
    const input = await mapOrder(order, req, config)
    const created = await payload.create({ ...options, data: {
      ...data, order: order.id, provider: config.provider.name,
      ...newSnapshot(input),
    } })
    return { kind: 'issue', row: created }
  })
}

function ownsClaim(row: InvoiceDoc | undefined, claimed: InvoiceDoc) {
  return row?.id === claimed.id && row.attempts === claimed.attempts &&
    row.claimedAt === claimed.claimedAt && row.status === claimed.status
}

// Keep evidence even if the unique index rejects the provider ID or a
// superseded claim cannot safely assign its document to the current row.
async function recordUnassigned(
  args: IssueInvoiceArgs, claimed: InvoiceDoc, reference: Record<string, unknown>, error: string,
  row: InvoiceDoc | undefined, req: PayloadRequest,
) {
  const { config, payload, orderId } = args
  const details = { orderId, provider: claimed.provider ?? config.provider.name,
    externalId: reference.externalId, invoiceNumber: reference.invoiceNumber }
  config.logger.error(error, details)
  if (!row || row.id !== claimed.id) return
  const current = ownsClaim(row, claimed)
  const unresolved = ['pending', 'failed', 'needs-attention'].includes(String(row.status))
  const entry = { ...details, action: 'unassigned-reference', attempt: claimed.attempts, at: new Date().toISOString() }
  await payload.update({
    collection: config.invoicesSlug, id: row.id, req, overrideAccess: true, depth: 0,
    data: {
      ...(current ? { ...reference, externalId: row.externalId ?? null, referenceMatches: false } : {}),
      ...(unresolved ? { status: 'failed', claimedAt: null, nextAttemptAt: null, requiresReconciliation: true } : {}),
      lastError: [row.lastError, error].filter(Boolean).join('\n'),
      reconciliationLog: [...(Array.isArray(row.reconciliationLog) ? row.reconciliationLog : []), entry],
    },
  })
}

async function saveReference(
  args: IssueInvoiceArgs, claimed: InvoiceDoc, reference: Record<string, unknown>, created: boolean,
) {
  try {
    return await saveClaim(args, claimed, reference, created)
  } catch (cause) {
    // Payload rolls back the failed write. Reacquire the lock in a fresh transaction.
    const error = new InvoiceError(
      `Provider document exists. Could not assign externalId ${reference.externalId ?? '(missing)'} to this invoice. Check for duplicate IDs.`,
      { code: 'REFERENCE_WRITE_FAILED', requiresReconciliation: true, cause },
    )
    await withInvoiceRow(args, (row, req) =>
      recordUnassigned(args, claimed, reference, describeError(error), row, req))
    throw error
  }
}

// A stale create can supply evidence, but can never publish its result.
function saveClaim(
  args: IssueInvoiceArgs, claimed: InvoiceDoc, data: Record<string, unknown>, created = false,
) {
  return withInvoiceRow(args, async (row, req) => {
    if (!row || !ownsClaim(row, claimed)) {
      if (!created) return null
      if (row && row.id === claimed.id && row.reconciliationId === claimed.reconciliationId &&
          ['pending', 'failed'].includes(String(row.status)) &&
          (!row.externalId || row.externalId === data.externalId) &&
          (!row.invoiceNumber || row.invoiceNumber === data.invoiceNumber)) {
        args.config.logger.error('invoicing: provider returned a reference after claim expiry', {
          orderId: args.orderId, provider: row.provider, externalId: data.externalId, invoiceNumber: data.invoiceNumber,
        })
        await args.payload.update({
          collection: args.config.invoicesSlug, id: row.id, req, overrideAccess: true, depth: 0,
          data: { ...data, status: 'failed', claimedAt: null, nextAttemptAt: null, requiresReconciliation: true,
            lastError: 'Provider returned a reference after claim expiry. Verify the document.' },
        })
      } else {
        await recordUnassigned(args, claimed, data,
          `Late provider reference after claim expiry. Verify externalId ${data.externalId ?? '(missing)'}, invoice ${data.invoiceNumber ?? '(unknown)'}.`,
          row, req)
      }
      return null
    }
    return args.payload.update({
      collection: args.config.invoicesSlug, id: row.id, req, overrideAccess: true, depth: 0,
      data,
    }) as Promise<InvoiceDoc>
  })
}

function finish(args: IssueInvoiceArgs, claimed: InvoiceDoc, data: Record<string, unknown>) {
  return saveClaim(args, claimed, { ...data, claimedAt: null })
}

function nextAttempt(row: Record<string, unknown>, retryAfterMs = 0) {
  const attempts = Number(row.attempts)
  const backoff = attempts < 5 ? 60_000 * 2 ** (attempts - 1) : attempts < 29 ? 3_600_000 : 86_400_000
  const delay = Math.max(backoff, retryAfterMs)
  const time = new Date(Date.now() + delay)
  return Number.isFinite(time.getTime()) ? time.toISOString() : null
}

async function issue(args: IssueInvoiceArgs, action: Action): Promise<InvoiceDoc | null> {
  const { payload, req, orderId, config } = args
  const { logger } = config
  if ((await req.transactionID) != null) {
    throw new InvoiceError('Issue after the order transaction commits, using a fresh request.')
  }
  const claimed = await claim(args, action).catch(error => {
    if (error instanceof MappingFailure) return recordMappingFailure(args, action, error)
    throw error
  })
  const { row } = claimed
  if (claimed.kind === 'mapping-error') throw claimed.error
  if (claimed.kind === 'skip') return row

  let reconcile = row.requiresReconciliation === true
  let retryable = true
  let activeCreate: string | undefined
  try {
    const { provider } = config
    if (!row.provider && !reconcile && claimed.kind === 'issue') {
      if (!await saveClaim(args, row, { provider: provider.name })) return null
    } else if (row.provider !== provider.name) {
      if (claimed.kind === 'archive') reconcile = true
      retryable = false
      throw new InvoiceError('Invoice provider changed', { code: 'PROVIDER_CHANGED' })
    }
    if (claimed.kind === 'archive') {
      const document = await recoverPdf(row, config)
      const pdf = await archivePdf({ payload, req, config, issued: document })
      if (!pdf) throw new InvoiceError('Could not archive the issued invoice')
      return await finish(args, row, { status: 'archived', invoiceInput: null, pdf, lastError: null })
    }
    const input = row.invoiceInput as InvoiceInput | undefined
    const current = input && snapshot(input)
    if (!input || !current || !row.reconciliationId || current.inputHash !== row.inputHash ||
        current.currency !== row.currency || current.paidGross !== row.paidGross) {
      retryable = false
      throw new InvoiceError('Missing or corrupted invoice snapshot. Staff must review the order.', { code: 'ORDER_CHANGED' })
    }
    const reconciliationId = String(row.reconciliationId)
    const attaching = typeof action === 'object' && action.kind === 'attach'
    const lookup = attaching
      ? await provider.findById?.(action.externalId, input.orderNumber)
      : provider.findByOrderNumber ? await provider.findByOrderNumber(input.orderNumber, reconciliationId) : null
    if (lookup && 'kind' in lookup && (lookup.kind !== 'other-document' ||
        typeof action !== 'object' || action.kind !== 'confirmed-absent')) {
      throw new InvoiceError('Another invoice has this order number. Review before issuing.', {
        code: 'OTHER_DOCUMENT', requiresReconciliation: true,
      })
    }
    const found = lookup && 'kind' in lookup ? null : lookup
    if (attaching && (!found || refId(found.externalId) !== action.externalId || provider.mock)) {
      throw new InvoiceError('Cannot verify the selected provider invoice', { code: 'DOCUMENT_MISMATCH' })
    }
    if (found === undefined) throw new InvoiceError('Inconclusive provider lookup')
    if (found === null && reconcile) {
      throw new InvoiceError('Confirm the previous outcome with the provider before creating another document.', {
        code: 'RECONCILIATION_REQUIRED', requiresReconciliation: true,
      })
    }
    // From here on even a plain exception can mean the POST succeeded.
    reconcile = true
    let document = found
    if (document === null) {
      // A slow lookup may have outlived its claim. Recheck before any irreversible call.
      if (!await saveClaim(args, row, { createStartedAt: new Date().toISOString() })) return null
      activeCreate = reconciliationId
      activeCreates.add(reconciliationId)
      try {
        document = await provider.issue({ ...input, reconciliationId }, { deferPdf: true })
      } catch (error) {
        const failure = error as InvoiceError | null
        const failedId = refId(failure?.externalId)
        if (failedId) await saveReference(args, row, { externalId: failedId }, true)
        else if (failure?.notCreated === true) reconcile = false
        throw error
      }
    }
    if ((row.externalId && String(row.externalId) !== refId(document.externalId)) ||
        (row.invoiceNumber && row.invoiceNumber !== document.invoiceNumber)) {
      throw new InvoiceError('Provider returned a different invoice', { code: 'DOCUMENT_MISMATCH' })
    }
    const totals = document.totals
    const reference = {
      referenceMatches: !provider.mock && document.currency === row.currency &&
        (document.reconciliationId == null || document.reconciliationId === reconciliationId),
      invoiceNumber: document.invoiceNumber, orderNumber: input.orderNumber,
      documentLanguage: input.language ?? null, externalId: refId(document.externalId),
      externalToken: document.externalToken ?? null, issuedAt: row.issuedAt ?? new Date().toISOString(),
      totalBase: Number.isSafeInteger(totals?.baseMinor) ? totals.baseMinor : null,
      totalVat: Number.isSafeInteger(totals?.vatMinor) ? totals.vatMinor : null,
      totalGross: Number.isSafeInteger(totals?.grossMinor) ? totals.grossMinor : null,
    }
    // Store safe evidence before validation and before serialising untrusted raw data.
    const identified = !found || (!attaching && document.reconciliationId === reconciliationId)
    if (identified && !await saveReference(args, row, reference, !found)) return null
    const evidence = { raw: document.raw ?? null }
    try {
      checkDocument(document, row, config.totalMismatchToleranceMinor, Boolean(found) && !attaching)
    } catch (error) {
      if (identified) await saveClaim(args, row, evidence)
      throw error
    }
    if (provider.mock) {
      return await finish(args, row, {
        status: 'mock', requiresReconciliation: false, createStartedAt: null, lastError: 'Mock invoice only',
      })
    }
    const issued = await saveClaim(args, row, {
      ...reference, ...evidence, status: 'issued', onHold: false, invoiceInput: null, lastError: null, requiresReconciliation: false,
      createStartedAt: null, claimedAt: config.skipPdfArchive ? null : row.claimedAt,
    })
    if (!issued || config.skipPdfArchive) return issued
    try {
      const file = await ensurePdf(document, provider, input.language)
      const pdf = await archivePdf({ payload, req, config, issued: file })
      if (pdf) return await finish(args, issued, { status: 'archived', pdf })
      throw new InvoiceError('PDF archive unavailable')
    } catch (error) {
      logger.error('invoicing: PDF unavailable', { orderId, error: describeError(error) })
      return await finish(args, issued, { lastError: describeError(error), nextAttemptAt: nextAttempt(issued) })
    }
  } catch (err) {
    const failure = err as InvoiceError | null
    if (claimed.kind === 'issue' && claimed.beforeAttach) {
      // A staff lookup never sends a create. Keep the original schedule
      // and attempt count if verification or the unique assignment fails.
      const previous = claimed.beforeAttach
      await finish(args, row, {
        status: previous.status, attempts: previous.attempts, requiresReconciliation: previous.requiresReconciliation,
        nextAttemptAt: previous.nextAttemptAt ?? null, lastError: previous.lastError ?? null,
      })
      logger.error('invoicing: attachment failed', { orderId, error: describeError(err) })
      throw err
    }
    reconcile ||= failure?.requiresReconciliation === true
    const exhausted = claimed.kind === 'issue' && failure?.notCreated === true && !reconcile &&
      Number(row.attempts) >= maxDefiniteFailures
    logger.error(exhausted ? 'invoicing: repeated rejection needs staff attention' : 'invoicing: issue failed', { orderId, error: describeError(err) })
    try {
      const result = await finish(args, row, {
        status: exhausted ? 'needs-attention' : claimed.kind === 'archive' ? 'issued' : 'failed',
        lastError: failure?.code === 'RECONCILIATION_REQUIRED' && hasReference(row) && row.lastError
          ? row.lastError : describeError(err), requiresReconciliation: reconcile,
        ...(!reconcile ? { createStartedAt: null } : {}),
        nextAttemptAt: !exhausted && retryable && !reconcile
          ? nextAttempt(row, failure?.retryAfterMs) : null,
      })
      if (exhausted && action === 'worker') return result
    } catch (bookkeepingErr) {
      logger.error('invoicing: could not record the failure', { orderId, error: describeError(bookkeepingErr) })
    }
    throw err
  } finally {
    if (activeCreate) activeCreates.delete(activeCreate)
  }
}

type ArchivedDocument = Pick<IssuedInvoice, 'invoiceNumber' | 'pdf'>

async function recoverPdf(row: InvoiceDoc, config: ResolvedInvoicingConfig): Promise<ArchivedDocument> {
  const { provider } = config
  const language = row.documentLanguage as string | null
  if (row.externalId && provider.fetchPdf) {
    const pdf = await provider.fetchPdf({
      externalId: String(row.externalId), token: row.externalToken as string | null, language,
    })
    return { invoiceNumber: String(row.invoiceNumber), pdf }
  }
  const found = row.orderNumber && row.reconciliationId
    ? await provider.findByOrderNumber?.(String(row.orderNumber), String(row.reconciliationId)) : null
  if (!found || 'kind' in found || found.invoiceNumber !== row.invoiceNumber || (row.externalId && refId(found.externalId) !== String(row.externalId))) {
    throw new InvoiceError('Unable to recover the issued PDF')
  }
  checkDocument(found, row, config.totalMismatchToleranceMinor, true)
  return ensurePdf(found, provider, language)
}

async function withInvoiceRow<T>(
  { payload, req, orderId, config: { invoicesSlug } }: IssueInvoiceArgs,
  fn: (row: InvoiceDoc | undefined, lockedReq: PayloadRequest) => Promise<T>,
): Promise<T> {
  return withPaymentLock(payload, req, `invoice:${invoicesSlug}:${orderId}`, async (lockedReq) => {
    const existing = await payload.find({
      collection: invoicesSlug,
      where: { order: { equals: orderId } },
      limit: 1,
      depth: 0,
      overrideAccess: true,
      req: lockedReq,
    })

    return fn(existing.docs[0] as InvoiceDoc | undefined, lockedReq)
  })
}

async function ensurePdf(
  issued: IssuedInvoice,
  provider: ResolvedInvoicingConfig['provider'],
  language?: string | null,
): Promise<IssuedInvoice> {
  if (issued.pdf || !issued.externalId || !provider.fetchPdf) return issued
  const pdf = await provider.fetchPdf({
    externalId: issued.externalId,
    token: issued.externalToken,
    language,
  })
  return { ...issued, pdf }
}

/** Phase 2b. Store the PDF through Payload's upload layer, whatever adapter backs it. */
async function archivePdf(args: {
  payload: Payload
  req: PayloadRequest
  config: ResolvedInvoicingConfig
  issued: ArchivedDocument
}): Promise<string | number | null> {
  const { payload, req, config, issued } = args
  const { invoiceFilesSlug, logger } = config

  if (!issued.pdf) {
    logger.warn('invoicing: provider returned no PDF, nothing to archive', {
      invoiceNumber: issued.invoiceNumber,
    })
    return null
  }

  const safeNumber = issued.invoiceNumber.replace(/[^a-zA-Z0-9._-]/g, '-').toLowerCase()

  try {
    const file = await payload.create({
      collection: invoiceFilesSlug,
      overrideAccess: true,
      req,
      data: { invoiceNumber: issued.invoiceNumber } as never,
      file: {
        data: issued.pdf,
        mimetype: 'application/pdf',
        name: `faktura-${safeNumber}-${randomSuffix()}.pdf`,
        size: issued.pdf.byteLength,
      },
    })
    return file.id
  } catch (err) {
    // The invoice exists at the provider and is legally issued; failing to
    // archive it is a degraded state, not a reason to unwind that.
    logger.error('invoicing: PDF archive failed, invoice stays issued without a local copy', {
      invoiceNumber: issued.invoiceNumber,
      error: describeError(err),
    })
    return null
  }
}

/**
 * Unguessable filename component. Most blob stores serve objects directly by
 * URL, so a predictable key would let anyone walk the archive regardless of
 * Payload access control — and the rest of the key is the invoice number, which
 * is sequential and therefore enumerable.
 *
 * The full UUID is used deliberately: truncating it to a short prefix would
 * leave ~32 bits, which is brute-forceable against a public object store even
 * though the generator itself is a CSPRNG.
 */
function randomSuffix(): string {
  return globalThis.crypto.randomUUID()
}
