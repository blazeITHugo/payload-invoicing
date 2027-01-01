import invoicing = require('payload-invoicing')
import hooks = require('payload-invoicing/hooks')
import collections = require('payload-invoicing/collections')

const hook: typeof invoicing.issueInvoiceOnOrder = hooks.issueInvoiceOnOrder
const invoices: typeof invoicing.buildInvoicesCollection = collections.buildInvoicesCollection
void [hook, invoices, invoicing.processPendingInvoices]
