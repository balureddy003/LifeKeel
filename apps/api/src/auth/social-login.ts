/**
 * Decides which LifeKeel account a Google or GitHub identity signs in to, or
 * creates one. One implementation for both providers.
 */
import { randomBytes } from 'node:crypto'
import type { Db } from 'mongodb'
import { getPlatformConfig } from '../operator/platform-config.js'
import { checkInviteCode, consumeInviteCode } from '../invite-codes.js'
import {
  claimHouseholdNear,
  isDuplicateKey,
  recordSignupCredits,
  releaseHousehold,
} from './household.js'
import { INACTIVE_USER_STATUSES } from './liveness.js'

export type SocialProvider = 'google' | 'github'

export interface SocialProfile {
  provider: SocialProvider
  external_id: string
  email: string
  /** The provider's own statement that this person controls `email`. */
  emailVerified: boolean
  name: string
}

export interface SocialUser {
  id: string
  tenant_id: string
  roles?: string[]
  mfa_enabled?: boolean
  mfa_secret?: string
}

/** Codes reach the login page as ?error=<code>. */
export type SocialLoginError =
  | 'email_not_verified'
  | 'email_unconfirmed'
  | 'signups_disabled'
  | 'invite_required'
  | 'account_unavailable'
  | 'oauth_failed'

export type SocialLoginResult =
  { ok: true; user: SocialUser } | { ok: false; error: SocialLoginError }

const PROVIDER_COLOUR: Record<SocialProvider, string> = { google: '#4285F4', github: '#24292e' }

export async function resolveSocialUser(
  db: Db,
  profile: SocialProfile,
): Promise<SocialLoginResult> {
  const users = db.collection('users')
  const email = profile.email.trim().toLowerCase()
  const identity = { external_id: profile.external_id, external_provider: profile.provider }

  // The linked identity wins over the email. One $or query could return either
  // when two different accounts match.
  const linked = await users.findOne(identity)
  const existing = linked ?? (await users.findOne({ email }))
  if (!existing) return createSocialUser(db, profile, email)

  if (existing['status'] === 'suspended' || INACTIVE_USER_STATUSES.has(existing['status']))
    return { ok: false, error: 'account_unavailable' }

  // KEEL-005: joining an account by email alone needs the provider's word that
  // this person controls the address.
  if (!linked && !profile.emailVerified) return { ok: false, error: 'email_not_verified' }

  // The address on this account was never confirmed, so it may be a typo or
  // someone else's registration. Joining would hand one person's family data to
  // another. A password reset goes to the mailbox and settles who owns it.
  const pending = existing['registration_status'] === 'pending'
  if (!linked && existing['email_verified'] === false && !pending)
    return { ok: false, error: 'email_unconfirmed' }

  // A signup that never finished has no session and no data. The person who
  // really owns the address is here now, so the first registrant's password goes.
  const provesEmail = profile.emailVerified && existing['email'] === email
  const finishSignup = pending && provesEmail
  if (pending && !finishSignup) return { ok: false, error: 'email_not_verified' }

  const inviteCode = finishSignup ? existing['registration_invite_code'] : undefined
  if (typeof inviteCode === 'string' && !(await consumeInviteCode(db, inviteCode)).ok)
    return { ok: false, error: 'invite_required' }

  await users.updateOne(
    { _id: existing._id },
    {
      $set: {
        ...identity,
        updated_at: new Date(),
        ...(provesEmail ? { email_verified: true } : {}),
        ...(finishSignup ? { registration_status: 'active', password_hash: '', salt: '' } : {}),
      },
      ...(finishSignup
        ? {
            $unset: {
              registration_version: '',
              registration_invite_code: '',
              email_verification_token_hash: '',
              email_verification_expires: '',
              password_reset_token_hash: '',
              password_reset_expires: '',
            },
          }
        : {}),
    },
  )
  return { ok: true, user: existing as unknown as SocialUser }
}

async function createSocialUser(
  db: Db,
  profile: SocialProfile,
  email: string,
): Promise<SocialLoginResult> {
  // Same gates as password signup.
  if (!(await getPlatformConfig(db)).signups_enabled)
    return { ok: false, error: 'signups_disabled' }
  if (!(await checkInviteCode(db)).ok) return { ok: false, error: 'invite_required' }
  if (!profile.emailVerified) return { ok: false, error: 'email_not_verified' }

  const localPart = email.split('@')[0] ?? ''
  const base =
    localPart
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'family'
  // KEEL-001: a taken id gets a suffix. It never means joining that household.
  const household = await claimHouseholdNear(db, base, { name: profile.name })
  if (!household) return { ok: false, error: 'oauth_failed' }

  const now = new Date()
  const user = {
    id: randomBytes(8).toString('hex'),
    email,
    name: profile.name,
    tenant_id: household.tenant_id,
    password_hash: '',
    salt: '',
    created_at: now,
    updated_at: now,
    avatar_color: PROVIDER_COLOUR[profile.provider],
    roles: ['admin'],
    status: 'active',
    failed_login_attempts: 0,
    external_id: profile.external_id,
    external_provider: profile.provider,
    email_verified: true,
  }
  try {
    await db.collection('users').insertOne(user)
  } catch (err) {
    await releaseHousehold(db, household.tenant_id)
    // A double-click: the other request created the account. Trying again signs in.
    if (isDuplicateKey(err)) return { ok: false, error: 'oauth_failed' }
    throw err
  }
  await recordSignupCredits(db, household.tenant_id, household.credits, false)
  return { ok: true, user }
}
