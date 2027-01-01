# payload-invoicing

Requires Node 22.13+, matching Payload and
`@payloadcms/db-postgres` versions (^3.90.0) with transactions enabled, and
`payload-payment-shared` ^0.3.0.

The default order hook queues an invoice when an order becomes paid. **Schedule
`processPendingInvoices`** to issue invoices after commit. A staff endpoint
can also process one row at a time. The runtime guards concurrent claims,
checks provider totals, archives PDFs and controls access to the files.

Use a custom `InvoiceProvider` or `payload-superfaktura-adapter` 0.2.
**Neither the real SuperFaktúra API nor its sandbox has been called.**
Authentication, create and lookup response shapes, the `order_no` filter,
amount and VAT fields, country codes, rate limits and PDF token access are
based on API documentation and simulated responses. Verify them in a sandbox
before using live credentials.

## Installation

```sh
pnpm add payload-invoicing
```

For the example below, also install `payload-superfaktura-adapter`. Generate
and apply a Payload migration for the two collections before enabling the
queue. See the [migration notes](CHANGELOG.md) if you have existing rows.

## Installing on a shop with existing orders

Choose a fixed cut-off when switching invoicing systems. Set
`issueFrom: new Date('2027-01-01T00:00:00Z')` with **your actual cut-over
instant** and use the same value on every deployment. Keep the previous
system from invoicing orders covered by the new queue. Never compute the
cut-off from the current time on restart.

- Define eligibility with `shouldIssue`. The hook applies the same predicate
  to both versions of the order. An update from ineligible to eligible
  always queues a missing invoice, even if the order predates the cut-off.
- An eligible create counts as a transition. With `issueFrom`, a create
  dated before the cut-off is treated as history and skipped.
- With `issueFrom`, an update into an eligible status is also skipped, with
  one warning, when the order carries a payment date before the cut-off. An
  order paid under the previous system that has **no** payment date cannot be
  told from a new payment: make every status such an order can still reach
  after payment eligible, so that moving between them is not a transition.
- The predicate also runs on the previous version of the order, which
  Payload supplies at depth 0: relationships are ids there. Decide from the
  order's own fields. A predicate that reads a populated relationship sees
  every earlier version as ineligible, and a save at depth 0 as ineligible
  too. If it throws on the previous version, the save is not a transition
  and a warning is logged.
- An order that stays eligible can fill a missing row only with `issueFrom`
  and a date on or after the cut-off. The hook uses `paidAt` (or
  `getOrderPaidAt(order)`), falling back to `createdAt` when absent.
  An invalid date blocks date-based enqueue. A missing date blocks catch-up.
  With timestamps disabled, configure a `paidAt` field or `getOrderPaidAt`.
- Without `issueFrom`, startup warns and each missing order skipped on
  re-save produces one warning per Payload instance. Existing rows can
  still recover. Review pending rows before starting a worker.
- Reconcile older orders against the previous ledger before issuing anything.
  For an eligible order with **no** invoice row, staff can POST
  `/api/invoices/issue-order/:orderId` to issue once with an audit entry.
  It bypasses the date gate and refuses an existing row. A malformed ID
  returns 400 and a missing order returns 404. Never use this
  action for a document already issued by another system.

**Importing history** — pass `context: { skipInvoicing: true }` on every
import write. Preserve the original `createdAt` and `paidAt` so later edits
use historical dates. Without those dates a paid create can look like a new
payment, even with a cut-off. The flag applies only to that write.

```ts
import { skipInvoicing } from 'payload-invoicing'

await payload.create({
  collection: 'orders', data: historicalOrder, context: { [skipInvoicing]: true },
})
```

A payment recorded only on a related transaction is invisible to the order
hook. Save the order in its eligible state in the same transaction, passing
the same Payload `req` to both writes.

## Quick start

Adapt the example mapper to your schema. It assumes item prices in major units,
an order total in cents and no additional charges. Include shipping, discounts
and every other charge in the lines. Keep the options available to the worker. Set `SUPERFAKTURA_MOCK=true` for explicit test documents. Live mode requires both credentials.

