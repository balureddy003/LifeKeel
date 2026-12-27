/**
 * Turns a presented session token into an authenticated context, or a reason
 * it is refused. Used by both branches of the auth hook in server.ts so a
 * public route's optional sign-in and a protected route apply the same bar.
 *
 * Only a token that fails verification is "invalid". A database failure is
 * thrown, not reported as a bad token: the web app signs people out and clears
 * their local data on a 401, so a short outage must not look like one.
 */
import type { Db } from 'mongodb'
import type { AuthService } from '@lifekeel/platform'
import { checkAccountLiveness, type LivenessResult } from './liveness.js'
import { isSessionTokenRevoked } from './session-revocation.js'

type AuthContext = Awaited<ReturnType<AuthService['verify']>>

export type SessionResult =
  | { ok: true; ctx: AuthContext; user: Record<string, unknown> | null }
  | { ok: false; status: 401 | 403; error: string }

const REFUSALS: Record<
  Extract<LivenessResult, { ok: false }>['reason'],
  { status: 401 | 403; error: string }
> = {
  no_such_user: { status: 401, error: 'Invalid token' },
  user_suspended: { status: 401, error: 'User suspended' },
  user_inactive: { status: 401, error: 'Session ended' },
  session_revoked: { status: 401, error: 'Session revoked' },
  registration_pending: { status: 401, error: 'Email verification required' },
  tenant_not_active: { status: 403, error: 'Tenant is not provisioned or active' },
}

export async function authenticateSession(opts: {
  auth: Pick<AuthService, 'verify'>
  db: Db | undefined
  token: string
  /** Local dev has no tenant rows and issues tokens for synthetic users. */
  devMode: boolean
}): Promise<SessionResult> {
  const { auth, db, token, devMode } = opts
  let ctx: AuthContext
  try {
    ctx = await auth.verify(token)
  } catch {
    return { ok: false, status: 401, error: 'Invalid token' }
  }
  // MFA pending tokens are only exchangeable at /auth/mfa/verify.
  if (ctx.mfa_pending) return { ok: false, status: 401, error: 'MFA verification required' }
  if (!db) return { ok: true, ctx, user: null }
  // Logout revokes the exact token server-side (R06).
  if (await isSessionTokenRevoked(db, token))
    return { ok: false, status: 401, error: 'Session ended' }
  const live = await checkAccountLiveness(
    db,
    { tenant_id: ctx.tenant_id, user_id: ctx.user_id },
    {
      ...(ctx.iat !== undefined ? { issuedAtSeconds: ctx.iat } : {}),
      allowMissingUser: Boolean(ctx.demo) || devMode,
      skipTenantCheck: devMode,
    },
  )
  if (!live.ok) return { ok: false, ...REFUSALS[live.reason] }
  return { ok: true, ctx, user: live.user }
}
