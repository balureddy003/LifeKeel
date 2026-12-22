/**
 * Billing & Subscription Routes
 *
 * Integrates with Stripe for subscription management, payment processing,
 * and billing lifecycle events.
 *
 * Features:
 * - Stripe checkout session creation (multi-currency)
 * - Webhook handling with idempotency protection
 * - Plan management and upgrades/downgrades
 * - Outcome credit refills on renewal
 * - Payment failure grace period + automatic downgrade
 * - Usage tracking against quotas
 * - Promo code redemption with rate limiting
 * - Admin credit adjustment endpoints
 * - Billing audit trail
 */

import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Db } from 'mongodb'
import Stripe from 'stripe'
import { TERMINAL_TENANT_STATUSES } from '../billing/cancel-on-delete.js'
import { redeemPromoCode } from '../billing/promo-codes.js'
import { resolveStripePriceId } from '../billing/stripe-price.js'
import { churnFields, willCancel } from '../billing/cancellation.js'
import {
  PLAN_QUOTAS,
  PLAN_CREDITS,
  createPlanBilling,
  CREDIT_PACKS,
  getCreditPack,
  type Plan,
} from '../billing/billing-constants.js'
import { getAuditLogger } from '../audit/audit-log.js'
import { recordPaymentFailure, recordWebhookError } from './metrics.js'
import { recordLedgerEntry, getLedgerHistory, reconcileCredits } from '../billing/credit-ledger.js'
import { sendBillingAlert } from '../billing/billing-alerts.js'
import { adminKeyPresented } from '../security/secrets.js'
import { isHouseholdEditor } from '../family/family-permissions.js'
import {
  isMissingInStripe,
  invoicePlan,
  invoiceSubscriptionId,
  stripeId,
  tenantForInvoice,
  tenantForSubscription,
} from '../billing/stripe-tenant.js'

// ── Webhook idempotency ──────────────────────────────────────────────────────
//
// C3 fix: store every processed Stripe event ID so retries don't re-process.
//
// KEEL-007: this used to be read-then-process-then-write — isWebhookProcessed
// checked first, the full side-effect switch ran, and only then did
// markWebhookProcessed record the event id (itself .catch(()=>{})-swallowed).
// A crash, or any transient failure on that final insert, between the side
// effects and the mark meant a Stripe retry of the same event would
// re-apply it — double credits, double ledger entry. Now claim-first:
// insertOne happens before any side effect runs, relying on the unique
// index on event_id to make a concurrent/replayed claim fail atomically
// (duplicate-key error) rather than needing a separate read step at all.

type WebhookClaim = 'claimed' | 'completed' | 'in_progress'

/** How long one delivery may hold an event before another delivery can take it over. */
const WEBHOOK_LEASE_MS = 5 * 60 * 1000

/**
 * R10: a claim is a lease, not a permanent mark. A completed event is a
 * duplicate. An event that failed, or whose processing lease expired (the
 * process crashed mid-way), is reclaimed by the next delivery, so Stripe's
 * automatic retries and dashboard re-delivery both recover it. A delivery
 * that overlaps a live lease gets a retryable error.
 */
async function claimWebhookEvent(
  db: Db,
  eventId: string,
  eventType: string,
): Promise<WebhookClaim> {
  const col = db.collection('stripe_webhook_events')
  const now = new Date()
  try {
    await col.insertOne({
      event_id: eventId,
      event_type: eventType,
      status: 'processing',
      attempts: 1,
      lease_until: new Date(now.getTime() + WEBHOOK_LEASE_MS),
      processed_at: now,
    })
    return 'claimed'
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err
  }
  const reclaimed = await col.findOneAndUpdate(
    {
      event_id: eventId,
      $or: [{ status: 'failed' }, { status: 'processing', lease_until: { $lt: now } }],
    },
    {
      $set: {
        status: 'processing',
        lease_until: new Date(now.getTime() + WEBHOOK_LEASE_MS),
        reclaimed_at: now,
      },
      $inc: { attempts: 1 },
    },
  )
  if (reclaimed) return 'claimed'
  const existing = await col.findOne({ event_id: eventId }, { projection: { status: 1 } })
  return existing?.['status'] === 'completed' ? 'completed' : 'in_progress'
}

/** Webhook writes never touch a tenant that is being or has been deleted (R09). */
const LIVE_TENANT = { status: { $nin: [...TERMINAL_TENANT_STATUSES] } }

/**
 * An operator suspended this household (`suspended_at`). Payment events must not
 * lift that; a suspension from unpaid bills has no `suspended_at` and does lift.
 */
function heldByOperator(tenant: Record<string, unknown> | null): boolean {
  return tenant?.['status'] === 'suspended' && tenant['suspended_at'] != null
}

// ── Promo code rate limiting (M8) ────────────────────────────────────────────
//
// Track failed redemption attempts per tenant to prevent brute-force guessing.
// Uses MongoDB for persistence so the limit works across multiple API instances.

const PROMO_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000 // 1 hour
const PROMO_RATE_LIMIT_MAX = 10 // 10 attempts per hour

async function checkPromoRateLimit(db: Db, tenantId: string): Promise<boolean> {
  const now = Date.now()
  const windowStart = new Date(now - PROMO_RATE_LIMIT_WINDOW_MS)

  // Count attempts in the current window
  const count = await db.collection('promo_rate_limits').countDocuments({
    tenant_id: tenantId,
    attempted_at: { $gte: windowStart },
  })

  if (count >= PROMO_RATE_LIMIT_MAX) {
    return false
  }

  // Record this attempt
  await db.collection('promo_rate_limits').insertOne({
    tenant_id: tenantId,
    attempted_at: new Date(now),
  })

  // Periodically clean up old entries (1% chance per call to avoid overhead)
  if (Math.random() < 0.01) {
    await db
      .collection('promo_rate_limits')
      .deleteMany({
        attempted_at: { $lt: windowStart },
      })
      .catch(() => {})
  }

  return true
}

/** Where Stripe sends people back to. The plan page is the only billing page. */
function planPageUrl(query = ''): string {
  return `${process.env['LIFEKEEL_URL'] ?? 'http://localhost:3002'}/upgrade${query}`
}

/** A redirect target from the request body, or the default when it isn't a web address. */
function redirectUrl(requested: unknown, fallback: string): string {
  return typeof requested === 'string' && /^https?:\/\//i.test(requested) ? requested : fallback
}