```ts
// payload.config.ts
import { invoicingPlugin, buildLine, buildVatSummary, totalsOf, isoDate } from 'payload-invoicing'
import { superfakturaProvider, superfakturaConfigFromEnv } from 'payload-superfaktura-adapter'

export default buildConfig({
  plugins: [
    ecommercePlugin({ /* … */ }),

    // MUST come after whatever plugin provides your orders collection.
    invoicingPlugin({
      workerSecret: process.env.INVOICE_WORKER_SECRET,
      getOrderTotalMinor: order => Number(order.total),
      provider: () => superfakturaProvider(superfakturaConfigFromEnv()),

      buildInvoiceInput: ({ order }) => {
        const lines = order.items.map((item) =>
          buildLine({
            name: item.name,
            quantity: item.quantity,
            unitPriceMinor: Math.round(item.priceAtPurchase * 100),
            vatRate: item.vatRate ?? 19,
          }),
        )

        return {
          orderId: order.id,
          orderNumber: String(order.orderNumber),
          currency: 'EUR',
          issueDate: isoDate(order.createdAt),
          paid: order.paymentMethod !== 'cod',
          paidAt: isoDate(order.createdAt),
          paymentMethod: order.paymentMethod === 'cod' ? 'cod' : 'card',
          customer: {
            name: `${order.billingAddress.firstName} ${order.billingAddress.lastName}`,
            email: order.customerEmail,
            address: {
              street: order.billingAddress.addressLine1,
              city: order.billingAddress.city,
              zip: order.billingAddress.postalCode,
              countryCode: order.billingAddress.country,
            },
          },
          lines,
          vatSummary: buildVatSummary(lines),
          ...totalsOf(lines),
        }
      },
    }),

    // Register a private storage adapter for invoice-files here if needed.
  ],
})
```

The plugin registers two collections, order hooks, and these default routes.

```
GET  /api/invoices/:id/pdf                        # staff, owner or X-Invoice-Token
POST /api/invoices/issue-order/:orderId           # staff, audited
POST /api/invoices/:id/hold/:attempt              # staff, audited
POST /api/invoices/:id/release/:attempt           # staff, audited
POST /api/invoices/:id/accept-reference/:attempt  # staff, audited
POST /api/invoices/:id/retry                      # staff
POST /api/invoices/:id/confirm-absent/:attempt    # staff, audited
POST /api/invoices/:id/resnapshot/:attempt        # staff, audited
POST /api/invoices/:id/requeue/:attempt           # staff, audited
POST /api/invoices/:id/attach/:externalId         # staff, audited
POST /api/invoices/rearm                          # staff, audited
GET or POST /api/invoices/process-pending         # scheduler or staff, queued mode
```

## Configuration

### `invoicingPlugin(config)`

| option | type | default | notes |
| --- | --- | --- | --- |
| `provider` | `InvoiceProvider \| () => InvoiceProvider` | — | **required.** Pass a factory to defer env reads until first use. |
| `buildInvoiceInput` | `(args) => InvoiceInput` | — | **required.** Maps your order onto the normalised model. |
| `enabled` | `boolean` | `true` | `false` retains both collections and the order deletion guard, skips the provider factory, enqueue hook and plugin endpoints. |
| `ordersSlug` | `string` | `'orders'` | |
| `invoicesSlug` | `string` | `'invoices'` | |
| `invoiceFilesSlug` | `string` | `'invoice-files'` | Add this to your storage plugin. |
| `customerField` | `string` | `'customer'` | Single-target relationship to the customer auth collection. |
| `guestTokenField` | `string` | — | Private field holding an unguessable per-order token. |
| `guestTokenExpiresAtField` | `string` | — | Private ISO expiry field. When configured, a missing, invalid or expired date denies guest access. |
| `isAdmin` | `(user, adminCollection) => boolean` | Payload admin collection and admin role | Custom checks must verify the auth collection too. |
| `workerSecret` | `string` | — | High-entropy secret for the worker route only. |
| `onEnqueueError` | `'record' \| 'throw'` | `'record'` | Handling of mapping or input validation errors. |
| `getOrderTotalMinor` | `(order) => number \| null \| undefined` | — | Opt in to checking the mapped gross against an independent total in minor units. Return null to skip. |
| `issueFrom` | `Date` | — | Inclusive cut-off for automatic catch-up. See installation instructions above. |
| `getOrderPaidAt` | `(order) => date` | `order.paidAt` | Return a Date, ISO string or epoch milliseconds. Null or undefined falls back to creation time. |
| `shouldIssue` | `(args) => boolean` | `processing`/`completed`/`paid` | Replaces default eligibility for both sides of a transition. Works without `issueFrom`. Decide from the order's own fields: the previous version arrives at depth 0. |
| `isOrderEligible` | `(order) => boolean` | accept queued orders through fulfilment | Additional gate. Cancelled and refunded orders always stop. |
| `mode` | `'queued' \| 'manual'` | `'queued'` | See "Execution mode". |
| `totalMismatchToleranceMinor` | `number` | `0` | Finite nonnegative allowance for gross drift. |
| `pendingTimeoutMs` | `number` | `300000` | Claim timeout in ms, 60,000 to 86,400,000. |
| `skipPdfArchive` | `boolean` | `false` | Not recommended — see "Storage". |
| `supplier` | `InvoiceSupplier` | — | Used when the mapper omits the supplier. |
| `defaultLanguage` | `string` | — | Fallback ISO-639-2 language, e.g. `slo`. |
| `invoicesCollectionOverride` / `invoiceFilesCollectionOverride` | `(args) => CollectionConfig` | — | Reshape the generated collections. |
| `disableEndpoints` | `boolean` | `false` | |
| `logger` | `InvoiceLogger` | `console` | |

