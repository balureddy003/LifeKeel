/**
 * Adding a policy someone reviewed, from a document or an email, to the
 * household's list. Both routes confirm the same draft and write the same
 * place, so what counts as a valid policy lives here once.
 */
import { randomUUID } from 'node:crypto'
import type { Db } from 'mongodb'
import { getTenantCollection } from '@lifekeel/platform'
import { markBriefsStale } from '../briefs/briefs.js'
import { MAX_MINOR } from '../routes/family-financial-profile.js'
import type { PolicyType } from '../ocr/profile-mapping.js'
import { isCalendarDate } from '../validation/calendar-date.js'

const POLICY_TYPES: ReadonlySet<string> = new Set<PolicyType>([
  'life',
  'income_protection',
  'health',
  'critical_illness',
  'car',
  'home',
  'travel',
])

export interface ReviewedPolicyBody {
  type?: string
  provider?: string
  coverageAmountMinor?: number
  monthlyPremiumMinor?: number
  renewalDate?: string
  policyNumber?: string
  contactPhone?: string
  contactEmail?: string
  /** PRD-110: the person it belongs to, picked by the user, never guessed. */
  memberId?: string
}

export interface ReviewedPolicy extends Record<string, unknown> {
  type: PolicyType
  provider: string
  coverage_amount_minor: number
  monthly_premium_minor: number
  renewal_date?: string
  policy_number?: string
  contact_phone?: string
  contact_email?: string
  member_id?: string
}

const text = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined

const amount = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_MINOR
    ? value
    : 0

/** Reads the reviewed draft, or says what is wrong with it. */
export function readReviewedPolicy(body: unknown): { policy: ReviewedPolicy } | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>
  if (typeof b['type'] !== 'string' || !POLICY_TYPES.has(b['type']))
    return { error: 'A valid policy type is required' }
  const provider = text(b['provider'], 120)
  if (!provider) return { error: 'A provider name is required' }
  // A date nothing can read would silently never remind anyone.
  if (b['renewalDate'] && !isCalendarDate(b['renewalDate']))
    return { error: 'The renewal date must be a real date (YYYY-MM-DD)' }

  const optional = {
    renewal_date: b['renewalDate'] ? (b['renewalDate'] as string) : undefined,
    policy_number: text(b['policyNumber'], 60),
    contact_phone: text(b['contactPhone'], 40),
    contact_email: text(b['contactEmail'], 254),
    member_id: text(b['memberId'], 60),
  }
  return {
    policy: {
      type: b['type'] as PolicyType,
      provider,
      coverage_amount_minor: amount(b['coverageAmountMinor']),
      monthly_premium_minor: amount(b['monthlyPremiumMinor']),
      ...Object.fromEntries(Object.entries(optional).filter(([, v]) => v !== undefined)),
    },
  }
}

/** The person named on a policy has to be on this family's list. */
export async function policyMemberError(
  db: Db,
  tenantId: string,
  policy: ReviewedPolicy,
): Promise<string | null> {
  if (!policy.member_id) return null
  const family = (await db.collection('family_groups').findOne({ tenant_id: tenantId })) as {
    members?: { id: string }[]
  } | null
  if (!family?.members || family.members.some((m) => m.id === policy.member_id)) return null
  return 'That person is not on the family list'
}

const same = (a: Record<string, unknown>, b: ReviewedPolicy): boolean =>
  (
    [
      'type',
      'provider',
      'coverage_amount_minor',
      'monthly_premium_minor',
      'renewal_date',
      'policy_number',
      'member_id',
    ] as const
  ).every((key) => a[key] === b[key])

/**
 * Adds the policy unless the very same one is already there (a second tap, or
 * the same letter uploaded twice). Moves the profile's version on, so a form
 * opened before this gets a conflict instead of saving the policy away.
 */
export async function addReviewedPolicy(
  db: Db,
  tenantId: string,
  policy: ReviewedPolicy,
): Promise<{ policy: Record<string, unknown>; added: boolean }> {
  const profiles = getTenantCollection<Record<string, unknown>>(
    db,
    'family_financial_profile',
    tenantId,
  )
  const profile = (await profiles.findOne({})) as { policies?: Record<string, unknown>[] } | null
  const existing = profile?.policies?.find((p) => same(p, policy))
  if (existing) return { policy: existing, added: false }

  const stored = { id: `pol_${randomUUID()}`, ...policy }
  await profiles.updateOne(
    {},
    { $push: { policies: stored }, $set: { updated_at: new Date() }, $inc: { version: 1 } },
    { upsert: true },
  )
  // What a brief was worked out from has changed.
  await markBriefsStale(db, tenantId).catch(() => 0)
  return { policy: stored, added: true }
}
