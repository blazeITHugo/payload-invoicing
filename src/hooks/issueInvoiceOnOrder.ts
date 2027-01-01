import type { CollectionAfterChangeHook } from 'payload'

import { enqueueInvoice, reportSkipped } from '../issueInvoice'
import type { OrderDoc, ResolvedInvoicingConfig, ShouldIssueArgs } from '../types/config'
import { isPaid } from '../verification'

export const skipInvoicing = 'skipInvoicing'

export function defaultShouldIssue({ doc }: ShouldIssueArgs): boolean {
  return isPaid(doc)
}

/** Queue inside the order transaction. Never swallow a failed enqueue. */
export function issueInvoiceOnOrder(config: ResolvedInvoicingConfig): CollectionAfterChangeHook {
  const shouldIssue = config.shouldIssue ?? defaultShouldIssue

  return async ({ doc, previousDoc, operation, req, context }) => {
    const order = doc as OrderDoc
    if (config.mode !== 'queued' || !shouldIssue({ doc: order, previousDoc, operation })) return doc

    const args = { payload: req.payload, req, orderId: order.id, config }
    if (context?.[skipInvoicing]) {
      reportSkipped(args, 'context.skipInvoicing')
      return doc
    }

    // Payload hands over the previous document at depth 0. A predicate that
    // fails on it says nothing about the past, so that is not a transition.
    let transition = operation === 'create'
    if (!transition && previousDoc) {
      try {
        transition = !shouldIssue({ doc: previousDoc, operation: 'update' })
      } catch (error) {
        config.logger.warn('invoicing: shouldIssue failed on the previous document', {
          orderId: order.id, error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    await enqueueInvoice(args, transition, operation === 'create' ? order : undefined)
    return doc
  }
}