## Runtime behaviour

### Execution mode

Schedule the worker every minute in queued mode. The plugin warns on startup
because it cannot detect an external schedule. Set `workerSecret` from your
secret store. Send it over HTTPS in the authorization header.

```sh
curl --fail --request POST --header "Authorization: Bearer $INVOICE_WORKER_SECRET" \
  "$STORE_URL/api/invoices/process-pending?limit=20&budgetMs=30000"
```

GET-only schedulers can use the same URL and header. Alternatively, enable
API keys on the Payload admin collection and supply a staff key, for example
`Authorization: users API-Key <key>` for a collection named `users`. GET
requires an explicit authorization header. A session cookie alone works for
staff POST requests. Keep credentials out of URLs and logs.

`limit` defaults to 20 (1–100). `budgetMs` defaults to 30,000 (1–300,000).
The budget stops new rows from starting. Allow time for the last provider call
to finish. The response includes `scanned`, `failed` IDs, `snapshotRetries`
(rows scanned for mapping recovery) and `oldestFailure` (ID and creation time
of the oldest failed or escalated row, or null). `skippedEligible` counts
eligible saves skipped by the date rules or import flag since this Payload
instance started, including repeated saves. Logs include the order ID and reason.
Monitor logs across processes if the worker runs separately. Alert on queue age, failed
rows, staff holds, reconciliation flags, `needs-attention` and missing PDFs.

For an in-process schedule use the same options as the plugin.

```ts
import { processPendingInvoices, resolveConfig } from 'payload-invoicing'

await processPendingInvoices({ payload, config: resolveConfig(options), limit: 20, budgetMs: 30_000 })
```

With `disableEndpoints` you can mount `buildWorkerEndpoint(config)` and
`buildWorkerEndpoint(config, 'get')` yourself. The package also exports
`confirmAbsent(args, invoiceId, attempt)` and the download, retry and rearm builders.

### From payment to issue

An eligible save creates one row under a PostgreSQL advisory lock in the
order transaction. A unique order index guards concurrent writes. With
`disableTransaction: true` the order has already committed. The hook opens a
separate transaction and warns. If that write fails, check the ledger and
use the audited order action or an eligible re-save with `issueFrom`.

The mapper runs at enqueue with the original request. The staff-only
`invoiceInput` JSON contains personal data. Protect backups and restrict
staff access. The worker verifies its SHA-256 fingerprint, currency and
`paidGross` and issues from that snapshot even after edits or shipment.
Successful live issuance clears `invoiceInput` immediately, including when
PDF storage is skipped or needs repair. The fingerprint and document evidence
remain. Pending, failed, cancelled and mock rows may retain the input for
recovery. Include these rows, the original orders, PDFs, provider `raw`
fields and backups in your retention policy.

Ordinary mapper errors and input validation failures record `lastError` in
the order transaction by default. A nested Payload operation can abort that
transaction. If the transaction changes or rolls back, the error propagates
and the hook writes no separate row. Retry the payment write after correcting
the cause. Set `onEnqueueError: 'throw'` for strict rollback on any mapper
failure. Database errors still propagate.

The next eligible save, worker scan or staff retry can remap an initial
mapping failure with no outstanding create or provider reference. The
`mappingFailed` checkbox distinguishes these rows from legacy rows with
prior attempts and missing input. Failed worker and staff mapping attempts
use the same backoff and escalation as definite rejections. If mapping
aborts the worker transaction, the worker reacquires the lock and records the
failure only if the existing row is unchanged. An order that
loses eligibility before mapping succeeds appears in the batch's `failed`
IDs and stops retrying. Review `needs-attention` rows before retrying. A
later eligible save revives a safely cancelled row.

The hook treats `paid`, `processing` and `completed` as paid by default.
Only `cancelled`, `canceled` and `refunded` cancel an ordinary queued row.
A false custom eligibility check defers issue. In manual mode use
`issueInvoiceForOrder({ payload, req, orderId, config })` after commit with
a fresh request. The first manual claim snapshots the current order. Stop
any separately scheduled jobs when disabling the plugin.

