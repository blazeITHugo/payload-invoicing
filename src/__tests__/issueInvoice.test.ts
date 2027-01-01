import { InvoiceError } from '../utils/errors'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * `withPaymentLock` is replaced with a real in-process mutex keyed the same way
 * the Postgres advisory lock would be. Without genuine serialisation here the
 * concurrency tests below would pass vacuously.
 */
const locks = new Map<string, Promise<unknown>>()

vi.mock('payload-payment-shared', () => ({
  withPaymentLock: async <T>(
    _payload: unknown,
    req: unknown,
    lockKey: string,
    fn: (req: unknown) => Promise<T>,
  ): Promise<T> => {
    const previous = locks.get(lockKey) ?? Promise.resolve()
    let release!: () => void
    locks.set(
      lockKey,
      new Promise<void>((resolve) => {
        release = resolve
      }),
    )
    await previous
    try {
      return await fn(req)
    } finally {
      release()
    }
  },
}))

const { issueInvoiceForOrder, enqueueInvoice, confirmAbsent } = await import('../issueInvoice')
const { resolveConfig, invoicingPlugin } = await import('../plugin')
import type { InvoiceInput, InvoiceProvider, IssuedInvoice } from '../types/provider'

interface Row {
  id: number
  [key: string]: unknown
}

function makeFakePayload(order: Record<string, unknown>) {
  const store = new Map<string, Map<number, Row>>()
  store.set('orders', new Map([[1, { id: 1, ...order } as Row]]))
  store.set('invoices', new Map())
  store.set('invoice-files', new Map())
  let nextId = 1

  const coll = (slug: string): Map<number, Row> => {
    const c = store.get(slug)
    if (!c) throw new Error(`unknown collection ${slug}`)
    return c
  }

  return {
    store,
    config: { serverURL: 'http://localhost:3000' },
    async find({ collection, where }: { collection: string; where?: Record<string, unknown> }) {
      const orderEq = (where?.order as { equals?: unknown } | undefined)?.equals
      const docs = [...coll(collection).values()].filter((d) =>
        orderEq === undefined ? true : String(d.order) === String(orderEq),
      )
      return { docs, totalDocs: docs.length }
    },
    async findByID({ collection, id }: { collection: string; id: number | string }) {
      return coll(collection).get(Number(id)) ?? null
    },
    async create({
      collection,
      data,
      file,
    }: {
      collection: string
      data: Record<string, unknown>
      file?: { name: string }
    }) {
      const id = ++nextId
      const doc: Row = { id, ...data, ...(file ? { filename: file.name, url: `/f/${id}` } : {}) }
      coll(collection).set(id, doc)
      return doc
    },
    async update({
      collection,
      id,
      data,
    }: {
      collection: string
      id: number | string
      data: Record<string, unknown>
    }) {
      const existing = coll(collection).get(Number(id))
      if (!existing) throw new Error('not found')
      const doc = { ...existing, ...data }
      coll(collection).set(Number(id), doc)
      return doc
    },
  }
}

const SAMPLE_INPUT: InvoiceInput = {
  orderId: 1,
  orderNumber: 'ORD-000001',
  currency: 'EUR',
  issueDate: '2026-07-25',
  paid: true,
  paymentMethod: 'card',
  customer: { name: 'Jana Nováková' },
  lines: [],
  vatSummary: [],
  totalBaseMinor: 1000,
  totalVatMinor: 190,
  totalGrossMinor: 1190,
}

function makeProvider(overrides: Partial<InvoiceProvider> = {}) {
  const issue = vi.fn(
    async (): Promise<IssuedInvoice> => ({
      externalId: 'sf-1',
      externalToken: 'tok-1',
      currency: 'EUR', invoiceNumber: '2026001',
      pdf: Buffer.from('%PDF-1.4 fake'),
      totals: { baseMinor: 1000, vatMinor: 190, grossMinor: 1190 },
      raw: { ok: true },
    }),
  )
  return { provider: { name: 'test', issue, ...overrides } as InvoiceProvider, issue }
}

function makeConfig(provider: InvoiceProvider, extra: Record<string, unknown> = {}) {
  return resolveConfig({
    provider,
    buildInvoiceInput: async () => SAMPLE_INPUT,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    ...extra,
  })
}

const req = {} as never

beforeEach(() => {
  locks.clear()
})

