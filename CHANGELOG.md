# Changelog

## 0.2.0 — 2027-01-01

### Breaking changes

- Choose a fixed `issueFrom` installation date for automatic catch-up.
  Without it the hook creates rows only on paid transitions, including
  paid creates. Use the audited `issue-order` route for reviewed history.
- Supply `getOrderTotalMinor` to opt in to an independent gross check.
  The runtime no longer infers minor units from field names.
- Migrate the `needs-attention` status, staff-only `onHold`, `mappingFailed` and
  `referenceMatches` fields and unique `(provider, externalId)` index.
  Resolve existing duplicate references before applying the index. Review
  existing rows before enabling retries and clear legacy archived inputs
  according to the shop's retention policy.

- `issueInvoiceForOrder` throws inside an open transaction. Remove `force`,
  `detachDelayMs`, `visibilityRetries`, `visibilityIntervalMs` and the unused
  `amountUnit` option. Convert order prices explicitly in the mapper.
- `@payloadcms/db-postgres` is a new peer. Generate and apply a Payload migration
  for cancelled and mock statuses, `invoiceInput` JSON, `createStartedAt`,
  marker, claim, retry, audit and
  document reference fields before enabling the queue. Existing rows missing
  snapshots or markers require manual verification against payment records
  and the provider ledger. Never infer them from editable orders.
- Providers must return totals and currency. Persist the supplied reconciliation
  ID and read it back on lookup. Exceptions from issue require reconciliation
  unless explicitly marked `notCreated: true`. Other errors can opt into
  lookup-only handling with `requiresReconciliation: true`.
- Invoice collection writes are runtime-only. Staff use retry or audited
  confirmation. Move guest tokens from query strings to `X-Invoice-Token`.

- The order hook now queues work in the order transaction. Schedule
  `processPendingInvoices` or issue from the staff retry endpoint. Replace
  `detached` and `inline` with `queued`, or own the lifecycle with `manual`.
- Use Node 22.13+, Payload and db-postgres 3.90+ with transactions enabled
  and payload-payment-shared 0.3. Apply the migration for the new
  `requiresReconciliation` checkbox. Review existing failed or stale rows
  against provider records before starting the worker.
- Owner access requires a single-target customer relationship.

### Fixed

- With `issueFrom`, an update into an eligible status no longer invoices an
  order whose payment date precedes the cut-off. A `shouldIssue` predicate
  that throws on the previous version of the order (supplied at depth 0) is
  not a transition. Numeric provider ids are stored as strings. `splitVat`
  uses exact integer arithmetic: an exact half of a minor unit, possible at
  a 12 % rate, now always rounds the base away from zero.
- Evaluate the same `shouldIssue` predicate before and after the save. Queue
  new payments even on orders placed before `issueFrom`. Use the payment
  date, falling back to creation time, for history imports and catch-up.
  Validate the date source at startup. Document related transaction writes.
- Store empty provider IDs as null. Require non-empty IDs to be unique per
  provider. Preserve document evidence on collisions, block absence
  confirmation and record conflicting late references in the audit and error
  fields. Keep failed attachment attempts in the audit log.
- Back off and escalate mapping retries, including aborted recovery
  transactions. Report orders that lose eligibility before mapping and stop
  retrying them. Return 400 or 404 for invalid or missing `issue-order` IDs
  without exposing database errors.

- Propagate transaction loss during mapping without writing a stray row.
  Recover unattempted mapping failures on eligible saves, worker scans and
  staff retries. Resume safely cancelled rows on renewed payment.
- Preserve late create references under lock and block confirmation after
  success. Keep safe retries intact on failed attachment. Prevent duplicate
  provider assignments, including concurrent attachment.
- Clear personal data in `invoiceInput` on successful issuance while keeping
  its fingerprint. Repair missing uploads without reissuing.
- Stop definitive rejections after seven daily retries and escalate to staff.
  Worker results include `snapshotRetries` and `oldestFailure`.
- Keep the disabled schema, apply supplier and language defaults, reject invalid
  tolerances and give a clear order deletion error. Hide storage names and
  invoice existence from unauthorized callers. Support a guest expiry field.
- Select CommonJS declarations for require and block premature publication.

- Private PDF reads use Payload storage handlers or disk. Both invoice
  metadata and downloads check the owner’s collection and ID.
- Recovered documents undergo the same total check as new invoices.
  Uncertain creates and mismatches restrict retries to lookup.

### Added

- Export the `skipInvoicing` context key for imports and support
  `getOrderPaidAt` for custom date fields. Log skipped eligible saves and
  expose their cumulative count as `skippedEligible` on worker responses.
- Allow staff to include safe escalated rows in bulk `rearm` with
  `includeNeedsAttention: true`.

- Optional `other-document` lookup result for order-number collisions. Block
  automatic creation until staff reconcile the row. Add audited hold, release
  and stored-reference acceptance for providers without lookup.

- GET and POST worker authentication, batch limits, time budgets, long-tail
  retries, automatic PDF repair and audited staff recovery actions.
- Frozen paid input, order total checks, deferred provider construction,
  collection-aware staff access and separate mock status.
- Store provider references before checking totals or fetching PDFs.
  Ordinary mapping errors leave a failed row while the transaction is
  intact. Opt into strict rollback with `onEnqueueError: 'throw'`.
- PostgreSQL tests for Payload REST access, transactional enqueue and concurrent retry.
- Frozen pnpm install, CI and a prepublish build and test gate.