const PLAN_ACCESS_DENIED = {
  error: 'Only your family organizer, or an adult they let edit, can change the plan',
}

export function registerBillingRoutes(
  app: FastifyInstance,
  db: Db,
  /** Tests inject a fake; production builds the real client from the key. */
  opts: { stripe?: Stripe } = {},
): void {
  const stripe: Stripe | null =
    opts.stripe ??
    (process.env['STRIPE_SECRET_KEY'] ? new Stripe(process.env['STRIPE_SECRET_KEY']) : null)
  // KEEL-007: created once at registration, not on every webhook request —
  // claimWebhookEvent's atomicity depends on this index existing.
  db.collection('stripe_webhook_events')
    .createIndex({ event_id: 1 }, { unique: true })
    .catch(() => {})
  // Promo redemption rate-limit reads — was being created inside the
  // request path on every redemption attempt.
  db.collection('promo_rate_limits')
    .createIndex({ tenant_id: 1, attempted_at: 1 })
    .catch(() => {})

  const mayManagePlan = (req: FastifyRequest): Promise<boolean> =>
    isHouseholdEditor(
      db,
      req.authContext?.tenant_id ?? '',
      req.authContext?.user_id ?? '',
      req.authContext?.roles,
    )

  /**
   * POST /billing/checkout
   * Creates a Stripe checkout session for plan subscription.
   * M6: Uses tenant's billing currency to select the correct Stripe price.
   */
  app.post<{
    Body: {
      plan: Plan
      success_url?: string
      cancel_url?: string
      interval?: 'month' | 'year'
    }
  }>('/billing/checkout', async (req, reply) => {
    if (!stripe) {
      return reply.status(501).send({ error: 'Stripe not configured' })
    }

    const { plan, success_url, cancel_url, interval: requestedInterval } = req.body ?? {}
    const interval = requestedInterval === 'year' ? 'year' : 'month'
    const tenant_id = req.authContext?.tenant_id

    if (!tenant_id) {
      return reply.status(401).send({ error: 'Authentication required' })
    }

    if (plan === 'free') {
      return reply.status(400).send({ error: 'Free plan does not require checkout' })
    }

    // Remediation item 23: only `starter` ("Keel Plus") is actually for
    // sale — growth/enterprise entries in PLAN_PRICES are placeholder
    // strings, so a checkout request for either used to sail past the
    // getStripePriceId lookup and die inside Stripe with a 500. Reject
    // them explicitly until real products exist for those tiers.
    if (plan !== 'starter') {
      return reply.status(400).send({ error: `The ${plan} plan isn't available for purchase` })
    }

    if (!(await mayManagePlan(req))) return reply.status(403).send(PLAN_ACCESS_DENIED)

    const tenant = await db.collection('tenants').findOne({ tenant_id })
    if (!tenant) {
      return reply.status(404).send({ error: 'Tenant not found' })
    }

    // A live subscription must not check out again — Stripe would
    // happily create a second subscription and bill both. Send them to
    // the portal to manage the existing one instead. The stored id alone
    // isn't proof the subscription is live (a missed subscription.deleted
    // webhook, or churn that predates the id cleanup), so confirm against
    // Stripe and clear the stale id if it's dead there.
    if (tenant['stripe_subscription_id']) {
      const storedSubId = tenant['stripe_subscription_id'] as string
      let liveInStripe = false
      try {
        const existing = await stripe.subscriptions.retrieve(storedSubId)
        liveInStripe = existing.status !== 'canceled' && existing.status !== 'incomplete_expired'
      } catch (error) {
        // Only "no such subscription" means it is gone. A timeout or a bad
        // key says nothing about it, and guessing "gone" bills the family twice.
        if (!isMissingInStripe(error)) {
          app.log.error(error)
          return reply
            .status(502)
            .send({ error: "We couldn't check your current plan. Try again shortly." })
        }
      }
      if (liveInStripe) {
        return reply.status(409).send({
          error: 'An active subscription already exists — manage it from the billing portal',
          code: 'ALREADY_SUBSCRIBED',
        })
      }
      await db
        .collection('tenants')
        .updateOne(
          { tenant_id, stripe_subscription_id: storedSubId },
          { $unset: { stripe_subscription_id: '' } },
        )
    }

    // M6: Resolve price ID based on tenant's billing currency
    const currency = String(tenant['billing']?.['currency'] ?? 'GBP')
    let priceId: string | null = null
    try {
      priceId = await resolveStripePriceId(stripe, plan, currency, { interval })
    } catch (error) {
      app.log.error(error)
      return reply
        .status(502)
        .send({ error: 'Could not look up the plan price. Try again shortly.' })
    }
    if (!priceId) {
      // No price carries this plan's lookup_key in the connected Stripe
      // account — run the reconciler (docs/runbooks/stripe-setup.md).
      return reply.status(503).send({ error: 'Billing is not set up for this plan yet' })
    }

    try {
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ['card'],
        line_items: [
          {
            price: priceId,
            quantity: 1,
          },
        ],
        mode: 'subscription',
        success_url: redirectUrl(success_url, planPageUrl('?success=true')),
        cancel_url: redirectUrl(cancel_url, planPageUrl('?canceled=true')),
        // Reuse the existing Stripe customer when there is one — passing
        // only customer_email mints a duplicate customer per checkout
        // (e.g. churn → re-subscribe).
        ...(tenant['stripe_customer_id']
          ? { customer: tenant['stripe_customer_id'] as string }
          : { customer_email: tenant['contact_email'] || undefined }),
        metadata: {
          tenant_id,
          plan,
          billing_interval: interval,
        },
        // tenant_id on the subscription itself — customer.subscription.*
        // events don't carry checkout-session metadata, so this lets the
        // webhook resolve the tenant even if checkout.session.completed
        // never arrived.
        subscription_data: {
          metadata: { tenant_id, plan, billing_interval: interval },
        },
      })

      return { checkout_url: session.url }
    } catch (error) {
      app.log.error(error)
      return reply.status(500).send({ error: 'Failed to create checkout session' })
    }
  })

  /**
   * GET /billing/credit-packs
   * Returns available credit packs for purchase.
   */
  app.get('/billing/credit-packs', async () => {
    return { packs: CREDIT_PACKS }
  })

  /**
   * POST /billing/credits/purchase
   * Creates a Stripe checkout session for a one-time credit pack purchase.
   * Uses Stripe's payment mode (not subscription) for one-time payments.
   */
  app.post<{ Body: { pack_id: string; success_url?: string; cancel_url?: string } }>(
    '/billing/credits/purchase',
    async (req, reply) => {
      if (!stripe) {
        return reply.status(501).send({ error: 'Stripe not configured' })
      }

      const tenant_id = req.authContext?.tenant_id
      if (!tenant_id) {
        return reply.status(401).send({ error: 'Authentication required' })
      }

      const { pack_id, success_url, cancel_url } = req.body ?? {}
      const pack = getCreditPack(pack_id)
      if (!pack) {
        return reply.status(400).send({ error: 'Invalid credit pack' })
      }
      if (!(await mayManagePlan(req))) return reply.status(403).send(PLAN_ACCESS_DENIED)

      const tenant = await db.collection('tenants').findOne({ tenant_id })
      if (!tenant) {
        return reply.status(404).send({ error: 'Tenant not found' })
      }

      try {
        const session = await stripe.checkout.sessions.create({
          payment_method_types: ['card'],
          line_items: pack.stripe_price_id
            ? [{ price: pack.stripe_price_id, quantity: 1 }]
            : [
                {
                  price_data: {
                    currency: pack.currency.toLowerCase(),
                    product_data: {
                      name: pack.label,
                      metadata: { type: 'credit_pack', credits: String(pack.credits) },
                    },
                    unit_amount: pack.price_minor,
                  },
                  quantity: 1,
                },
              ],
          mode: 'payment',
          success_url: redirectUrl(success_url, planPageUrl('?credits=success')),
          cancel_url: redirectUrl(cancel_url, planPageUrl('?canceled=true')),
          ...(tenant['stripe_customer_id']
            ? { customer: tenant['stripe_customer_id'] as string }
            : { customer_email: tenant['contact_email'] || undefined }),
          metadata: {
            tenant_id,
            credit_pack_id: pack.id,
            credit_amount: String(pack.credits),
            purchase_type: 'credit_pack',
          },
        })

        return { checkout_url: session.url }
      } catch (error) {
        app.log.error(error)
        return reply.status(500).send({ error: 'Failed to create checkout session' })
      }
    },
  )

  /**
   * POST /billing/portal
   * Creates a Stripe customer portal session for managing subscriptions
   */
  app.post<{ Body: { return_url?: string } }>('/billing/portal', async (req, reply) => {
    if (!stripe) {
      return reply.status(501).send({ error: 'Stripe not configured' })
    }

    const { return_url } = req.body ?? {}
    const tenant_id = req.authContext?.tenant_id

    if (!tenant_id) {
      return reply.status(401).send({ error: 'Authentication required' })
    }
    // The portal can cancel the plan and shows invoices and the card on file.
    if (!(await mayManagePlan(req))) return reply.status(403).send(PLAN_ACCESS_DENIED)

    const tenant = await db.collection('tenants').findOne({ tenant_id })
    if (!tenant) {
      return reply.status(404).send({ error: 'Tenant not found' })
    }

    if (!tenant.stripe_customer_id) {
      return reply.status(400).send({ error: 'No active subscription' })
    }

    try {
      const session = await stripe.billingPortal.sessions.create({
        customer: tenant.stripe_customer_id,
        return_url: redirectUrl(return_url, planPageUrl()),
      })

      return { portal_url: session.url }
    } catch (error) {
      app.log.error(error)
      return reply.status(500).send({ error: 'Failed to create portal session' })
    }
  })

  /**
   * GET /billing/subscription
   * Returns current subscription status and usage
   */
  app.get('/billing/subscription', async (req, reply) => {
    const tenant_id = req.authContext?.tenant_id

    if (!tenant_id) {
      return reply.status(401).send({ error: 'Authentication required' })
    }

    const tenant = await db.collection('tenants').findOne({ tenant_id })
    if (!tenant) {
      return reply.status(404).send({ error: 'Tenant not found' })
    }

    let subscription = null
    if (stripe && tenant.stripe_subscription_id) {
      try {
        const sub = await stripe.subscriptions.retrieve(tenant.stripe_subscription_id)
        // SDK 22 / Basil: current_period_end moved off the Subscription
        // onto its items — read it there, falling back to the legacy
        // top-level field for events serialized by an older API version.
        const periodEnd =
          sub.items?.data?.[0]?.current_period_end ??
          (sub as unknown as { current_period_end?: number }).current_period_end ??
          null
        subscription = {
          id: sub.id,
          status: sub.status,
          current_period_end: periodEnd,
          // Portal cancellations set cancel_at, not the boolean (see
          // billing/cancellation.ts) — report "will not renew" either way.
          cancel_at_period_end: willCancel(sub),
        }
      } catch (error) {
        app.log.error(error)
      }
    }

    return {
      plan: tenant.plan,
      status: tenant.status,
      quotas: tenant.quotas,
      billing: tenant['billing'] ?? {
        credits_balance: 0,
        credits_included: 0,
        credits_used_this_period: 0,
        outcome_price: 0,
        currency: 'GBP',
      },
      subscription: subscription
        ? {
            id: subscription.id,
            status: subscription.status,
            current_period_end: subscription.current_period_end,
            cancel_at_period_end: subscription.cancel_at_period_end,
          }
        : null,
    }
  })

  /**
   * POST /billing/webhook
   * Handles Stripe webhook events with idempotency protection (C3).
   */
  app.post<{ Body: { type: string; data: { object: Record<string, unknown> } } }>(
    '/billing/webhook',
    async (req, reply) => {
      if (!stripe) {
        return reply.status(501).send({ error: 'Stripe not configured' })
      }

      const sig = req.headers['stripe-signature'] as string
      // Read from the validated config var (LIFEKEEL_STRIPE_WEBHOOK_SECRET),
      // with fallback to the legacy name for backward compatibility
      const webhookSecret =
        process.env['LIFEKEEL_STRIPE_WEBHOOK_SECRET'] ?? process.env['STRIPE_WEBHOOK_SECRET']

      if (!sig || !webhookSecret) {
        return reply.status(400).send({ error: 'Webhook signature required' })
      }

      // Signature verification and event processing are separate failure
      // domains — a handler throwing must not be reported to Stripe as a
      // bad signature (400 tells Stripe not to retry and logs the wrong
      // metric), so they get their own try blocks.
      const rawBody = (req as any).rawBody || JSON.stringify(req.body)
      let event: Stripe.Event
      try {
        event = stripe.webhooks.constructEvent(rawBody, sig, webhookSecret)
      } catch (error) {
        app.log.error(error)
        recordWebhookError('signature')
        return reply.status(400).send({ error: 'Webhook signature verification failed' })
      }

      // KEEL-007 / R10: claim before any side effect runs — see
      // claimWebhookEvent. A failed or abandoned claim is retaken by the
      // next delivery, so every effect below must be safe to run twice:
      // plan and status writes are $set, and the one $inc (credit packs)
      // is guarded by the event id recorded on the tenant.
      try {
        const claim = await claimWebhookEvent(db, event.id, event.type)
        if (claim === 'completed') return { received: true, duplicate: true }
        if (claim === 'in_progress') {
          return reply.status(409).send({ error: 'Event is being processed; retry later' })
        }
      } catch (error) {
        // Non-duplicate claim failure (e.g. Mongo down) — 500 so Stripe retries.
        app.log.error(error)
        recordWebhookError('claim')
        return reply.status(500).send({ error: 'Webhook claim failed' })
      }

      const audit = getAuditLogger()

      try {
        switch (event.type) {
          case 'checkout.session.completed': {
            const session = event.data.object as Stripe.Checkout.Session
            const tenant_id = session.metadata?.tenant_id
            const plan = session.metadata?.plan as Plan
            const purchaseType = session.metadata?.purchase_type

            // ── Credit pack purchase (one-time payment) ──────────────────────
            if (tenant_id && purchaseType === 'credit_pack') {
              const creditAmount = Number(session.metadata?.credit_amount ?? 0)
              if (creditAmount > 0) {
                const applied = await db
                  .collection('tenants')
                  .updateOne(
                    { tenant_id, ...LIVE_TENANT, 'billing.applied_event_ids': { $ne: event.id } },
                    {
                      $inc: { 'billing.credits_balance': creditAmount },
                      $set: { updated_at: new Date() },
                      $push: { 'billing.applied_event_ids': { $each: [event.id], $slice: -200 } },
                    } as never,
                  )
                if (applied.modifiedCount === 0) break

                // Record in the append-only credit ledger
                await recordLedgerEntry(db, {
                  tenantId: tenant_id,
                  type: 'plan_grant',
                  amount: creditAmount,
                  reference: session.metadata?.credit_pack_id,
                  reason: `Credit pack purchase: ${creditAmount} credits`,
                  actor: 'stripe_webhook',
                }).catch(() => {})

                audit?.log({
                  tenant_id,
                  user_id: 'stripe_webhook',
                  action: 'billing.credit_pack_purchased',
                  resource_type: 'tenant',
                  resource_id: tenant_id,
                  metadata: {
                    credits: creditAmount,
                    pack_id: session.metadata?.credit_pack_id,
                    event_id: event.id,
                  },
                  ip: '',
                  user_agent: 'stripe',
                  timestamp: new Date(),
                })
              }
              break
            }

            // ── Plan subscription checkout ───────────────────────────────────
            if (tenant_id && plan) {
              // H2 fix: Grant plan-based credits on upgrade
              const tenant = await db.collection('tenants').findOne({ tenant_id })
              const currency = String(tenant?.['billing']?.['currency'] ?? 'GBP')
              const planBilling = createPlanBilling(plan, currency)

              // A plan grant tops the balance up, never reduces it — pack,
              // promo, and referral credits the tenant already holds survive
              // the upgrade.
              const oldBalance = Number(tenant?.['billing']?.['credits_balance'] ?? 0)
              const newBalance =
                planBilling.credits_balance === Number.MAX_SAFE_INTEGER
                  ? planBilling.credits_balance
                  : Math.max(oldBalance, planBilling.credits_balance)

              const customerId = stripeId(session.customer)
              const subscriptionId = stripeId(session.subscription)
              // Two checkouts finished in two tabs: the family now pays twice.
              // Ending either one is a person's decision, so raise it.
              const previousId = tenant?.['stripe_subscription_id'] as string | undefined
              if (previousId && subscriptionId && previousId !== subscriptionId) {
                await sendBillingAlert({
                  title: 'Household may have two subscriptions',
                  message: `Checkout completed with subscription ${subscriptionId} while ${previousId} was still on file. Check in Stripe whether both are live and cancel or refund one.`,
                  severity: 'critical',
                  tenant_id,
                })
              }

              await db.collection('tenants').updateOne(
                { tenant_id, ...LIVE_TENANT },
                {
                  $set: {
                    ...(customerId ? { stripe_customer_id: customerId } : {}),
                    ...(subscriptionId ? { stripe_subscription_id: subscriptionId } : {}),
                    plan,
                    quotas: PLAN_QUOTAS[plan],
                    ...(heldByOperator(tenant) ? {} : { status: 'active' }),
                    'billing.payment_failed_at': null,
                    'billing.credits_balance': newBalance,
                    'billing.credits_included': planBilling.credits_included,
                    'billing.credits_used_this_period': 0,
                    'billing.billing_period_start': planBilling.billing_period_start,
                    'billing.billing_period_end': planBilling.billing_period_end,
                    updated_at: new Date(),
                  },
                },
              )

              // M4: Audit trail
              audit?.log({
                tenant_id,
                user_id: 'stripe_webhook',
                action: 'billing.plan_upgraded',
                resource_type: 'tenant',
                resource_id: tenant_id,
                metadata: { plan, event_id: event.id },
                ip: '',
                user_agent: 'stripe',
                timestamp: new Date(),
              })

              // Record in the append-only credit ledger. The amount is the
              // actual balance movement, not the nominal grant — the ledger
              // is summed for reconciliation, and recording the full grant
              // when the balance only moved by the delta false-flags every
              // upgrade/renewal where the tenant held prior credits.
              const delta = newBalance === Number.MAX_SAFE_INTEGER ? 0 : newBalance - oldBalance
              if (delta !== 0) {
                await recordLedgerEntry(db, {
                  tenantId: tenant_id,
                  type: 'plan_grant',
                  amount: delta,
                  reference: plan,
                  reason: `Plan upgraded to ${plan} via Stripe checkout`,
                  actor: 'stripe_webhook',
                }).catch(() => {})
              }
            }
            break
          }

          case 'customer.subscription.updated': {
            const subscription = event.data.object as Stripe.Subscription
            // Resolve by stored subscription id, falling back to the
            // subscription-level tenant_id metadata set at checkout —
            // covers subscriptions whose checkout.session.completed event
            // never arrived.
            const tenant = await tenantForSubscription(db, subscription)
            if (!tenant) break

            const updates: Record<string, unknown> = { updated_at: new Date() }
            const paidUp = subscription.status === 'active' || subscription.status === 'trialing'
            // Found through metadata: remember the ids, so the next checkout
            // sees this subscription instead of starting a second one.
            if (!tenant['stripe_subscription_id'] && paidUp) {
              updates['stripe_subscription_id'] = subscription.id
              const customerId = stripeId(subscription.customer)
              if (customerId) updates['stripe_customer_id'] = customerId
            }
            // Stripe drives dunning itself; 'past_due'/'unpaid' map onto
            // the same grace-period state invoice.payment_failed sets.
            if (
              (subscription.status === 'unpaid' || subscription.status === 'past_due') &&
              tenant['status'] !== 'suspended'
            ) {
              updates['status'] = 'past_due'
              // An older date left from a past failure would end the grace period at once.
              if (tenant['status'] !== 'past_due' || !tenant['billing']?.['payment_failed_at']) {
                updates['billing.payment_failed_at'] = new Date()
              }
            } else if (paidUp && !heldByOperator(tenant)) {
              if (tenant['status'] === 'past_due' || tenant['status'] === 'suspended') {
                updates['status'] = 'active'
                updates['billing.payment_failed_at'] = null
              }
            }
            // Plan sync for subscriptions carrying the checkout metadata —
            // covers a plan change made in the Stripe portal. Only a paid-up
            // subscription grants a plan: an unpaid or cancelled one must not
            // undo the downgrade.
            const metaPlan = subscription.metadata?.['plan'] as Plan | undefined
            if (
              paidUp &&
              metaPlan &&
              metaPlan in PLAN_QUOTAS &&
              metaPlan !== 'free' &&
              metaPlan !== tenant['plan']
            ) {
              updates['plan'] = metaPlan
              updates['quotas'] = PLAN_QUOTAS[metaPlan]
            }
            // Churn reason capture — Stripe's portal collects
            // cancellation_details (reason enum + free-text feedback) when
            // subscription-cancellation reasons are enabled in the
            // Dashboard. Store whatever Stripe reports so the operator
            // funnel can answer "why are people leaving" — the winback
            // sequence reads the timestamp, not the reason.
            const cancelDetail = subscription.cancellation_details
            if (cancelDetail?.reason || cancelDetail?.feedback) {
              const churn = churnFields(cancelDetail)
              updates['billing.churn_reason'] = churn.reason
              if (churn.feedback) updates['billing.churn_feedback'] = churn.feedback
            }
            // Always recorded (not only when a reason is present): resuming a
            // subscription clears cancel_at, and the flag must follow.
            updates['billing.cancel_at_period_end'] = willCancel(subscription)
            await db
              .collection('tenants')
              .updateOne({ tenant_id: tenant['tenant_id'], ...LIVE_TENANT }, { $set: updates })
            break
          }

          case 'customer.subscription.deleted': {
            const subscription = event.data.object as Stripe.Subscription
            const tenant = await tenantForSubscription(db, subscription)

            if (tenant) {
              // Downgrade to free plan with free-tier quotas and credits.
              // trial_expired is set because paying means the trial is
              // over — refillFreeTierCredits gates on it, and without this
              // a tenant who upgraded mid-trial could never receive the
              // free monthly refill after churning.
              // cancellation_details is on the deleted subscription too —
              // capture it here so a webhook gap on .updated can't lose
              // the churn reason.
              const cancelDetail = subscription.cancellation_details
              await db.collection('tenants').updateOne(
                { tenant_id: tenant.tenant_id, ...LIVE_TENANT },
                {
                  $set: {
                    plan: 'free',
                    quotas: PLAN_QUOTAS['free'],
                    ...(heldByOperator(tenant) ? {} : { status: 'active' }),
                    'billing.payment_failed_at': null,
                    // Stripe can deliver an older "updated" after this one.
                    'billing.ended_subscription_id': subscription.id,
                    'billing.credits_included': PLAN_CREDITS['free'],
                    'billing.trial_expired': true,
                    'billing.churned_at': new Date(),
                    ...(cancelDetail?.reason || cancelDetail?.feedback
                      ? (() => {
                          const churn = churnFields(cancelDetail)
                          return {
                            'billing.churn_reason': churn.reason,
                            ...(churn.feedback ? { 'billing.churn_feedback': churn.feedback } : {}),
                          }
                        })()
                      : {}),
                    updated_at: new Date(),
                  },
                  // Clearing the subscription id lets the free-tier refill
                  // and cycle-reset crons see this tenant again — both
                  // filter on stripe_subscription_id being absent. The
                  // customer id stays so a re-checkout reuses it.
                  $unset: { stripe_subscription_id: '' },
                },
              )

              audit?.log({
                tenant_id: tenant.tenant_id,
                user_id: 'stripe_webhook',
                action: 'billing.plan_downgraded',
                resource_type: 'tenant',
                resource_id: tenant.tenant_id,
                metadata: { plan: 'free', event_id: event.id },
                ip: '',
                user_agent: 'stripe',
                timestamp: new Date(),
              })
            }
            break
          }

          case 'invoice.payment_failed': {
            const invoice = event.data.object as Stripe.Invoice
            // Only subscription invoices drive dunning state — a failed
            // manual or one-off invoice (e.g. settled outcome charges)
            // must not mark the tenant past_due and start the grace clock.
            const failedReason = (invoice as { billing_reason?: string | null }).billing_reason
            if (failedReason && !failedReason.startsWith('subscription')) break

            const tenant = await tenantForInvoice(db, invoice)

            if (tenant) {
              recordPaymentFailure(tenant.tenant_id as string)
              // H6: the grace period runs from the first failure. Stripe retries
              // for weeks, and each retry used to start the clock again. A
              // household already suspended stays suspended.
              const firstFailure =
                tenant['status'] === 'past_due' ? tenant['billing']?.['payment_failed_at'] : null
              await db.collection('tenants').updateOne(
                { tenant_id: tenant.tenant_id, ...LIVE_TENANT },
                {
                  $set: {
                    ...(tenant['status'] === 'suspended'
                      ? {}
                      : {
                          status: 'past_due',
                          'billing.payment_failed_at': firstFailure ?? new Date(),
                        }),
                    updated_at: new Date(),
                  },
                },
              )

              audit?.log({
                tenant_id: tenant.tenant_id,
                user_id: 'stripe_webhook',
                action: 'billing.payment_failed',
                resource_type: 'tenant',
                resource_id: tenant.tenant_id,
                metadata: { event_id: event.id },
                ip: '',
                user_agent: 'stripe',
                timestamp: new Date(),
              })

              // Billing alert: notify on payment failure
              await sendBillingAlert({
                title: 'Invoice payment failed',
                message: `Stripe invoice payment failed for tenant. Invoice ID: ${invoice.id}, event ID: ${event.id}. Tenant marked as past_due and grace period tracking started.`,
                severity: 'warning',
                tenant_id: tenant.tenant_id as string,
              })
            }
            break
          }

          case 'invoice.payment_succeeded': {
            const invoice = event.data.object as Stripe.Invoice
            // Only subscription invoices drive the credit cycle — a
            // successful manual/one-off invoice must not reset the billing
            // period or top up credits early.
            const paidReason = (invoice as { billing_reason?: string | null }).billing_reason
            if (paidReason && !paidReason.startsWith('subscription')) break

            const tenant = await tenantForInvoice(db, invoice)

            if (tenant) {
              // H1 fix: Refill credits on successful renewal. A family that was
              // moved to free while a payment was failing gets its plan back
              // once this subscription is paid.
              const storedPlan = String(tenant['plan'] ?? 'free') as Plan
              const paidPlan =
                tenant['stripe_subscription_id'] === invoiceSubscriptionId(invoice)
                  ? invoicePlan(invoice)
                  : null
              const plan = storedPlan === 'free' && paidPlan ? paidPlan : storedPlan
              const currency = String(tenant['billing']?.['currency'] ?? 'GBP')
              const planBilling = createPlanBilling(plan, currency)

              // Top up to the plan amount rather than resetting to it —
              // a renewal must not wipe credits the tenant paid for
              // (credit packs, promos, referral rewards).
              const oldBalance = Number(tenant['billing']?.['credits_balance'] ?? 0)
              const newBalance =
                planBilling.credits_balance === Number.MAX_SAFE_INTEGER
                  ? planBilling.credits_balance
                  : Math.max(oldBalance, planBilling.credits_balance)

              await db.collection('tenants').updateOne(
                { tenant_id: tenant.tenant_id, ...LIVE_TENANT },
                {
                  $set: {
                    ...(heldByOperator(tenant) ? {} : { status: 'active' }),
                    ...(plan !== storedPlan
                      ? {
                          plan,
                          quotas: PLAN_QUOTAS[plan],
                          'billing.credits_included': planBilling.credits_included,
                        }
                      : {}),
                    'billing.credits_balance': newBalance,
                    'billing.credits_used_this_period': 0,
                    'billing.billing_period_start': planBilling.billing_period_start,
                    'billing.billing_period_end': planBilling.billing_period_end,
                    'billing.payment_failed_at': null,
                    updated_at: new Date(),
                  },
                },
              )

              audit?.log({
                tenant_id: tenant.tenant_id,
                user_id: 'stripe_webhook',
                action: 'billing.payment_succeeded',
                resource_type: 'tenant',
                resource_id: tenant.tenant_id,
                metadata: { plan, event_id: event.id },
                ip: '',
                user_agent: 'stripe',
                timestamp: new Date(),
              })

              // Record in the append-only credit ledger — the actual
              // balance delta, not the nominal grant (see checkout grant
              // above for why).
              const delta = newBalance === Number.MAX_SAFE_INTEGER ? 0 : newBalance - oldBalance
              if (delta !== 0) {
                await recordLedgerEntry(db, {
                  tenantId: tenant.tenant_id as string,
                  type: 'plan_grant',
                  amount: delta,
                  reference: plan,
                  reason: `Credits topped up on ${plan} renewal`,
                  actor: 'stripe_webhook',
                }).catch(() => {})
              }
            }
            break
          }

          // ── Refunds, disputes, expired checkouts ───────────────────────
          // These handlers RECORD, AUDIT and ALERT. They deliberately do not
          // suspend, cancel or claw back anything: whether a refund or a lost
          // dispute should end someone's access is a human decision (CLAUDE.md
          // rule 1), made from the operator console with the facts below.
          case 'checkout.session.expired': {
            const session = event.data.object as Stripe.Checkout.Session
            const tenantId = session.metadata?.['tenant_id']
            if (tenantId) {
              audit?.log({
                tenant_id: tenantId,
                user_id: 'stripe_webhook',
                action: 'billing.checkout_expired',
                resource_type: 'tenant',
                resource_id: tenantId,
                metadata: { event_id: event.id, session_id: session.id },
                ip: '',
                user_agent: 'stripe',
                timestamp: new Date(),
              })
            }
            break
          }

          case 'charge.refunded': {
            const charge = event.data.object as Stripe.Charge
            const customerId =
              typeof charge.customer === 'string' ? charge.customer : charge.customer?.id
            const tenant = customerId
              ? await db.collection('tenants').findOne({ stripe_customer_id: customerId })
              : null
            if (tenant) {
              // $set of one document keyed by the charge — a re-delivery
              // rewrites the same value, so it is safe to run twice.
              await db.collection('tenants').updateOne(
                { tenant_id: tenant.tenant_id },
                {
                  $set: {
                    'billing.last_refund': {
                      charge_id: charge.id,
                      amount_refunded: charge.amount_refunded,
                      currency: charge.currency,
                      fully_refunded: charge.refunded === true,
                      event_id: event.id,
                      at: new Date(),
                    },
                    updated_at: new Date(),
                  },
                },
              )
              audit?.log({
                tenant_id: tenant.tenant_id,
                user_id: 'stripe_webhook',
                action: 'billing.charge_refunded',
                resource_type: 'tenant',
                resource_id: tenant.tenant_id,
                metadata: {
                  event_id: event.id,
                  charge_id: charge.id,
                  amount_refunded: charge.amount_refunded,
                  fully_refunded: charge.refunded === true,
                },
                ip: '',
                user_agent: 'stripe',
                timestamp: new Date(),
              })
              await sendBillingAlert({
                title: charge.refunded ? 'Charge fully refunded' : 'Charge partially refunded',
                message: `Charge ${charge.id} was refunded in Stripe (${charge.amount_refunded} ${String(charge.currency).toUpperCase()} minor units). The subscription and plan were NOT changed; decide in the operator console whether access should end.`,
                severity: 'warning',
                tenant_id: tenant.tenant_id as string,
              })
            }
            break
          }

          case 'charge.dispute.created':
          case 'charge.dispute.closed': {
            const dispute = event.data.object as Stripe.Dispute
            const chargeId =
              typeof dispute.charge === 'string' ? dispute.charge : dispute.charge?.id
            let customerId: string | null = null
            if (chargeId) {
              const charge = await stripe.charges.retrieve(chargeId)
              customerId =
                typeof charge.customer === 'string'
                  ? charge.customer
                  : (charge.customer?.id ?? null)
            }
            const tenant = customerId
              ? await db.collection('tenants').findOne({ stripe_customer_id: customerId })
              : null
            if (tenant) {
              const opened = event.type === 'charge.dispute.created'
              await db.collection('tenants').updateOne(
                { tenant_id: tenant.tenant_id },
                {
                  $set: {
                    'billing.dispute': {
                      dispute_id: dispute.id,
                      charge_id: chargeId ?? null,
                      status: dispute.status,
                      reason: dispute.reason,
                      amount: dispute.amount,
                      currency: dispute.currency,
                      evidence_due_by: dispute.evidence_details?.due_by
                        ? new Date(dispute.evidence_details.due_by * 1000)
                        : null,
                      event_id: event.id,
                      updated_at: new Date(),
                    },
                    updated_at: new Date(),
                  },
                },
              )
              audit?.log({
                tenant_id: tenant.tenant_id,
                user_id: 'stripe_webhook',
                action: opened ? 'billing.dispute_opened' : 'billing.dispute_closed',
                resource_type: 'tenant',
                resource_id: tenant.tenant_id,
                metadata: {
                  event_id: event.id,
                  dispute_id: dispute.id,
                  status: dispute.status,
                  reason: dispute.reason,
                },
                ip: '',
                user_agent: 'stripe',
                timestamp: new Date(),
              })
              await sendBillingAlert({
                title: opened
                  ? 'Payment dispute opened'
                  : `Payment dispute closed (${dispute.status})`,
                message: opened
                  ? `Dispute ${dispute.id} (${dispute.reason}) was opened on charge ${chargeId}. Evidence is due by ${
                      dispute.evidence_details?.due_by
                        ? new Date(dispute.evidence_details.due_by * 1000).toISOString()
                        : 'the date shown in Stripe'
                    }. Respond in Stripe; access was NOT changed.`
                  : `Dispute ${dispute.id} closed as ${dispute.status}. Access was NOT changed; decide in the operator console whether the subscription should end.`,
                severity: opened || dispute.status === 'lost' ? 'critical' : 'info',
                tenant_id: tenant.tenant_id as string,
              })
            }
            break
          }
        }
      } catch (error) {
        // The event is already claimed — Stripe's retry will arrive as a
        // no-op duplicate, so a processing failure must be loud: mark the
        // claim row 'failed' (sweepable) and alert, rather than just
        // logging a metric nobody watches.
        const errMsg = error instanceof Error ? error.message : String(error)
        app.log.error(error)
        await db
          .collection('stripe_webhook_events')
          .updateOne(
            { event_id: event.id },
            { $set: { status: 'failed', error: errMsg.slice(0, 500), failed_at: new Date() } },
          )
          .catch(() => {})
        await sendBillingAlert({
          title: 'Stripe webhook processing failed',
          message: `Event ${event.id} (${event.type}) threw during processing. It is marked failed, so Stripe's next automatic retry (or a dashboard re-delivery) reprocesses it. Error: ${errMsg.slice(0, 300)}`,
          severity: 'critical',
        }).catch(() => {})
        recordWebhookError(event.type)
        return reply.status(500).send({ error: 'Webhook processing failed' })
      }

      await db
        .collection('stripe_webhook_events')
        .updateOne(
          { event_id: event.id },
          { $set: { status: 'completed', completed_at: new Date() }, $unset: { lease_until: '' } },
        )
        .catch(() => {})

      return { received: true }
    },
  )

  /**
   * GET /billing/usage
   * Returns current usage against quotas
   */
  app.get('/billing/usage', async (req, reply) => {
    const tenant_id = req.authContext?.tenant_id

    if (!tenant_id) {
      return reply.status(401).send({ error: 'Authentication required' })
    }

    const tenant = await db.collection('tenants').findOne({ tenant_id })
    if (!tenant) {
      return reply.status(404).send({ error: 'Tenant not found' })
    }

    const quotas = tenant.quotas
    const now = new Date()
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1)

    // Count events this month
    const eventsCount = await db.collection('events').countDocuments({
      tenant_id,
      created_at: { $gte: startOfMonth },
    })

    // Count workflows this month
    const workflowsCount = await db.collection('workflow_runs').countDocuments({
      tenant_id,
      created_at: { $gte: startOfMonth },
    })

    // Count detectors
    const detectorsCount = await db.collection('detectors').countDocuments({
      tenant_id,
    })

    // Count connectors
    const connectorsCount = await db.collection('connector_credentials').countDocuments({
      tenant_id,
    })

    // Count users
    const usersCount = await db.collection('users').countDocuments({
      tenant_id,
    })

    return {
      quotas,
      usage: {
        events_per_month: eventsCount,
        workflows_per_month: workflowsCount,
        detectors_max: detectorsCount,
        connectors_max: connectorsCount,
        users_max: usersCount,
      },
    }
  })

  /**
   * POST /billing/redeem-promo-code
   * Redeems a promo code and adds outcome credits to the tenant.
   * M8: Rate limited to prevent brute-force guessing.
   */
  app.post<{ Body: { code: string } }>('/billing/redeem-promo-code', async (req, reply) => {
    const tenant_id = req.authContext?.tenant_id
    if (!tenant_id) {
      return reply.status(401).send({ error: 'Authentication required' })
    }

    const { code } = req.body ?? {}
    if (typeof code !== 'string' || !code.trim()) {
      return reply.status(400).send({ error: 'Enter a promo code' })
    }

    // M8: Rate limit check (MongoDB-backed for multi-instance safety)
    if (!(await checkPromoRateLimit(db, tenant_id))) {
      return reply
        .status(429)
        .send({ error: 'Too many promo code attempts. Please try again later.' })
    }

    const result = await redeemPromoCode(db, tenant_id, code)

    if (!result.ok) {
      return reply.status(400).send({ error: result.reason ?? 'Failed to redeem promo code' })
    }

    // M4: Audit trail
    getAuditLogger()?.log({
      tenant_id,
      user_id: req.authContext?.user_id ?? 'unknown',
      action: 'billing.promo_redeemed',
      resource_type: 'promo_code',
      resource_id: code.trim().toUpperCase(),
      metadata: { grant_credits: result.grant_credits, new_balance: result.new_balance },
      ip: req.ip,
      user_agent: req.headers['user-agent'] ?? '',
      timestamp: new Date(),
    })

    return {
      ok: true,
      grant_credits: result.grant_credits,
      credits_balance: result.new_balance,
    }
  })

  // ── M7: Admin credit adjustment endpoints ────────────────────────────────

  app.post<{ Params: { id: string }; Body: { credits: number; reason: string } }>(
    '/admin/tenants/:id/credits',
    async (req, reply) => {
      if (!adminKeyPresented(req.headers)) {
        return reply.status(403).send({ error: 'Admin key required' })
      }

      const { credits, reason } = req.body ?? {}
      if (!Number.isInteger(credits) || credits === 0) {
        return reply.status(400).send({ error: 'credits must be a non-zero integer' })
      }
      if (typeof reason !== 'string' || !reason.trim()) {
        return reply.status(400).send({ error: 'reason required' })
      }

      const result = await db
        .collection('tenants')
        .findOneAndUpdate(
          { tenant_id: req.params.id },
          { $inc: { 'billing.credits_balance': credits }, $set: { updated_at: new Date() } },
          { returnDocument: 'after' },
        )

      if (!result) {
        return reply.status(404).send({ error: 'Tenant not found' })
      }

      const newBalance = Number(
        (result as Record<string, any>)?.['billing']?.['credits_balance'] ?? 0,
      )

      // M4: Audit trail
      getAuditLogger()?.logWithRetry({
        tenant_id: req.params.id,
        user_id: 'admin',
        action: 'billing.credits_adjusted',
        resource_type: 'tenant',
        resource_id: req.params.id,
        metadata: { credits, reason, new_balance: newBalance },
        ip: req.ip,
        user_agent: req.headers['user-agent'] ?? '',
        timestamp: new Date(),
      })

      // Record in the append-only credit ledger
      await recordLedgerEntry(db, {
        tenantId: req.params.id,
        type: 'admin_adjustment',
        amount: credits,
        reference: 'admin',
        reason,
        actor: 'admin',
      }).catch(() => {})

      return { ok: true, credits_balance: newBalance }
    },
  )

  app.put<{ Params: { id: string }; Body: { outcome_price: number } }>(
    '/admin/tenants/:id/outcome-price',
    async (req, reply) => {
      if (!adminKeyPresented(req.headers)) {
        return reply.status(403).send({ error: 'Admin key required' })
      }

      const { outcome_price } = req.body ?? {}
      if (
        typeof outcome_price !== 'number' ||
        !Number.isFinite(outcome_price) ||
        outcome_price < 0
      ) {
        return reply.status(400).send({ error: 'outcome_price must be a non-negative number' })
      }

      await db
        .collection('tenants')
        .updateOne(
          { tenant_id: req.params.id },
          { $set: { 'billing.outcome_price': outcome_price, updated_at: new Date() } },
        )

      return { ok: true, outcome_price }
    },
  )

  // ── L3: Admin credit reversal endpoint ───────────────────────────────────

  app.post<{ Params: { id: string }; Body: { event_id: string; reason: string } }>(
    '/admin/tenants/:id/credits/reverse',
    async (req, reply) => {
      if (!adminKeyPresented(req.headers)) {
        return reply.status(403).send({ error: 'Admin key required' })
      }

      const { event_id, reason } = req.body ?? {}
      if (typeof event_id !== 'string' || typeof reason !== 'string' || !reason.trim()) {
        return reply.status(400).send({ error: 'event_id and reason required' })
      }

      const { OutcomeCredits } = await import('../billing/outcome-credits.js')
      const outcomeCredits = new OutcomeCredits(db)
      const reversed = await outcomeCredits.reverseCharge({
        tenantId: req.params.id,
        eventId: event_id,
        reason,
      })

      if (!reversed) {
        return reply.status(404).send({ error: 'Outcome event not found or already reversed' })
      }

      getAuditLogger()?.logWithRetry({
        tenant_id: req.params.id,
        user_id: 'admin',
        action: 'billing.credit_reversed',
        resource_type: 'outcome_event',
        resource_id: event_id,
        metadata: { reason },
        ip: req.ip,
        user_agent: req.headers['user-agent'] ?? '',
        timestamp: new Date(),
      })

      return { ok: true, reversed: true }
    },
  )

  // ── Billing history endpoint ──────────────────────────────────────────────

  app.get<{
    Querystring: { type?: string; limit?: number; cursor?: string }
  }>('/billing/history', async (req, reply) => {
    const tenant_id = req.authContext?.tenant_id
    if (!tenant_id) {
      return reply.status(401).send({ error: 'Authentication required' })
    }

    const limit = Math.trunc(Number(req.query.limit))
    const cursor = req.query.cursor ? new Date(req.query.cursor) : undefined
    if (cursor && Number.isNaN(cursor.getTime())) {
      return reply.status(400).send({ error: 'cursor must be a date' })
    }
    const result = await getLedgerHistory(db, {
      tenantId: tenant_id,
      type: req.query.type as any,
      limit: limit > 0 ? Math.min(limit, 200) : 50,
      cursor,
    })

    return {
      entries: result.entries,
      has_more: result.has_more,
    }
  })

  // ── Admin reconciliation endpoint ──────────────────────────────────────────

  app.get<{ Params: { id: string } }>(
    '/admin/tenants/:id/credits/reconcile',
    async (req, reply) => {
      if (!adminKeyPresented(req.headers)) {
        return reply.status(403).send({ error: 'Admin key required' })
      }

      const result = await reconcileCredits(db, { tenantId: req.params.id })
      return result
    },
  )
}