describe('issueInvoiceForOrder', () => {
  it('issues once and archives the PDF', async () => {
    const payload = makeFakePayload({ status: 'processing' })
    const { provider, issue } = makeProvider()

    const invoice = await issueInvoiceForOrder({
      payload: payload as never,
      req,
      orderId: 1,
      config: makeConfig(provider),
    })

    expect(issue).toHaveBeenCalledTimes(1)
    expect(invoice?.status).toBe('archived')
    expect(invoice?.invoiceNumber).toBe('2026001')
    expect(invoice?.externalId).toBe('sf-1')
    expect(invoice?.invoiceInput).toBeNull()
    expect(invoice?.inputHash).toEqual(expect.any(String))
    expect(payload.store.get('invoice-files')!.size).toBe(1)
  })

  it('calls the provider exactly once under concurrent invocation', async () => {
    const payload = makeFakePayload({ status: 'processing' })
    const { provider, issue } = makeProvider()
    const config = makeConfig(provider)

    await Promise.all([
      issueInvoiceForOrder({ payload: payload as never, req, orderId: 1, config }),
      issueInvoiceForOrder({ payload: payload as never, req, orderId: 1, config }),
      issueInvoiceForOrder({ payload: payload as never, req, orderId: 1, config }),
    ])

    expect(issue).toHaveBeenCalledTimes(1)
    expect(payload.store.get('invoices')!.size).toBe(1)
  })

  it('does not re-issue for an already-issued order', async () => {
    const payload = makeFakePayload({ status: 'processing' })
    const { provider, issue } = makeProvider()
    const config = makeConfig(provider)

    await issueInvoiceForOrder({ payload: payload as never, req, orderId: 1, config })
    await issueInvoiceForOrder({ payload: payload as never, req, orderId: 1, config })

    expect(issue).toHaveBeenCalledTimes(1)
  })

  it('records the failure on the row and rethrows', async () => {
    const payload = makeFakePayload({ status: 'processing' })
    const provider: InvoiceProvider = {
      name: 'test',
      issue: async () => {
        throw new Error('provider exploded')
      },
    }

    await expect(
      issueInvoiceForOrder({
        payload: payload as never,
        req,
        orderId: 1,
        config: makeConfig(provider),
      }),
    ).rejects.toThrow('provider exploded')

    const row = [...payload.store.get('invoices')!.values()][0]
    expect(row.status).toBe('failed')
    expect(row.lastError).toContain('provider exploded')
    expect(row.attempts).toBe(1)
  })

  it('retries a failed row and increments attempts', async () => {
    const payload = makeFakePayload({ status: 'processing' })
    let calls = 0
    const provider: InvoiceProvider = {
      name: 'test',
      issue: async () => {
        calls++
        if (calls === 1) throw Object.assign(new Error('transient'), { notCreated: true })
        return {
          externalId: 'sf-2',
          currency: 'EUR', invoiceNumber: '2026002',
          pdf: Buffer.from('%PDF'),
          totals: { baseMinor: 1000, vatMinor: 190, grossMinor: 1190 },
        }
      },
    }
    const config = makeConfig(provider)

    await expect(
      issueInvoiceForOrder({ payload: payload as never, req, orderId: 1, config }),
    ).rejects.toThrow('transient')

    const ok = await issueInvoiceForOrder({ payload: payload as never, req, orderId: 1, config })

    expect(ok?.status).toBe('archived')
    expect(ok?.attempts).toBe(2)
    expect(payload.store.get('invoices')!.size).toBe(1)
  })

  it('rejects a provider total that disagrees with the order', async () => {
    const payload = makeFakePayload({ status: 'processing' })
    const provider: InvoiceProvider = {
      name: 'test',
      issue: async () => ({
        externalId: 'sf-3',
        currency: 'EUR', invoiceNumber: '2026003',
        pdf: Buffer.from('%PDF'),
        // One cent adrift from the order's 1190 — silently accepting this would
        // put a figure on a tax document that the customer was never charged.
        totals: { baseMinor: 1000, vatMinor: 191, grossMinor: 1191 },
      }),
    }

    await expect(
      issueInvoiceForOrder({
        payload: payload as never,
        req,
        orderId: 1,
        config: makeConfig(provider),
      }),
    ).rejects.toThrow(/TOTAL_MISMATCH|disagrees/)

    const row = [...payload.store.get('invoices')!.values()][0]
    expect(row.status).toBe('failed')
  })

  it('keeps a 1191 vs 1190 mismatch failed when retry finds the same document', async () => {
    const payload = makeFakePayload({ status: 'paid' })
    const document = {
      currency: 'EUR', invoiceNumber: '2026003',
      externalId: 'sf-3',
      totals: { baseMinor: 1000, vatMinor: 191, grossMinor: 1191 },
    }
    const issue = vi.fn(async () => document)
    const fetchPdf = vi.fn()
    const findByOrderNumber = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(document)
    const config = makeConfig({ name: 'test', issue, findByOrderNumber, fetchPdf })
    const attempt = () => issueInvoiceForOrder({ payload: payload as never, req, orderId: 1, config })

    await expect(attempt()).rejects.toMatchObject({ code: 'TOTAL_MISMATCH' })
    await expect(attempt()).rejects.toMatchObject({ code: 'TOTAL_MISMATCH' })
    expect(issue).toHaveBeenCalledTimes(1)
    expect(fetchPdf).not.toHaveBeenCalled()
    expect([...payload.store.get('invoices')!.values()]).toMatchObject([{
      status: 'failed', attempts: 2, lastError: expect.stringContaining('TOTAL_MISMATCH'),
    }])
    expect(payload.store.get('invoice-files')!.size).toBe(0)

    findByOrderNumber.mockResolvedValueOnce(null)
    await expect(attempt()).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' })
    expect(issue).toHaveBeenCalledTimes(1)
  })

  it('keeps an unknown outcome lookup-only until the provider confirms a matching document', async () => {
    const payload = makeFakePayload({ status: 'paid' })
    const issue = vi.fn().mockRejectedValue(new InvoiceError('Unknown outcome', {
      code: 'UNKNOWN_OUTCOME', requiresReconciliation: true,
    }))
    const findByOrderNumber = vi.fn()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('lookup unavailable'))
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(async (_, reconciliationId) => ({
        reconciliationId, currency: 'EUR', invoiceNumber: '2026001',
        totals: { baseMinor: 1000, vatMinor: 190, grossMinor: 1190 },
        pdf: Buffer.from('%PDF'),
      }))
    const config = makeConfig({ name: 'test', issue, findByOrderNumber })
    const attempt = () => issueInvoiceForOrder({ payload: payload as never, req, orderId: 1, config })
    await expect(attempt()).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME' })
    await expect(attempt()).rejects.toThrow('lookup unavailable')
    await expect(attempt()).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' })
    await expect(attempt()).resolves.toMatchObject({
      status: 'archived', requiresReconciliation: false, lastError: null,
    })
    expect(issue).toHaveBeenCalledTimes(1)
  })

  it('never sends a second create after a mismatch without a lookup method', async () => {
    const payload = makeFakePayload({ status: 'paid' })
    const issue = vi.fn().mockResolvedValue({
      currency: 'EUR', invoiceNumber: '2026003', totals: { baseMinor: 1000, vatMinor: 191, grossMinor: 1191 },
    })
    const config = makeConfig({ name: 'test', issue })
    const attempt = () => issueInvoiceForOrder({ payload: payload as never, req, orderId: 1, config })
    await expect(attempt()).rejects.toMatchObject({ code: 'TOTAL_MISMATCH' })
    await expect(attempt()).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' })
    expect(issue).toHaveBeenCalledTimes(1)
  })

  it('accepts drift within the configured tolerance', async () => {
    const payload = makeFakePayload({ status: 'processing' })
    const provider: InvoiceProvider = {
      name: 'test',
      issue: async () => ({
        externalId: 'sf-4',
        currency: 'EUR', invoiceNumber: '2026004',
        pdf: Buffer.from('%PDF'),
        totals: { baseMinor: 1000, vatMinor: 191, grossMinor: 1191 },
      }),
    }

    const invoice = await issueInvoiceForOrder({
      payload: payload as never,
      req,
      orderId: 1,
      config: makeConfig(provider, { totalMismatchToleranceMinor: 1 }),
    })

    expect(invoice?.status).toBe('archived')
  })

  it('adopts an invoice the provider already holds instead of duplicating it', async () => {
    const payload = makeFakePayload({ status: 'processing' })
    const issue = vi.fn()
    const provider: InvoiceProvider = {
      name: 'test',
      issue: issue as never,
      findByOrderNumber: async (_, reconciliationId) => ({
        reconciliationId,
        externalId: 'sf-orphan',
        externalToken: 'tok-orphan',
        currency: 'EUR', invoiceNumber: '2026099',
        totals: { baseMinor: 1000, vatMinor: 190, grossMinor: 1190 },
      }),
      fetchPdf: async () => Buffer.from('%PDF recovered'),
    }

    const invoice = await issueInvoiceForOrder({
      payload: payload as never,
      req,
      orderId: 1,
      config: makeConfig(provider),
    })

    expect(issue).not.toHaveBeenCalled()
    expect(invoice?.invoiceNumber).toBe('2026099')
    expect(invoice?.status).toBe('archived')
  })

  it('keeps the invoice issued when archiving the PDF fails', async () => {
    const payload = makeFakePayload({ status: 'processing' })
    const originalCreate = payload.create.bind(payload)
    payload.create = (async (args: { collection: string }) => {
      if (args.collection === 'invoice-files') throw new Error('blob is down')
      return originalCreate(args as never)
    }) as typeof payload.create

    const { provider } = makeProvider()

    const invoice = await issueInvoiceForOrder({
      payload: payload as never,
      req,
      orderId: 1,
      config: makeConfig(provider),
    })

    // Legally the document exists at the provider; losing our copy is a
    // degraded state, not a reason to unwind it.
    expect(invoice?.status).toBe('issued')
    expect(invoice?.externalId).toBe('sf-1')
    expect(invoice?.invoiceInput).toBeNull()
    expect(invoice?.inputHash).toEqual(expect.any(String))
  })
})

