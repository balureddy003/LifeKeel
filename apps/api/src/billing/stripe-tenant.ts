/**
 * Which household a Stripe event is about.
 *
 * Events arrive late, repeated and out of order, and one customer can have an
 * old subscription and a new one. An event only counts for a household when it
 * belongs to the subscription that household holds now.
 */
import type { Db, Document, WithId } from 'mongodb'
import type Stripe from 'stripe'
import { PLAN_QUOTAS, type Plan } from './billing-constants.js'

type Tenant = WithId<Document>

/** Stripe sends a reference either as an id or as the expanded object. */
export function stripeId(ref: string | { id: string } | null | undefined): string | null {
  if (!ref) return null
  return typeof ref === 'string' ? ref : ref.id
}

/** True only when Stripe says the object does not exist, not when the call failed. */
export function isMissingInStripe(error: unknown): boolean {
  const { code, statusCode } = (error ?? {}) as { code?: string; statusCode?: number }
  return code === 'resource_missing' || statusCode === 404
}

/**
 * Finds the household by the subscription id it holds. The `tenant_id` set at
 * checkout is used only while no subscription is on file (the
 * checkout.session.completed event was lost), and never for one that has
 * already ended here.
 */
export async function tenantForSubscription(
  db: Db,
  subscription: Pick<Stripe.Subscription, 'id' | 'metadata'>,
): Promise<Tenant | null> {
  const tenants = db.collection('tenants')
  const holder = await tenants.findOne({ stripe_subscription_id: subscription.id })
  if (holder) return holder
  const tenantId = subscription.metadata?.['tenant_id']
  if (!tenantId) return null
  const named = await tenants.findOne({ tenant_id: tenantId })
  if (!named || named['stripe_subscription_id']) return null
  if (named['billing']?.['ended_subscription_id'] === subscription.id) return null
  return named
}

type InvoiceSubscription = {
  subscription?: string | { id: string } | null
  subscription_details?: { metadata?: Record<string, string> | null } | null
  parent?: {
    subscription_details?: {
      subscription?: string | { id: string } | null
      metadata?: Record<string, string> | null
    } | null
  } | null
}

/** The invoice's subscription, from the current API shape or the older one. */
export function invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const inv = invoice as unknown as InvoiceSubscription
  return stripeId(inv.parent?.subscription_details?.subscription ?? inv.subscription)
}

/** The paid plan named in the subscription's metadata, if it names one. */
export function invoicePlan(invoice: Stripe.Invoice): Plan | null {
  const inv = invoice as unknown as InvoiceSubscription
  const plan =
    inv.parent?.subscription_details?.metadata?.['plan'] ??
    inv.subscription_details?.metadata?.['plan']
  return plan && plan !== 'free' && Object.hasOwn(PLAN_QUOTAS, plan) ? (plan as Plan) : null
}

/** Finds the household by customer, ignoring invoices of a replaced subscription. */
export async function tenantForInvoice(db: Db, invoice: Stripe.Invoice): Promise<Tenant | null> {
  // `{ stripe_customer_id: null }` matches every household without a customer.
  const customerId = stripeId(invoice.customer)
  if (!customerId) return null
  const tenant = await db.collection('tenants').findOne({ stripe_customer_id: customerId })
  const held = tenant?.['stripe_subscription_id']
  const billed = invoiceSubscriptionId(invoice)
  if (held && billed && held !== billed) return null
  return tenant
}
