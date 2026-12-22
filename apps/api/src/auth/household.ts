/**
 * Creates the household (tenant) a new account owns. Shared by password signup
 * and social sign-in so both get the same plan, billing and quota fields, and
 * the same protection on the tenant id.
 *
 * The household is claimed BEFORE the user row is written. `tenants.tenant_id`
 * has a unique index, so two people racing for one id cannot both win. The
 * other order left the loser's user row behind as an admin of the winner's
 * family.
 */
import { randomBytes } from 'node:crypto'
import type { Db } from 'mongodb'
import { getCurrencyForCountry, getLocaleForCountry } from '@lifekeel/platform'
import { PLAN_QUOTAS, createInitialBilling } from '../billing/billing-constants.js'
import { recordLedgerEntry } from '../billing/credit-ledger.js'

export interface NewHousehold {
  tenant_id: string
  name: string
  tier_hint?: string | undefined
  country?: string | undefined
  invite_code?: string | undefined
  inviteGrantCredits?: number | undefined
  /** Set while the only user is an unverified email signup (§6.9 sweep). */
  created_by_registration?: string | undefined
}

export function isDuplicateKey(err: unknown): boolean {
  return (err as { code?: number } | null)?.code === 11000
}

/** Claims the id. Returns the starting credits, or null when someone holds it. */
export async function claimHousehold(
  db: Db,
  input: NewHousehold,
): Promise<{ credits: number } | null> {
  const billing = createInitialBilling({
    currency: getCurrencyForCountry(input.country),
    ...(input.inviteGrantCredits ? { inviteGrantCredits: input.inviteGrantCredits } : {}),
  })
  try {
    await db.collection('tenants').insertOne({
      tenant_id: input.tenant_id,
      name: input.name,
      plan: 'free',
      tier_hint: input.tier_hint ?? 'business',
      quotas: PLAN_QUOTAS['free'],
      billing: { ...billing, invite_code: input.invite_code?.trim().toUpperCase() || null },
      country: input.country?.trim().toUpperCase() || 'GB',
      locale: getLocaleForCountry(input.country),
      status: 'active',
      ...(input.created_by_registration
        ? { created_by_registration: input.created_by_registration }
        : {}),
      created_at: new Date(),
      updated_at: new Date(),
    })
  } catch (err) {
    if (isDuplicateKey(err)) return null
    throw err
  }
  return { credits: billing.credits_balance }
}

/** Claims `base`, or `base` plus a random suffix when it is taken. Never joins one. */
export async function claimHouseholdNear(
  db: Db,
  base: string,
  input: Omit<NewHousehold, 'tenant_id'>,
): Promise<{ tenant_id: string; credits: number } | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const tenant_id = attempt === 0 ? base : `${base}-${randomBytes(3).toString('hex')}`
    const claimed = await claimHousehold(db, { ...input, tenant_id })
    if (claimed) return { tenant_id, credits: claimed.credits }
  }
  return null
}

/** Undoes a claim whose owner could not be created. Only ever our own, unused row. */
export async function releaseHousehold(db: Db, tenantId: string): Promise<void> {
  await db
    .collection('tenants')
    .deleteOne({ tenant_id: tenantId })
    .catch(() => {})
}

export async function recordSignupCredits(
  db: Db,
  tenantId: string,
  credits: number,
  inviteBonus: boolean,
): Promise<void> {
  if (credits <= 0) return
  await recordLedgerEntry(db, {
    tenantId,
    type: 'trial_grant',
    amount: credits,
    reference: 'signup',
    reason: `Trial credits granted at signup${inviteBonus ? ' + invite code bonus' : ''}`,
    actor: 'system',
  }).catch(() => {})
}