describe('queue and reconciliation safeguards', () => {
  function fixture(extra = {}) {
    const payload = makeFakePayload({ status: 'paid' })
    const { provider, issue } = makeProvider()
    const config = makeConfig(provider, extra)
    const args = { payload: payload as never, req, orderId: 1, config }
    const row = () => [...payload.store.get('invoices')!.values()][0]
    const attempt = () => issueInvoiceForOrder(args)
    const enqueue = () => enqueueInvoice({ ...args, req: { transactionID: 1 } as never })
    return { payload, provider, issue, config, args, row, attempt, enqueue }
  }

  it.each([NaN, Infinity, -1])('rejects invalid tolerance %s at init', (totalMismatchToleranceMinor) => {
    expect(() => fixture({ totalMismatchToleranceMinor })).toThrow(/tolerance/i)
  })

  async function saves(extra = {}) {
    const { issueInvoiceOnOrder } = await import('../hooks/issueInvoiceOnOrder')
    const { processPendingInvoices } = await import('../issueInvoice')
    const { config, payload, row } = fixture(extra)
    const hook = issueInvoiceOnOrder(config)
    const warn = config.logger.warn = vi.fn()
    let previousDoc: Row | undefined
    const save = async (data: Record<string, unknown>, context = {}) => {
      const doc = { id: 1, ...previousDoc, ...data }
      payload.store.get('orders')!.set(1, doc)
      await hook({ doc, previousDoc, operation: previousDoc ? 'update' : 'create', context,
        req: { transactionID: 1, payload } } as never)
      previousDoc = doc
    }
    const batch = () => processPendingInvoices({ payload: payload as never, config })
    return { save, row, warn, batch }
  }

  it('uses custom completion eligibility on both sides of new → paid → completed', async () => {
    const { save, row } = await saves({ shouldIssue: ({ doc }: { doc: Row }) => doc.status === 'completed' })
    await save({ status: 'new' })
    await save({ status: 'paid' })
    expect(row()).toBeUndefined()
    await save({ status: 'completed' })
    expect(row()?.status).toBe('pending')
  })

  it('treats a predicate that throws on the previous document as no transition', async () => {
    type Paid = { payment: { details: { status: string } } }
    const shouldIssue = ({ doc }: { doc: Row }) => (doc as unknown as Paid).payment.details.status === 'paid'
    const { issueInvoiceOnOrder } = await import('../hooks/issueInvoiceOnOrder')
    const { config, payload } = fixture({ shouldIssue })
    const warn = config.logger.warn = vi.fn()
    const doc = { id: 1, status: 'new', payment: { details: { status: 'paid' } } }
    payload.store.get('orders')!.set(1, doc)
    // Payload supplies the previous version at depth 0: the relation is an id.
    await expect(issueInvoiceOnOrder(config)({ doc, previousDoc: { ...doc, payment: 7 }, operation: 'update',
      context: {}, req: { transactionID: 1, payload } } as never)).resolves.toBe(doc)
    expect([...payload.store.get('invoices')!.values()]).toHaveLength(0)
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/previous document/), expect.anything())
  })

  it('stores a numeric provider id as a string and never creates twice', async () => {
    const { provider, issue } = makeProvider()
    issue.mockResolvedValue({
      externalId: 4711 as never, currency: 'EUR', invoiceNumber: '2026001', pdf: Buffer.from('%PDF-1.4 fake'),
      totals: { baseMinor: 1000, vatMinor: 190, grossMinor: 1190 },
    })
    const payload = makeFakePayload({ status: 'paid' })
    const args = { payload: payload as never, req, orderId: 1, config: makeConfig(provider) }
    const invoice = await issueInvoiceForOrder(args)
    expect(invoice?.externalId).toBe('4711')
    expect(invoice?.status).toBe('archived')
    await issueInvoiceForOrder(args)
    expect(issue).toHaveBeenCalledTimes(1)
  })

  it('queues a processing order when paymentStatus changes to paid', async () => {
    const { save, row } = await saves({ shouldIssue: ({ doc }: { doc: Row }) => doc.paymentStatus === 'paid' })
    await save({ status: 'processing', paymentStatus: 'unpaid' })
    expect(row()).toBeUndefined()
    await save({ paymentStatus: 'paid' })
    expect(row()?.status).toBe('pending')
  })

  const issueFrom = new Date('2027-01-01')
  const before = '2026-12-30'
  it('leaves an order paid before the cut-off alone when it moves into an eligible status', async () => {
    const { save, row, warn } = await saves({ issueFrom })
    await save({ status: 'shipped', createdAt: before, paidAt: before })
    await save({ status: 'completed' })
    await save({ status: 'shipped' })
    await save({ status: 'completed' })
    expect(row()).toBeUndefined()
    expect(warn.mock.calls.filter(([msg]) => /payment date precedes issueFrom/.test(msg))).toHaveLength(1)
  })

  it.each([undefined, '2027-01-02'])('queues payment now for a pre-cutover order (paidAt %s)', async paidAt => {
    const { save, row } = await saves({ issueFrom })
    await save({ status: 'new', createdAt: before })
    await save({ status: 'paid', paidAt })
    expect(row()?.status).toBe('pending')
  })

  it('uses the payment date before the creation date for inclusive catch-up', async () => {
    const { save, row } = await saves({ issueFrom })
    await save({ status: 'paid', createdAt: before, paidAt: issueFrom.toISOString() }, { skipInvoicing: true })
    await save({ note: 'catch up' })
    expect(row()?.status).toBe('pending')
  })

  it.each([{ paidAt: before, createdAt: '2027-01-02' }, { createdAt: before }])(
    'reports historical imports and skips subsequent support edits %#', async dates => {
      const { save, warn, row, batch } = await saves({ issueFrom })
      await save({ status: 'completed', ...dates })
      await save({ note: 'edit' })
      expect(row()).toBeUndefined()
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/issueFrom/), { orderId: 1 })
      expect(await batch()).toMatchObject({ skippedEligible: 2 })
    })

  it('exports the import flag and warns only once per missing order without issueFrom', async () => {
    const { skipInvoicing } = await import('../index')
    expect(skipInvoicing).toBe('skipInvoicing')
    const { save, warn, row, batch } = await saves()
    await save({ status: 'paid' }, { [skipInvoicing]: true })
    await save({ note: 'edit' })
    await save({ status: 'completed' })
    expect(row()).toBeUndefined()
    expect(warn.mock.calls.filter(([msg]) => msg.includes('issueFrom'))).toHaveLength(1)
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/issueFrom/), { orderId: 1 })
    expect(await batch()).toMatchObject({ skippedEligible: 3 })
  })

  it('validates timestamp-free shops and accepts a custom paid date accessor', async () => {
    const orders = { slug: 'orders', timestamps: false, fields: [] }
    const install = (extra = {}) => invoicingPlugin(fixture({ issueFrom, ...extra }).config)({ collections: [orders] } as never)
    expect(() => install()).toThrow(/getOrderPaidAt/)
    const extra = { getOrderPaidAt: (order: Row) => order.paidOn }
    expect(() => install(extra)).not.toThrow()
    const { save, row } = await saves({ issueFrom, ...extra })
    await save({ status: 'paid', paidOn: Date.parse(before) })
    expect(row()).toBeUndefined()
    await save({ paidOn: issueFrom.getTime() })
    expect(row()?.status).toBe('pending')
  })

  it('requires valid issueFrom dates and excludes orders created or paid before the cutoff', async () => {
    expect(() => fixture({ issueFrom: new Date(NaN) })).toThrow(/issueFrom/)
    const { config, payload, row } = fixture({ issueFrom: new Date('2026-01-01') })
    const { issueInvoiceOnOrder } = await import('../hooks/issueInvoiceOnOrder')
    const hook = issueInvoiceOnOrder(config)
    const doc = payload.store.get('orders')!.get(1)!
    const save = () => hook({ doc, previousDoc: { ...doc }, operation: 'update',
      req: { transactionID: 1, payload } } as never)
    doc.createdAt = '2025-12-31'
    await save()
    expect(row()).toBeUndefined()
    doc.createdAt = '2026-01-01'
    doc.paidAt = '2025-12-31'
    await save()
    expect(row()).toBeUndefined()
    doc.paidAt = '2026-01-02'
    await save()
    expect(row()?.status).toBe('pending')
  })

  it('warns on queued initialization and registers a worker endpoint', async () => {
    const { config } = fixture()
    config.logger.warn = vi.fn()
    const result = await invoicingPlugin(config)({ collections: [{ slug: 'orders', fields: [] }] } as never)
    expect(config.logger.warn).toHaveBeenCalledWith(expect.stringMatching(/issueFrom/))
    expect(config.logger.warn).toHaveBeenCalledWith(expect.stringMatching(/processPendingInvoices/))
    expect(result.collections?.find(c => c.slug === 'invoices')?.endpoints)
      .toContainEqual(expect.objectContaining({ path: '/process-pending', method: 'post' }))
  })

  it.each([new Error('socket hang up'), new InvoiceError('unknown'), { requiresReconciliation: true }])(
    'does not repeat an ambiguous issue %#', async (failure) => {
      const { attempt, issue, row } = fixture()
      issue.mockRejectedValueOnce(failure)
      await expect(attempt()).rejects.toBe(failure)
      expect(row()).toMatchObject({ requiresReconciliation: true, nextAttemptAt: null })
      await expect(attempt()).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' })
      expect(issue).toHaveBeenCalledTimes(1)
    })

  it.each([
    { totals: undefined }, { totals: { grossMinor: NaN } }, { currency: 'USD' },
    { reconciliationId: 'other-store' }, { reconciliationId: undefined },
  ])('refuses an unverifiable first lookup %#', async (override) => {
    const { attempt, issue, provider, row } = fixture()
    provider.findByOrderNumber = async (_, reconciliationId) => ({
      invoiceNumber: 'other', reconciliationId, currency: 'EUR',
      totals: { grossMinor: 1190, baseMinor: 1000, vatMinor: 190 }, ...override,
    } as IssuedInvoice)
    await expect(attempt()).rejects.toBeTruthy()
    expect(row()).toMatchObject({ status: 'failed', requiresReconciliation: true })
    expect(issue).not.toHaveBeenCalled()
  })

  it.each([{ totals: undefined }, { currency: 'USD' }])('checks new documents %#', async (override) => {
    const { attempt, issue, row } = fixture()
    issue.mockResolvedValueOnce({ invoiceNumber: 'x', currency: 'EUR',
      totals: { grossMinor: 1190, baseMinor: 1000, vatMinor: 190 }, ...override } as IssuedInvoice)
    await expect(attempt()).rejects.toBeTruthy()
    expect(row().requiresReconciliation).toBe(true)
  })

  it.each([{ totalGrossMinor: 500 }, { currency: 'USD' }, { customer: { name: 'changed' } }])(
    'rejects a changed paid snapshot %#', async (change) => {
      const { enqueue, attempt, issue, row } = fixture()
      await enqueue()
      row().invoiceInput = { ...SAMPLE_INPUT, ...change }
      await expect(attempt()).rejects.toMatchObject({ code: 'ORDER_CHANGED' })
      expect(issue).not.toHaveBeenCalled()
      expect(row()).toMatchObject({ paidGross: 1190, currency: 'EUR', nextAttemptAt: null })
    })

  it.each(['cancelled', 'refunded'])('skips %s orders', async (status) => {
    const { enqueue, attempt, issue, payload } = fixture()
    await enqueue()
    payload.store.get('orders')!.get(1)!.status = status
    await expect(attempt()).resolves.toMatchObject({ status: 'cancelled' })
    expect(issue).not.toHaveBeenCalled()
  })

  it('uses the mapped input even if the order ships, changes or the worker locale differs', async () => {
    const { enqueue, attempt, issue, payload, config } = fixture()
    config.buildInvoiceInput = () => ({ ...SAMPLE_INPUT, note: 'Original' })
    await enqueue()
    payload.store.get('orders')!.get(1)!.status = 'shipped'
    config.buildInvoiceInput = () => { throw new Error('remapped') }
    await attempt()
    expect(issue).toHaveBeenCalledWith(expect.objectContaining({ note: 'Original' }), { deferPdf: true })
  })

  it('revives a cancelled invoice only when eligible again', async () => {
    const { enqueue, attempt, payload, issue } = fixture()
    await enqueue()
    const order = payload.store.get('orders')!.get(1)!
    order.status = 'refunded'
    await attempt()
    order.status = 'new'
    await attempt()
    expect(issue).not.toHaveBeenCalled()
    order.status = 'paid'
    await expect(attempt()).resolves.toMatchObject({ status: 'archived' })
  })

  it.each([{ orderNumber: 1 }, { totalGrossMinor: 10.1 }, { totalGrossMinor: 3 }])(
    'records invalid inputs or incorrect order totals without aborting payment %#', async change => {
      const { enqueue, row, issue, payload } = fixture({ getOrderTotalMinor: () => 1190, buildInvoiceInput: () => ({ ...SAMPLE_INPUT, ...change }) })
      payload.store.get('orders')!.get(1)!.total = 1190
      await enqueue()
      expect(row()).toMatchObject({ status: 'failed', lastError: expect.stringMatching(/INVALID_INPUT|ORDER_TOTAL/) })
      expect(row().invoiceInput).toBeFalsy()
      expect(issue).not.toHaveBeenCalled()
    })

  it.each([11.9, 12, 0])('does not infer minor units from total %s', async total => {
    const { enqueue, row, payload } = fixture()
    Object.assign(payload.store.get('orders')!.get(1)!, { total, amount: 1190 })
    await enqueue()
    expect(row()).toMatchObject({ status: 'pending', paidGross: 1190 })
  })

  it('supports strict mapping and a custom paid total accessor', async () => {
    const { enqueue } = fixture({ onEnqueueError: 'throw', orderTotalMinor: () => 1 })
    await expect(enqueue()).rejects.toMatchObject({ code: 'ORDER_TOTAL_MISMATCH' })
  })

  it('boots without credentials and records factory failures for retry', async () => {
    const factory = vi.fn(() => { throw new Error('credentials missing') })
    const { config, enqueue, row } = fixture({ provider: factory })
    await invoicingPlugin(config)({ collections: [{ slug: 'orders', fields: [] }] } as never)
    expect(factory).not.toHaveBeenCalled()
    await enqueue()
    expect(row()).toMatchObject({ status: 'failed', lastError: 'credentials missing', nextAttemptAt: expect.any(String) })
  })

  it('keeps test documents out of the archive', async () => {
    const { attempt, payload } = fixture({ provider: { ...makeProvider().provider, mock: true } })
    await expect(attempt()).resolves.toMatchObject({ status: 'mock' })
    expect(payload.store.get('invoice-files')!.size).toBe(0)
  })

  it('continues hourly then daily after short backoff', async () => {
    const { attempt, issue, row } = fixture()
    issue.mockRejectedValue(Object.assign(new Error('rate limit'), { notCreated: true, retryAfterMs: 90000 }))
    for (const delay of [90000, 120000, 240000, 480000, 3600000, 3600000]) {
      const before = Date.now()
      await expect(attempt()).rejects.toThrow('rate limit')
      expect(Date.parse(String(row().nextAttemptAt)) - before).toBeGreaterThanOrEqual(delay)
    }
    row().attempts = 29
    const before = Date.now()
    await expect(attempt()).rejects.toThrow('rate limit')
    expect(Date.parse(String(row().nextAttemptAt)) - before).toBeGreaterThanOrEqual(86_400_000)
  })

  it('recovers a failed upload from the stored reference without a second create', async () => {
    const { attempt, issue, provider, payload } = fixture()
    const create = payload.create.bind(payload)
    payload.create = vi.fn(create).mockImplementationOnce(create).mockRejectedValueOnce(new Error('storage'))
    provider.fetchPdf = vi.fn().mockResolvedValue(Buffer.from('%PDF'))
    const first = await attempt()
    expect(first?.status).toBe('issued')
    await expect(attempt()).resolves.toMatchObject({ status: 'archived', issuedAt: first?.issuedAt })
    expect(provider.fetchPdf).toHaveBeenCalledWith(expect.objectContaining({ externalId: 'sf-1', token: 'tok-1' }))
    expect(issue).toHaveBeenCalledTimes(1)
  })

  it('fences a late failure after a stale claim is recovered', async () => {
    const { attempt, issue, provider, row } = fixture()
    let reject!: (e: Error) => void
    issue.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    const slow = attempt()
    await vi.waitFor(() => expect(issue).toHaveBeenCalledTimes(1))
    row().claimedAt = new Date(0).toISOString()
    expect(row().createStartedAt).toBeTruthy()
    provider.findByOrderNumber = async (_, reconciliationId) => ({
      currency: 'EUR', reconciliationId, invoiceNumber: 'recovered', pdf: Buffer.from('%PDF'),
      totals: { grossMinor: 1190, baseMinor: 1000, vatMinor: 190 },
    })
    await attempt()
    reject(new Error('late'))
    await expect(slow).rejects.toThrow('late')
    expect(row()).toMatchObject({ status: 'archived', invoiceNumber: 'recovered', attempts: 2 })
  })

  it('does not let a legacy force argument bypass an active claim', async () => {
    const { attempt, issue, args } = fixture()
    let done!: () => void
    issue.mockImplementationOnce(() => new Promise(resolve => {
      done = () => resolve({ invoiceNumber: 'one', currency: 'EUR', pdf: Buffer.from('%PDF'),
        totals: { grossMinor: 1190, baseMinor: 1000, vatMinor: 190 } })
    }))
    const slow = attempt()
    await vi.waitFor(() => expect(issue).toHaveBeenCalledTimes(1))
    const legacy = { ...args, force: true }
    await issueInvoiceForOrder(legacy)
    done()
    await slow
    expect(issue).toHaveBeenCalledTimes(1)
  })

  it('persists evidence before PDF retrieval and repairs without a second create', async () => {
    const { issue, attempt, row, provider } = fixture()
    issue.mockResolvedValueOnce({ externalId: '4', invoiceNumber: 'I4', currency: 'EUR',
      totals: { baseMinor: 1000, vatMinor: 190, grossMinor: 1190 } })
    let stored
    provider.fetchPdf = vi.fn().mockImplementationOnce(() => {
      stored = { ...row() }
      throw new Error('PDF offline')
    }).mockResolvedValue(Buffer.from('%PDF'))
    await expect(attempt()).resolves.toMatchObject({ status: 'issued', requiresReconciliation: false })
    expect(stored).toMatchObject({ externalId: '4', invoiceNumber: 'I4' })
    await expect(attempt()).resolves.toMatchObject({ status: 'archived' })
    expect(issue).toHaveBeenCalledOnce()
  })

  it('blocks confirm-absent after a successful create with a mismatched gross', async () => {
    const { issue, attempt, args, row, payload } = fixture()
    issue.mockResolvedValueOnce({ externalId: '4', externalToken: 'token', invoiceNumber: 'I4',
      currency: 'EUR', totals: { baseMinor: 1000, vatMinor: 191, grossMinor: 1191 }, raw: { id: 4 } })
    await expect(attempt()).rejects.toMatchObject({ code: 'TOTAL_MISMATCH' })
    const staff = { user: { id: 8, collection: 'users', role: 'admin' },
      payload: { ...payload, config: { admin: { user: 'users' } } } }
    await expect(confirmAbsent({ ...args, req: staff as never }, row().id, 1))
      .rejects.toMatchObject({ code: 'STALE_CONFIRMATION' })
    expect(row()).toMatchObject({ status: 'failed', externalId: '4', externalToken: 'token',
      invoiceNumber: 'I4', totalGross: 1191, raw: { id: 4 } })
    expect(issue).toHaveBeenCalledOnce()
  })

  it.each([0, -1, 1500, NaN, Infinity])('rejects unsafe claim timeout %s', pendingTimeoutMs => {
    expect(() => fixture({ pendingTimeoutMs })).toThrow(/pendingTimeoutMs/)
  })

  it('stops a stale worker before create when lookup outlives the claim', async () => {
    const { attempt, issue, row, provider } = fixture()
    let done!: (value: null) => void
    provider.findByOrderNumber = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { done = resolve }))
      .mockResolvedValue(null)
    const slow = attempt()
    await vi.waitFor(() => expect(provider.findByOrderNumber).toHaveBeenCalledOnce())
    row().claimedAt = new Date(0).toISOString()
    await expect(attempt()).resolves.toMatchObject({ status: 'archived' })
    done(null)
    await slow
    expect(issue).toHaveBeenCalledOnce()
    expect(row()).toMatchObject({ attempts: 2, requiresReconciliation: false })
  })

  it('keeps both collections when disabled without constructing the provider', async () => {
    const { config } = fixture()
    const factory = vi.fn(() => config.provider)
    const result = await invoicingPlugin({ ...config, enabled: false, provider: factory })({
      collections: [{ slug: 'orders', fields: [] }],
    } as never)
    expect(result.collections?.map(c => c.slug)).toEqual(['orders', 'invoices', 'invoice-files'])
    expect(result.collections?.[0].hooks?.afterChange).toEqual([])
    expect(result.collections?.[1].endpoints).toBeUndefined()
    expect(factory).not.toHaveBeenCalled()
  })

  it('applies supplier and language defaults', async () => {
    const supplier = { legalName: 'Example' }
    const { attempt, issue } = fixture({ supplier, defaultLanguage: 'eng' })
    await attempt()
    expect(issue).toHaveBeenCalledWith(expect.objectContaining({ supplier, language: 'eng' }), { deferPdf: true })
  })
})

