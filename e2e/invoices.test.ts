import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { postgresAdapter } from '@payloadcms/db-postgres'
import { buildConfig, createLocalReq, getPayload, handleEndpoints, initTransaction, killTransaction } from 'payload'
import { InvoiceError, invoicingPlugin, processPendingInvoices, resolveConfig } from 'payload-invoicing'

test('transactional queue, retry and private PDF downloads through Payload REST', async (t) => {
  const port = process.env.INVOICING_E2E_PORT
  assert.ok(port && /^\d+$/.test(port), 'Set INVOICING_E2E_PORT to the disposable PostgreSQL port')
  const cwd = process.cwd()
  const dir = await mkdtemp(cwd + '/.invoice-test-')
  process.chdir(dir)
  t.after(async () => {
    process.chdir(cwd)
    await rm(dir, { recursive: true, force: true })
  })
  let calls = 0
  let lastNote: string | null | undefined
  const pdf =
    '%PDF-1.4\n' +
    '1 0 obj\n' +
    '<</Type/Catalog/Pages 2 0 R>>\n' +
    'endobj\n' +
    '2 0 obj\n' +
    '<</Type/Pages/Kids[3 0 R]/Count 1>>\n' +
    'endobj\n' +
    '3 0 obj\n' +
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<<>>>>\n' +
    'endobj\n' +
    'xref\n' +
    '0 4\n' +
    '0000000000 65535 f \n' +
    '0000000009 00000 n \n' +
    '0000000054 00000 n \n' +
    '0000000105 00000 n \n' +
    'trailer\n' +
    '<</Root 1 0 R/Size 4>>\n' +
    'startxref\n' +
    '184\n' +
    '%%EOF\n'
  const { InvoiceError: CjsInvoiceError } = createRequire(import.meta.url)('payload-invoicing')
  assert.notEqual(CjsInvoiceError, InvoiceError)
  let failure: 'unknown' | 'safe' | 'foreign' | 'upload' | 'mismatch' | undefined = 'unknown'
  let externalId: string | undefined
  const errors: string[] = []
  const workerSecret = randomUUID()
  const options = resolveConfig({
    workerSecret,
    guestTokenField: 'guestToken',
    guestTokenExpiresAtField: 'expires',
    provider: {
      name: 'fixture',
      async findById(id, orderNumber) {
        return { invoiceNumber: orderNumber, externalId: id, currency: 'EUR',
          totals: { baseMinor: 1000, vatMinor: 190, grossMinor: id === '41' ? 1 : 1190 } }
      },
      async fetchPdf() { return Buffer.from(pdf) },
      async issue(input) {
        calls++
        lastNote = input.note
        if (failure === 'unknown') throw new Error('offline')
        if (failure === 'safe') throw new CjsInvoiceError('rejected', { notCreated: true })
        if (failure === 'foreign') throw new CjsInvoiceError('unknown', { requiresReconciliation: true })
        return { invoiceNumber: input.orderNumber, currency: input.currency,
          totals: { baseMinor: 1000, vatMinor: 190, grossMinor: failure === 'mismatch' ? 1191 : 1190 }, externalId: externalId ?? input.orderNumber, pdf: Buffer.from(failure === 'upload' ? 'invalid' : pdf) }
      },
    },
    buildInvoiceInput: async ({ order, req }) => {
      if (order.note === 'missing') await req.payload.findByID({ collection: 'orders', id: 987654321, req })
      if (order.invalid) throw new Error('Missing billing data')
      return {
        note: String(order.note ?? ''),
        orderId: order.id, orderNumber: String(order.id), currency: 'EUR', issueDate: '2026-01-01',
        paid: true, paymentMethod: 'card', customer: { name: 'Customer' }, lines: [], vatSummary: [],
        totalBaseMinor: 1000, totalVatMinor: 190, totalGrossMinor: 1190,
      }
    },
    logger: { info() {}, warn() {}, error(message) { errors.push(message) } },
  })
  let releaseProbe: (() => void) | undefined
  const config = await buildConfig({
    secret: randomUUID(),
    localization: { locales: ['en', 'cs'], defaultLocale: 'en' },
    typescript: { autoGenerate: false },
    admin: { user: 'staff', importMap: { autoGenerate: false } },
    db: postgresAdapter({
      pool: {
        connectionString: 'postgres://postgres:fixture@127.0.0.1:' + port + '/invoicing_e2e',
        onConnect(client) {
          releaseProbe ??= () => {
            if ('release' in client && typeof client.release === 'function') client.release()
          }
        },
      },
      push: true,
    }),
    collections: [
      { slug: 'staff', auth: true, fields: [{ name: 'role', type: 'text' }] },
      { slug: 'customers', auth: true, fields: [{ name: 'role', type: 'text' }] },
      { slug: 'payments', fields: [{ name: 'order', type: 'relationship', relationTo: 'orders' }] },
      { slug: 'orders', fields: [
        { name: 'customer', type: 'relationship', relationTo: 'customers' },
        { name: 'note', type: 'text', localized: true },
        { name: 'invalid', type: 'checkbox' },
        { name: 'status', type: 'text' },
        { name: 'guestToken', type: 'text', hidden: true },
        { name: 'expires', type: 'date', hidden: true },
      ] },
    ],
    plugins: [invoicingPlugin(options)],
  })
  const payload = await getPayload({ config })
  t.after(async () => {
    const pool = payload.db.pool
    await payload.destroy()
    if (pool.totalCount - pool.idleCount === 1) releaseProbe?.()
    await pool.end()
  })

  const account = async (collection: string, role = 'member') => {
    const data = { email: randomUUID() + '@example.test', password: randomUUID() }
    const user = await payload.create({ collection, data: { ...data, role } })
    const { token } = await payload.login({ collection, data })
    assert.ok(token)
    return { id: user.id, token }
  }
  const owner = await account('customers')
  const outsider = await account('staff')
  assert.equal(outsider.id, owner.id)
  const staff = await account('staff', 'admin')
  const companyAdmin = await account('customers', 'admin')
  const call = (path: string, token?: string, method = 'GET', guest?: string) => handleEndpoints({
    config,
    request: new Request('https://store.example/api/' + path, {
      method, headers: token ? { Authorization: 'JWT ' + token } : guest ? { 'X-Invoice-Token': guest } : {},
    }),
  })

  const guestToken = randomUUID()
  const data = { customer: owner.id, status: 'paid', guestToken, expires: new Date(Date.now() + 3600000).toISOString() }
  const req = await createLocalReq({}, payload)
  await initTransaction(req)
  const rolledBack = await payload.create({ collection: 'orders', data, req })
  const invoices = (id: number | string) => payload.find({
    collection: 'invoices', where: { order: { equals: id } }, depth: 0,
  })
  await killTransaction(req)
  assert.equal((await invoices(rolledBack.id)).totalDocs, 0)
  const run = () => processPendingInvoices({ payload, config: options })
  await t.test('repairs a paid write without an outer transaction', async () => {
    const order = await payload.create({ collection: 'orders', data: { ...data, status: 'new' } })
    await payload.update({ collection: 'orders', id: order.id, data, disableTransaction: true })
    await payload.update({ collection: 'orders', id: order.id, data })
    assert.equal((await invoices(order.id)).totalDocs, 1)
    await payload.update({ collection: 'orders', id: order.id, data: { status: 'refunded' } })
    await run()
    assert.equal((await invoices(order.id)).docs[0].status, 'cancelled')
    assert.equal(calls, 0)
  })

  const order = await payload.create({ collection: 'orders', data })
  await payload.update({ collection: 'orders', id: order.id, data: { status: 'completed' } })
  const { docs } = await invoices(order.id)
  assert.equal(docs.length, 1)
  assert.equal(docs[0].status, 'pending')
  assert.equal(docs[0].attempts, 0)
  assert.equal(docs[0].invoiceInput.customer.name, 'Customer')
  assert.equal((await (await call('invoices/' + docs[0].id, owner.token)).json()).invoiceInput, undefined)
  const path = 'invoices/' + docs[0].id
  const current = async () => (await invoices(order.id)).docs[0]
  assert.equal((await call(path + '/pdf', owner.token)).status, 409)
  assert.equal((await call(path + '/retry', owner.token, 'POST')).status, 404)
  const batch = await run()
  assert.deepEqual(batch.failed, [docs[0].id])
  assert.equal((await current()).status, 'failed')
  failure = undefined
  await t.test('unknown outcome stays lookup-only even without lookup support', async () => {
    const retry = () => call(path + '/retry', staff.token, 'POST')
    await Promise.all([retry(), retry()])
    assert.equal(calls, 1)
    assert.equal((await current()).requiresReconciliation, true)
    assert.equal((await run()).scanned, 0)
  })

  await t.test('staff can audit and release exactly one failed attempt', async () => {
    const attempt = (await current()).attempts
    const release = (token: string) => call(path + '/confirm-absent/' + attempt, token, 'POST')
    assert.equal((await release(owner.token)).status, 404)
    assert.equal((await release(staff.token)).status, 200)
    assert.equal((await release(staff.token)).status, 409)
    const row = await current()
    assert.equal(row.reconciliationLog[0].userId, staff.id)
    assert.equal(row.reconciliationLog[0].attempt, attempt)
    assert.equal(row.currency, 'EUR')
    assert.equal(row.paidGross, 1190)
    assert.equal(calls, 2)
  })

  await t.test('only due safe failures are retried by the secured worker', async () => {
    const order = await payload.create({ collection: 'orders', data })
    failure = 'safe'
    await run()
    const row = (await invoices(order.id)).docs[0]
    assert.ok(Date.parse(row.nextAttemptAt) > Date.now())
    assert.equal((await run()).scanned, 0)
    await payload.update({ collection: 'invoices', id: row.id, data: { nextAttemptAt: new Date(0).toISOString() } })
    failure = undefined
    const worker = (token?: string) => call('invoices/process-pending', token, 'POST')
    assert.equal((await worker()).status, 403)
    assert.equal((await worker(owner.token)).status, 404)
    await Promise.all([worker(staff.token), worker(staff.token)])
    assert.equal((await invoices(order.id)).docs[0].status, 'archived')
    assert.equal(calls, 4)
    await assert.rejects(payload.delete({ collection: 'orders', id: order.id }), /has an invoice/)
  })
  await t.test('a CJS unknown outcome stays locked across ESM retry', async () => {
    const before = calls
    const order = await payload.create({ collection: 'orders', data })
    failure = 'foreign'
    await run()
    failure = undefined
    const row = (await invoices(order.id)).docs[0]
    assert.equal(row.requiresReconciliation, true)
    assert.equal((await call('invoices/' + row.id + '/retry', staff.token, 'POST')).status, 502)
    assert.equal(calls, before + 1)
  })

  await t.test('retry repairs a rejected PDF upload without creating again', async () => {
    const before = calls
    const order = await payload.create({ collection: 'orders', data })
    failure = 'upload'
    await run()
    failure = undefined
    const row = (await invoices(order.id)).docs[0]
    assert.equal(row.status, 'issued')
    const path = 'invoices/' + row.id
    assert.equal((await call(path + '/retry', staff.token, 'POST')).status, 200)
    assert.equal((await call(path + '/pdf', owner.token)).status, 200)
    assert.equal(calls, before + 1)
  })
  await t.test('a customer admin cannot read another invoice or run staff operations', async () => {
    for (const route of [path + '/retry', 'invoices/process-pending', path + '/confirm-absent/1']) {
      assert.equal((await call(route, companyAdmin.token, 'POST')).status, 404)
    }
    assert.equal((await call(path + '/pdf', companyAdmin.token)).status, 404)
    assert.equal((await call(path, companyAdmin.token)).status, 404)
    assert.equal((await (await call('invoices', companyAdmin.token)).json()).totalDocs, 0)
  })
  await t.test('a nested mapper read that aborts payment cannot leave a stray invoice', async () => {
    const order = await payload.create({ collection: 'orders', data: { ...data, status: 'new' } })
    await assert.rejects(payload.update({ collection: 'orders', id: order.id, data: { status: 'paid', note: 'missing' } }))
    assert.equal((await payload.findByID({ collection: 'orders', id: order.id })).status, 'new')
    assert.equal((await invoices(order.id)).totalDocs, 0)
    await payload.update({ collection: 'orders', id: order.id, data })
    await run()
    assert.equal((await invoices(order.id)).docs[0].status, 'archived')
  })

  await t.test('a paid save remaps a failed snapshot and revives a cancelled invoice', async () => {
    const order = await payload.create({ collection: 'orders', data: { ...data, invalid: true } })
    const update = (data: Record<string, unknown>) => payload.update({ collection: 'orders', id: order.id, data })
    const row = async () => (await invoices(order.id)).docs[0]
    await update({ invalid: false })
    assert.equal((await row()).status, 'pending')
    await update({ status: 'refunded' })
    await run()
    assert.equal((await row()).status, 'cancelled')
    await update({ status: 'paid' })
    await run()
    assert.equal((await row()).status, 'archived')
  })

  for (const recovery of ['worker', 'retry']) {
    await t.test(recovery + ' remaps a corrected order even without a new hook invocation', async () => {
      const order = await payload.create({ collection: 'orders', data: { ...data, invalid: true } })
      const row = (await invoices(order.id)).docs[0]
      await payload.update({ collection: 'orders', id: order.id, data: { invalid: false }, context: { skipInvoicing: true } })
      if (recovery === 'worker') assert.equal((await run()).snapshotRetries, 1)
      else assert.equal((await call('invoices/' + row.id + '/retry', staff.token, 'POST')).status, 200)
      assert.equal((await invoices(order.id)).docs[0].status, 'archived')
    })
  }

  await t.test('a mapper failure preserves payment and staff can accept corrected data', async () => {
    const order = await payload.create({ collection: 'orders', data: { ...data, status: 'new', invalid: true } })
    await payload.update({ collection: 'orders', id: order.id, data: { status: 'paid' } })
    const row = (await invoices(order.id)).docs[0]
    assert.equal(row.status, 'failed')
    assert.match(row.lastError, /Missing billing/)
    await payload.update({ collection: 'orders', id: order.id, data: { invalid: false }, context: { skipInvoicing: true } })
    const route = 'invoices/' + row.id + '/resnapshot/0'
    assert.equal((await call(route, staff.token, 'POST')).status, 200)
    assert.equal((await call(route, staff.token, 'POST')).status, 409)
    await run()
    const updated = (await invoices(order.id)).docs[0]
    assert.equal(updated.status, 'archived')
    assert.equal(updated.reconciliationLog[0].userId, staff.id)
    assert.equal(updated.invoiceInput, null)
    assert.ok(updated.inputHash)
    assert.equal((await (await call('invoices/' + row.id, owner.token)).json()).invoiceInput, undefined)
  })

  await t.test('GET and POST accept a worker bearer, enforce bounds and retry just the PDF', async () => {
    const worker = (method: string, secret: string, query = '') => handleEndpoints({
      config, request: new Request('https://store.example/api/invoices/process-pending' + query, {
        method, headers: { Authorization: 'Bearer ' + secret },
      }),
    })
    const before = calls
    const order = await payload.create({ collection: 'orders', data })
    await payload.create({ collection: 'orders', data })
    assert.equal((await worker('GET', 'bad')).status, 403)
    assert.equal((await worker('POST', workerSecret, '?budgetMs=0')).status, 400)
    failure = 'upload'
    assert.equal((await (await worker('GET', workerSecret, '?limit=1')).json()).scanned, 1)
    failure = undefined
    const row = (await invoices(order.id)).docs[0]
    assert.equal(row.status, 'issued')
    await payload.update({ collection: 'invoices', id: row.id, data: { nextAttemptAt: new Date(0).toISOString() } })
    assert.equal((await worker('POST', workerSecret)).status, 200)
    assert.equal((await invoices(order.id)).docs[0].status, 'archived')
    assert.equal(calls, before + 2)
  })

  await t.test('staff can re-arm safe failures and attach a verified manual invoice', async () => {
    failure = 'safe'
    const order = await payload.create({ collection: 'orders', data })
    await run()
    failure = undefined
    const row = (await invoices(order.id)).docs[0]
    const before = calls
    const result = await call('invoices/rearm', staff.token, 'POST')
    assert.equal((await result.json()).rearmed, 1)
    const attach = (id: string) => call('invoices/' + row.id + '/attach/' + id, staff.token, 'POST')
    assert.equal((await attach('41')).status, 502)
    assert.equal((await attach('42')).status, 200)
    await run()
    const attached = (await invoices(order.id)).docs[0]
    assert.equal(attached.externalId, '42')
    assert.equal(attached.status, 'archived')
    assert.equal(calls, before)
  })
  await t.test('a rejected attach preserves safe retries and concurrent attaches have one winner', async () => {
    failure = 'safe'
    const orders = await Promise.all([1, 2].map(() => payload.create({ collection: 'orders', data })))
    await run()
    failure = undefined
    const rows = await Promise.all(orders.map(async order => (await invoices(order.id)).docs[0]))
    const attach = (row: typeof rows[number], id: string) =>
      call('invoices/' + row.id + '/attach/' + id, staff.token, 'POST')
    assert.equal((await attach(rows[0], '41')).status, 502)
    const after = (await invoices(orders[0].id)).docs[0]
    const results = await Promise.all(rows.map(row => attach(row, 'MAN-1')))
    assert.equal(results.filter(result => result.ok).length, 1)
    assert.equal(after.reconciliationLog.at(-1).action, 'attach')
    assert.equal(after.reconciliationLog.at(-1).externalId, '41')
    assert.equal(after.reconciliationLog.at(-1).userId, staff.id)
    assert.equal(after.requiresReconciliation, false)
    assert.equal(after.nextAttemptAt, rows[0].nextAttemptAt)
    assert.equal(after.attempts, rows[0].attempts)
    const loser = rows[results.findIndex(result => !result.ok)]
    await payload.update({ collection: 'invoices', id: loser.id, data: { nextAttemptAt: new Date(0).toISOString() } })
    assert.equal((await run()).scanned, 1)
    assert.equal((await invoices(loser.order)).docs[0].status, 'archived')
    assert.equal((await payload.find({ collection: 'invoices', where: { externalId: { equals: 'MAN-1' } } })).totalDocs, 1)
  })
  await t.test('a shipped order uses its original localized input', async () => {
    const order = await payload.create({ collection: 'orders', data: { ...data, note: 'Original' }, locale: 'cs' })
    await payload.update({ collection: 'orders', id: order.id, data: { status: 'shipped', note: 'Edited' }, locale: 'cs' })
    await run()
    assert.equal((await invoices(order.id)).docs[0].status, 'archived')
    assert.equal(lastNote, 'Original')
  })

  await t.test('a mismatch survives confirmation, bulk rearm and retry with one create', async () => {
    const before = calls
    const order = await payload.create({ collection: 'orders', data })
    failure = 'mismatch'
    await run()
    failure = undefined
    const row = (await invoices(order.id)).docs[0]
    assert.equal(row.externalId, String(order.id))
    assert.equal(row.totalGross, 1191)
    assert.equal(row.status, 'failed')
    const route = 'invoices/' + row.id
    assert.equal((await call(route + '/confirm-absent/1', staff.token, 'POST')).status, 409)
    assert.equal((await (await call('invoices/rearm', staff.token, 'POST')).json()).rearmed, 0)
    assert.equal((await call(route + '/retry', staff.token, 'POST')).status, 502)
    const accept = (token: string, attempt: number) => call(route + '/accept-reference/' + attempt, token, 'POST')
    assert.equal((await accept(owner.token, 2)).status, 404)
    assert.equal((await accept(staff.token, 1)).status, 409)
    assert.equal((await accept(staff.token, 2)).status, 409)
    const findById = options.provider.findById
    delete options.provider.findById
    try {
      assert.equal((await accept(staff.token, 2)).status, 200)
    } finally { options.provider.findById = findById }
    const accepted = (await invoices(order.id)).docs[0]
    assert.equal(accepted.status, 'archived')
    assert.equal(accepted.totalGross, 1191)
    assert.equal(accepted.paidGross, 1190)
    assert.equal(accepted.reconciliationLog[0].action, 'accept-reference')
    assert.match(accepted.reconciliationLog[0].previousError, /TOTAL_MISMATCH/)
    assert.equal((await accept(staff.token, 2)).status, 409)
    assert.equal(calls, before + 1)
  })

  await t.test('only a stale claim that never started a create can issue', async () => {
    const before = calls
    for (const started of [true, false]) {
      const order = await payload.create({ collection: 'orders', data })
      const row = (await invoices(order.id)).docs[0]
      const claimedAt = new Date(0).toISOString()
      await payload.update({ collection: 'invoices', id: row.id, data: {
        attempts: 1, claimedAt, createStartedAt: started ? claimedAt : null,
      } })
      await run()
      const after = (await invoices(order.id)).docs[0]
      assert.equal(after.status, started ? 'failed' : 'archived')
      assert.equal(after.requiresReconciliation, started)
    }
    assert.equal(calls, before + 1)
  })
  await t.test('a flagged PDF repair cannot monopolize a worker batch', async () => {
    const order = await payload.create({ collection: 'orders', data })
    const row = (await invoices(order.id)).docs[0]
    await payload.update({ collection: 'invoices', id: row.id, data: {
      status: 'issued', requiresReconciliation: true, externalId: 'pdf-only', invoiceNumber: 'I4',
    } })
    assert.equal((await run()).scanned, 0)
  })
  await t.test('support edits cannot issue historical orders, staff can issue once with an audit trail', async () => {
    const skipped = (await run()).skippedEligible
    const before = calls
    const old = await payload.create({ collection: 'orders', data: { ...data, status: 'completed' },
      context: { skipInvoicing: true } })
    await payload.update({ collection: 'orders', id: old.id, data: { note: 'Support edit' } })
    assert.equal((await invoices(old.id)).totalDocs, 0)
    assert.equal((await run()).scanned, 0)
    assert.equal((await run()).skippedEligible, skipped + 2)
    const issue = (token: string) => call('invoices/issue-order/' + old.id, token, 'POST')
    assert.equal((await issue(owner.token)).status, 404)
    const response = await issue(staff.token)
    assert.equal(response.status, 200, await response.text())
    assert.equal((await issue(staff.token)).status, 409)
    const row = (await invoices(old.id)).docs[0]
    assert.equal(row.reconciliationLog[0].userId, staff.id)
    assert.equal(row.reconciliationLog[0].action, 'issue-order')
    assert.equal(calls, before + 1)
  })
  await t.test('staff can hold a single row for manual issue, attach or release it', async () => {
    for (const action of ['release/0', 'attach/held']) {
      const order = await payload.create({ collection: 'orders', data })
      const row = async () => (await invoices(order.id)).docs[0]
      const path = 'invoices/' + (await row()).id + '/'
      const post = (action: string) => call(path + action, staff.token, 'POST')
      assert.equal((await call(path + 'hold/0', owner.token, 'POST')).status, 404)
      assert.equal((await post('hold/0')).status, 200)
      assert.equal((await post('hold/0')).status, 409)
      assert.equal((await post('retry')).status, 409)
      assert.equal((await run()).scanned, 0)
      const before = calls
      assert.equal((await post(action)).status, 200)
      await run()
      const final = await row()
      assert.equal(final.status, 'archived')
      assert.deepEqual(final.reconciliationLog.map((entry: { action: string }) => entry.action), ['hold', action.split('/')[0]])
      assert.equal(calls, before + (action.startsWith('release') ? 1 : 0))
    }
  })
  await t.test('seven daily rejections escalate once and stop automatic creates', async () => {
    const order = await payload.create({ collection: 'orders', data })
    const row = async () => (await invoices(order.id)).docs[0]
    const id = (await row()).id
    const before = calls
    failure = 'safe'
    try {
      await payload.update({ collection: 'invoices', id, data: { attempts: 29 } })
      for (let day = 1; day <= 7; day++) {
        errors.length = 0
        assert.deepEqual((await run()).failed, [id])
        if (day < 7) {
          assert.ok(Date.parse((await row()).nextAttemptAt) > Date.now() + 86_000_000)
          await payload.update({ collection: 'invoices', id, data: { nextAttemptAt: new Date(0).toISOString() } })
        }
      }
      assert.equal((await row()).status, 'needs-attention')
      assert.equal((await row()).nextAttemptAt, null)
      assert.equal((await run()).scanned, 0)
      assert.equal(errors.length, 1)
      assert.match(errors[0], /staff attention/)
      assert.equal(calls, before + 7)
    } finally { failure = undefined }
    assert.equal((await call('invoices/' + id + '/retry', staff.token, 'POST')).status, 200)
    assert.equal((await row()).status, 'archived')
  })
  await t.test('a related payment needs an eligible order save in the same transaction', async () => {
    const order = await payload.create({ collection: 'orders', data: { status: 'new' } })
    const req = await createLocalReq({}, payload)
    await initTransaction(req)
    try {
      await payload.create({ collection: 'payments', data: { order: order.id }, req })
      const rows = () => payload.find({ collection: 'invoices', where: { order: { equals: order.id } }, req })
      assert.equal((await rows()).totalDocs, 0)
      await payload.update({ collection: 'orders', id: order.id, data: { status: 'paid' }, req })
      assert.equal((await rows()).totalDocs, 1)
    } finally { await killTransaction(req) }
    assert.equal((await invoices(order.id)).totalDocs, 0)
  })

  await t.test('issue-order rejects malformed and missing ids without database details', async () => {
    for (const [id, status] of [['abc', 400], ['999999999999999999999', 400], ['987654321', 404]] as const) {
      const result = await call('invoices/issue-order/' + id, staff.token, 'POST')
      assert.equal(result.status, status)
      assert.doesNotMatch(await result.text(), /select|query|from |postgres/i)
    }
  })

  await t.test('bulk rearm requires an explicit opt-in for escalated rows', async () => {
    const order = await payload.create({ collection: 'orders', data })
    const row = (await invoices(order.id)).docs[0]
    await payload.update({ collection: 'invoices', id: row.id, data: { status: 'needs-attention', attempts: 36 } })
    assert.equal((await (await call('invoices/rearm', staff.token, 'POST')).json()).rearmed, 0)
    const result = await handleEndpoints({ config, request: new Request('https://store.example/api/invoices/rearm', {
      method: 'POST', headers: { Authorization: 'JWT ' + staff.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ includeNeedsAttention: true }),
    }) })
    assert.equal((await result.json()).rearmed, 1)
    await run()
    assert.equal((await invoices(order.id)).docs[0].status, 'archived')
  })

  await t.test('mapping retries back off and escalate at attempt 36', async () => {
    const order = await payload.create({ collection: 'orders', data: { ...data, invalid: true } })
    const row = async () => (await invoices(order.id)).docs[0]
    const id = (await row()).id
    const due = (attempts: number) => payload.update({ collection: 'invoices', id,
      data: { attempts, nextAttemptAt: new Date(0).toISOString() } })
    for (const attempts of [0, 1, 28, 35]) {
      await due(attempts)
      const now = Date.now()
      assert.deepEqual((await run()).failed, [id])
      const updated = await row()
      assert.equal(updated.attempts, attempts + 1)
      if (attempts < 35) assert.ok(Date.parse(updated.nextAttemptAt) >= now + (attempts === 28 ? 86400000 : 60000 * 2 ** attempts))
      else assert.equal(updated.status, 'needs-attention')
    }
    assert.equal((await row()).nextAttemptAt, null)
    assert.equal((await run()).scanned, 0)
  })

  await t.test('a shipped order without a snapshot is reported once and stops retrying', async () => {
    const order = await payload.create({ collection: 'orders', data: { ...data, invalid: true } })
    await payload.update({ collection: 'orders', id: order.id, data: { status: 'shipped' } })
    const row = async () => (await invoices(order.id)).docs[0]
    assert.deepEqual((await run()).failed, [(await row()).id])
    assert.equal((await row()).status, 'needs-attention')
    assert.equal((await row()).nextAttemptAt, null)
    assert.equal((await run()).scanned, 0)
  })

  await t.test('a provider id collision retains evidence and blocks repeated confirmations', async () => {
    externalId = 'reused'
    try {
      await payload.create({ collection: 'orders', data })
      await run()
      const before = calls
      const other = await payload.create({ collection: 'orders', data })
      await run()
      const row = async () => (await invoices(other.id)).docs[0]
      const failed = await row()
      const post = (action: string) => call('invoices/' + failed.id + '/' + action, staff.token, 'POST')
      await post('retry')
      const accept = await post('accept-reference/' + (await row()).attempts)
      const first = await post('confirm-absent/' + (await row()).attempts)
      const second = await post('confirm-absent/' + (await row()).attempts)
      assert.equal(calls - before, 1)
      assert.deepEqual([accept.status, first.status, second.status], [409, 409, 409])
      assert.equal(failed.status, 'failed')
      assert.equal(failed.requiresReconciliation, true)
      assert.equal(failed.externalId, null)
      assert.equal(failed.invoiceNumber, String(other.id))
      assert.deepEqual([failed.totalBase, failed.totalVat, failed.totalGross], [1000, 190, 1190])
      assert.match((await row()).lastError, /reused/)
    } finally { externalId = undefined }
  })

  await t.test('empty external ids are stored as null and never collide', async () => {
    try {
      for (externalId of ['', '', '   ']) {
        const order = await payload.create({ collection: 'orders', data })
        await run()
        const row = (await invoices(order.id)).docs[0]
        assert.equal(row.externalId, null)
        assert.equal(row.status, 'archived')
      }
    } finally { externalId = undefined }
  })

  await t.test('mapping recovery backs off even when a nested read aborts its transaction', async () => {
    const order = await payload.create({ collection: 'orders', data: { ...data, invalid: true } })
    const row = async () => (await invoices(order.id)).docs[0]
    await payload.update({ collection: 'orders', id: order.id, context: { skipInvoicing: true },
      data: { invalid: false, note: 'missing' } })
    const now = Date.now()
    assert.deepEqual((await run()).failed, [(await row()).id])
    const failure = await row()
    assert.equal(failure.attempts, 1)
    assert.ok(Date.parse(failure.nextAttemptAt) >= now + 60_000)
    assert.equal((await run()).scanned, 0)
    await payload.update({ collection: 'orders', id: order.id, data: { note: 'corrected' } })
    await run()
    assert.equal((await row()).status, 'archived')
  })

  const invoice = await current()
  assert.equal(invoice.status, 'archived')
  const file = await payload.findByID({ collection: 'invoice-files', id: invoice.pdf })
  const direct = 'invoice-files/file/' + file.filename
  assert.equal((await call(direct)).status, 403)
  assert.equal((await call(direct, owner.token)).status, 403)
  assert.equal((await call(path, owner.token)).status, 200)
  assert.equal((await call(path, outsider.token)).status, 403)
  assert.equal((await call(path + '/pdf', outsider.token)).status, 404)
  assert.equal((await call(path + '/pdf?token=' + guestToken)).status, 404)
  assert.equal((await call('invoices/999999/pdf')).status, 404)
  assert.equal((await call(path + '/pdf', undefined, 'GET', 'bad')).status, 404)
  for (const res of [
    await call(path + '/pdf', owner.token),
    await call(path + '/pdf', staff.token),
    await call(path + '/pdf', undefined, 'GET', guestToken),
  ]) {
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'private, no-store')
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer')
    assert.equal(res.headers.get('content-disposition'), 'inline; filename="invoice.pdf"')
    assert.equal(await res.text(), pdf)
  }

  // Simulate an adapter that serves a private object directly through Payload.
  const upload = payload.collections['invoice-files'].config.upload
  assert.ok(upload)
  upload.disableLocalStorage = true
  upload.handlers = [(request, { doc, params }) => {
    assert.equal(doc.id, file.id)
    assert.equal(params.filename, file.filename)
    assert.equal(params.prefix, undefined)
    assert.equal(request.searchParams?.has('token'), false)
    return new Response('adapter bytes')
  }]
  const stored = await call(path + '/pdf?prefix=wrong', undefined, 'GET', guestToken)
  assert.equal(stored.status, 200)
  assert.equal(await stored.text(), 'adapter bytes')
  await payload.update({ collection: 'orders', id: order.id, data: { expires: new Date(0).toISOString() } })
  assert.equal((await call(path + '/pdf', undefined, 'GET', guestToken)).status, 404)
  upload.handlers = [() => Response.redirect('https://store.example/private')]
  assert.equal((await call(path + '/pdf', owner.token)).status, 502)
})