### Retries and recovery

Set `pendingTimeoutMs` longer than a full attempt. Immediately before a create
the worker commits `createStartedAt` under the claim lock. A stale claim
without that mark or any prior evidence can create. A marked one requires
reconciliation. A late successful create with the same reconciliation ID
retains its reference for staff review and logs an error. Confirmation is
blocked. When the late reference conflicts with the current row, the runtime
logs the order, provider and ID and attempts to record the conflict in
`lastError` and the audit log. A superseded worker can leave an unreferenced upload.

The worker retries safe failures after 1, 2, 4 and 8 minutes, then hourly
for 24 attempts, then daily. A definitive rejection (`notCreated: true`) on
attempt 36 or later stops automatic issue and logs a `needs-attention`
escalation. This allows seven daily retries for a continuously rejected
order. Fix the cause and use staff retry. A longer `retryAfterMs` wins.
An `issued` row missing a PDF follows the same schedule for file repair only.
Provide `fetchPdf` or a lookup returning PDF bytes. `skipPdfArchive` leaves
downloads at 409. Mock providers must set `mock: true`. Their documents stay
in `mock` status and never enter the archive.

**Flagged failures require a person.** Review the provider ledger, `lastError`
and the stored reference before acting. Use the routes above and the current
`attempts` value wherever `:attempt` appears. Stale actions return 409.
The staff-only `reconciliationLog` records the operator, time, action and prior
state for audited staff operations. An `attach` attempt that reaches provider
verification stays in the log with the requested ID even on failure. The log
also records unassigned provider references as system events.

- `hold` pauses one unclaimed pending, failed or escalated row. Wait for a
  successful hold and rule out outstanding requests before issuing by hand.
  `release` restores automatic processing where eligible. Neither action clears
  a reconciliation flag. A held row can be attached directly.
- `accept-reference` is for providers without usable lookup. Independently
  verify the document, recipient and discrepancy before accepting. This
  explicitly accepts a gross difference while retaining both amounts and
  the prior error. It requires the same live provider, an intact snapshot,
  invoice number, issue time, integer totals and matching currency and any
  returned marker. It never creates a document. PDF repair still needs
  provider support.
- `retry` attempts a safe failure immediately, revives a cancelled row once
  eligible again, or looks up a flagged document without creating. An issued
  invoice gets PDF repair only.
- `rearm` moves up to 100 unflagged failed rows with a snapshot and no create
  evidence back to pending. To include safe `needs-attention` rows with a
  snapshot, send the JSON body `{ "includeNeedsAttention": true }`. Holds and
  reconciliation flags still block recovery. Repeat for larger backlogs.
- `resnapshot` accepts current order data on a failed row after staff verify
  the payment and correct the mapper or order. It replaces the snapshot and
  queues the row. A missing or corrupt fingerprint produces `ORDER_CHANGED`.
- `requeue` moves a safe failed row to the configured provider after
  `PROVIDER_CHANGED`, or clears a test reference and queues a mock row for
  live issuance. Requeue and resnapshot both refuse a real provider
  reference or an uncertain create.
- `attach` reads a selected provider ID on a pending, failed or escalated row. Check the
  customer and order yourself first. The provider verifies identity and the
  core checks the ID, currency, integer totals and gross tolerance. An absent
  marker is allowed here. A conflicting marker or a different stored ID blocks
  adoption. A unique provider and external ID pair prevents reuse across rows.
  Failed verification preserves the original schedule. Success lifts the hold.
- `confirm-absent` immediately claims one new try. **Use only after verifying
  that every previous request has stopped and no document exists for this
  order.** This permits one attempt despite unrelated order-number collisions. An active
  create on this instance or a stored reference blocks this action, including after `TOTAL_MISMATCH`. An incorrect
  confirmation of an ambiguous outcome can duplicate a remote document.

Collection writes are runtime-only. Deletion of an order with any invoice row,
including pending, failed or cancelled, returns 409. Removing the row would
discard the unique-order guard and audit evidence while a remote request could
still complete. Retain the order and record its cancellation instead.

## Money

Without `getOrderTotalMinor` the runtime skips the independent order-total
comparison. It never infers units from `total` or `amount`. The previous
`orderTotalMinor` accessor remains a deprecated alias. The provider gross
is always checked against the mapped snapshot during automatic issuance.

Convert prices in your mapper, for example with `toMinor(value, 'major')`
for amounts in euros. For integer cents use `toMinor(value, 'minor')`.