it('checks the Payload admin collection before trusting an admin role', () => {
  const { isAdmin } = makeConfig(makeProvider().provider)
  expect(isAdmin({ collection: 'customers', role: 'admin' })).toBe(false)
  expect(isAdmin({ collection: 'users', roles: ['admin'] })).toBe(true)
})

it('stops a batch when its time budget is spent', async () => {
  const { processPendingInvoices } = await import('../issueInvoice')
  const payload = makeFakePayload({ status: 'paid' })
  const config = makeConfig(makeProvider().provider)
  await enqueueInvoice({ payload: payload as never, req, orderId: 1, config })
  const find = payload.find
  payload.find = async args => {
    await new Promise(resolve => setTimeout(resolve, 10))
    return find(args)
  }
  expect(await processPendingInvoices({ payload: payload as never, config, budgetMs: 1 })).toMatchObject({ scanned: 0, failed: [], snapshotRetries: 0 })
})

describe('staff recovery', () => {
  async function setup() {
    const payload = makeFakePayload({ status: 'paid' })
    const { provider, issue } = makeProvider()
    const config = makeConfig(provider)
    const staff = { user: { id: 8, collection: 'users', role: 'admin' },
      payload: { ...payload, config: { admin: { user: 'users' } } } }
    const args = { payload: payload as never, req: staff as never, orderId: 1, config }
    await enqueueInvoice(args)
    const row = () => [...payload.store.get('invoices')!.values()][0]
    return { args, provider, issue, row }
  }

  it('requires explicit review of another invoice with the same order number', async () => {
    const { args, provider, issue, row } = await setup()
    provider.findByOrderNumber = async () => ({ kind: 'other-document' })
    await expect(issueInvoiceForOrder(args)).rejects.toMatchObject({ code: 'OTHER_DOCUMENT' })
    expect(row()).toMatchObject({ requiresReconciliation: true, nextAttemptAt: null })
    await expect(issueInvoiceForOrder(args)).rejects.toMatchObject({ code: 'OTHER_DOCUMENT' })
    expect(issue).not.toHaveBeenCalled()
    await expect(confirmAbsent(args, row().id, 2)).resolves.toMatchObject({ status: 'archived' })
    expect(issue).toHaveBeenCalledOnce()
  })

  it.each([{ currency: 'USD' }, { reconciliationId: 'other' }, { totals: undefined }])(
    'does not let staff accept incomplete or conflicting evidence %#', async change => {
      const { acceptReference } = await import('../issueInvoice')
      const { args, issue, row } = await setup()
      issue.mockResolvedValueOnce({ invoiceNumber: 'I4', externalId: '4', currency: 'EUR',
        totals: { baseMinor: 1000, vatMinor: 190, grossMinor: 1190 }, ...change } as IssuedInvoice)
      await expect(issueInvoiceForOrder(args)).rejects.toBeTruthy()
      await expect(acceptReference(args, row().id, 1)).rejects.toMatchObject({ code: 'STALE_CONFIRMATION' })
      expect(row()).toMatchObject({ requiresReconciliation: true, status: 'failed' })
      expect(issue).toHaveBeenCalledOnce()
    })

  it('retains a matching lookup reference when totals fail validation', async () => {
    const { args, provider, issue, row } = await setup()
    provider.findByOrderNumber = async (_, reconciliationId) => ({
      reconciliationId, externalId: '4', invoiceNumber: 'I4', currency: 'EUR',
      totals: { baseMinor: 1000, vatMinor: 191, grossMinor: 1191 },
    })
    await expect(issueInvoiceForOrder(args)).rejects.toMatchObject({ code: 'TOTAL_MISMATCH' })
    expect(row()).toMatchObject({ externalId: '4', invoiceNumber: 'I4', totalGross: 1191 })
    await expect(confirmAbsent(args, row().id, 1)).rejects.toMatchObject({ code: 'STALE_CONFIRMATION' })
    expect(issue).not.toHaveBeenCalled()
  })

  it('refuses confirmation while a superseded create is still running locally', async () => {
    const { args, issue, row } = await setup()
    let reject!: (error: Error) => void
    issue.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    const slow = issueInvoiceForOrder(args)
    await vi.waitFor(() => expect(issue).toHaveBeenCalledOnce())
    row().claimedAt = new Date(0).toISOString()
    await expect(issueInvoiceForOrder(args)).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' })
    try {
      await expect(confirmAbsent(args, row().id, 2)).rejects.toMatchObject({ code: 'STALE_CONFIRMATION' })
      expect(issue).toHaveBeenCalledOnce()
    } finally {
      reject(new Error('late'))
      await expect(slow).rejects.toThrow('late')
    }
  })

  it('keeps late INV-17 under the lock so confirmation cannot create INV-18', async () => {
    const { args, issue, row } = await setup()
    const ledger: string[] = []
    const error = vi.fn()
    args.config.logger.error = error
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    issue.mockImplementation(async () => {
      await gate
      const invoiceNumber = 'INV-' + (17 + ledger.length)
      ledger.push(invoiceNumber)
      return { invoiceNumber, externalId: invoiceNumber, currency: 'EUR', externalToken: 'token',
        totals: { baseMinor: 1000, vatMinor: 190, grossMinor: 1190 } }
    })
    const slow = issueInvoiceForOrder(args)
    await vi.waitFor(() => expect(issue).toHaveBeenCalledOnce())
    row().claimedAt = new Date(0).toISOString()
    await expect(issueInvoiceForOrder(args)).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' })
    error.mockClear()
    release()
    await slow
    await expect(confirmAbsent(args, row().id, 2)).rejects.toMatchObject({ code: 'STALE_CONFIRMATION' })
    expect(ledger).toEqual(['INV-17'])
    expect(row()).toMatchObject({ status: 'failed', requiresReconciliation: true, invoiceNumber: 'INV-17',
      externalId: 'INV-17', externalToken: 'token', issuedAt: expect.any(String) })
    expect(error).toHaveBeenCalledOnce()
  })

  it('records a late conflicting reference without overwriting the adopted document', async () => {
    const { args, issue, row } = await setup()
    const error = args.config.logger.error = vi.fn()
    issue.mockImplementationOnce(async () => {
      Object.assign(row(), { status: 'issued', externalId: 'other', attempts: 2, claimedAt: null })
      return { invoiceNumber: 'INV-17', externalId: 'late-id', currency: 'EUR',
        totals: { baseMinor: 1000, vatMinor: 190, grossMinor: 1190 } }
    })
    await issueInvoiceForOrder(args)
    expect(row()).toMatchObject({ status: 'issued', externalId: 'other', lastError: expect.stringContaining('late-id') })
    expect(error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      orderId: 1, provider: 'test', externalId: 'late-id',
    }))
  })

  it('retains the ID from an incomplete create response and refuses absence', async () => {
    const { args, issue, row } = await setup()
    issue.mockRejectedValueOnce(Object.assign(new Error('missing marker'), { externalId: '4' }))
    await expect(issueInvoiceForOrder(args)).rejects.toThrow('missing marker')
    expect(row()).toMatchObject({ externalId: '4', requiresReconciliation: true })
    await expect(confirmAbsent(args, row().id, 1)).rejects.toMatchObject({ code: 'STALE_CONFIRMATION' })
    expect(issue).toHaveBeenCalledOnce()
  })

  it('can requeue a mock row for real issuance without keeping its reference', async () => {
    const { repairInvoice } = await import('../issueInvoice')
    const { args, provider, row } = await setup()
    provider.mock = true
    await issueInvoiceForOrder(args)
    provider.mock = false
    provider.name = 'live'
    await repairInvoice(args, row().id, 1, 'requeue')
    expect(row()).toMatchObject({ externalId: null, invoiceNumber: null, status: 'pending', provider: 'live' })
    await expect(issueInvoiceForOrder(args)).resolves.toMatchObject({ status: 'archived' })
  })

  it('audits a move to a new provider and rejects stale requeues', async () => {
    const { repairInvoice } = await import('../issueInvoice')
    const { args, provider, row } = await setup()
    provider.name = 'new-provider'
    await expect(issueInvoiceForOrder(args)).rejects.toMatchObject({ code: 'PROVIDER_CHANGED' })
    const move = () => repairInvoice(args, row().id, 1, 'requeue')
    await move()
    await expect(move()).rejects.toMatchObject({ code: 'STALE_CONFIRMATION' })
    expect(row()).toMatchObject({ status: 'pending', provider: 'new-provider',
      reconciliationLog: [{ userId: 8, previousProvider: 'test' }] })
    await expect(issueInvoiceForOrder(args)).resolves.toMatchObject({ status: 'archived' })
  })

  it('refuses to resnapshot or requeue an uncertain create', async () => {
    const { repairInvoice } = await import('../issueInvoice')
    const { args, issue, row } = await setup()
    issue.mockRejectedValueOnce(new Error('timeout'))
    await expect(issueInvoiceForOrder(args)).rejects.toThrow('timeout')
    for (const action of ['resnapshot', 'requeue'] as const) {
      await expect(repairInvoice(args, row().id, 1, action)).rejects.toMatchObject({ code: 'STALE_CONFIRMATION' })
    }
    expect(issue).toHaveBeenCalledOnce()
  })

  it('does not attach a different currency or issue on a missing detail', async () => {
    const { attachInvoice } = await import('../issueInvoice')
    const { args, issue, provider, row } = await setup()
    provider.findById = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({
      externalId: '4', invoiceNumber: 'I4', currency: 'USD',
      totals: { baseMinor: 1000, vatMinor: 190, grossMinor: 1190 },
    })
    await expect(attachInvoice(args, row().id, '4')).rejects.toMatchObject({ code: 'DOCUMENT_MISMATCH' })
    await expect(attachInvoice(args, row().id, '4')).rejects.toMatchObject({ code: 'DOCUMENT_MISMATCH' })
    expect(row().reconciliationLog).toEqual([1, 2].map(() =>
      expect.objectContaining({ action: 'attach', userId: 8, externalId: '4' })))
    expect(row().externalId).toBeFalsy()
    expect(issue).not.toHaveBeenCalled()
  })
})