Everything downstream of `buildInvoiceInput` is minor units, and prices are **VAT-inclusive**: VAT
is extracted from the gross, never added to a net. The gross is what the customer was charged, so
it is the fixed quantity and the base absorbs the rounding. `splitVat` guarantees
`base + vat === gross` exactly.

## Storage

`invoice-files` is a normal Payload upload collection, so whichever adapter you have configured
handles it. Add the slug to your storage plugin or the PDFs land on local disk.

The download endpoint authorizes staff, the owner (auth collection and ID),
or an unguessable guest token from the configured order field. Keep that field
private, send it in `X-Invoice-Token` over HTTPS and redact that header in
proxy and application logs. For a cross-origin storefront add `X-Invoice-Token`
to Payload's `cors.headers` alongside existing allowed headers and restrict
`cors.origins` to your storefront. Query tokens are ignored. Configure an expiry field
or rotate and clear tokens yourself. Unauthorized and missing PDFs both return
404. Direct access to `invoice-files` stays staff-only. After authorization
the endpoint passes the stored document, filename and prefix to Payload upload
handlers, or reads the configured local directory. Handlers must return a
200 response with file bytes. Redirects and URL-only adapters are unsupported.
Use persistent disk or private object storage. Public object URLs can bypass
Payload access checks even with randomized names. Never share provider tokens.

## Writing a provider

```ts
import type { InvoiceProvider } from 'payload-invoicing'

export const myProvider: InvoiceProvider = {
  name: 'my-provider',
  async issue(input) {
    return {
      currency: input.currency,
      invoiceNumber: input.orderNumber,
      pdf: await render(input),
      totals: {
        baseMinor: input.totalBaseMinor,
        vatMinor: input.totalVatMinor,
        grossMinor: input.totalGrossMinor,
      },
    }
  },
}
```

If supplied, `externalId` must be non-empty and unique per provider name
across years, document types and accounts. Omit it when unavailable. The
core stores blank IDs as null. A conflicting ID leaves the row flagged with
the invoice number, totals and a reference error. Resolve the duplicate with
the provider before attaching the correct document. `confirm-absent` is blocked.

Implement `fetchPdf(ref)` for repair. When `issue(input, { deferPdf: true })`
is requested, return the reference before fetching the file if possible.
`findByOrderNumber(orderNumber, reconciliationId)` must return the actual
remote marker and amounts when found. Return `null` for absence. For an
exact order number with no matching marker, return
`{ kind: 'other-document' }` (`OtherInvoice`). The core flags the collision
and waits for staff attachment or confirmation. Throw on inconclusive lookup.
Existing providers returning only documents or null still work, but cannot
protect against manual invoices they report as absent.
`findById(externalId, orderNumber)` supports staff
attachment. Validate the order and document type before returning it.
`credit()` is reserved and unused in 0.2.0. Supply `variableSymbol` explicitly
or derive it with `variableSymbolFrom(orderNumber, orderId)`.

Treat create exceptions as ambiguous. Set `notCreated: true` only for
definite rejection. Include `externalId` on `InvoiceError` when the provider
returned an ID but the document is incomplete. Set `requiresReconciliation`
for any other uncertain outcome. A local unique row cannot guarantee remote
exactly-once delivery without provider idempotency or reliable reconciliation.

## TypeScript

```ts
import { invoicingPlugin, issueInvoiceForOrder, splitVat, InvoiceError } from 'payload-invoicing'
import type { InvoiceInput, InvoiceProvider, IssuedInvoice } from 'payload-invoicing'
import { buildInvoicesCollection } from 'payload-invoicing/collections'
import { issueInvoiceOnOrder, defaultShouldIssue } from 'payload-invoicing/hooks'
```

## Development

Use Node 24 and pnpm 11.18.0. Run `pnpm install --frozen-lockfile`,
`pnpm typecheck`, `pnpm test`, `pnpm build` and `pnpm test:types`.
For `pnpm test:e2e` set `INVOICING_E2E_PORT` to the loopback port of a
disposable PostgreSQL 17 database named `invoicing_e2e` with user `postgres`
and password `fixture`. The suite pushes a schema. `pnpm check:release`
blocks local overrides and unpublished peers.

## License

MIT © [blaze IT s.r.o.](https://www.blazeit.sk/)

## Links

- [PayloadCMS](https://payloadcms.com)
- [`payload-superfaktura-adapter`](https://github.com/blazeITHugo/payload-superfaktura-adapter)
- [`payload-payment-shared`](https://github.com/blazeITHugo/payload-payment-shared)
