'use client'

import { createContext, useContext, useState, useEffect, useRef, ReactNode } from 'react'
import type { User, FamilyGroup, FamilyRole, RelationshipLabel } from './auth-types'
import { ROLE_EMOJI } from './auth-types'
import {
  fetchFamilyGroup,
  createFamilyGroup,
  addFamilyGroupMember,
  removeFamilyGroupMember,
  updateFamilyGroupMemberRole,
  updateFamilyGroupMemberDateOfBirth,
  setFamilyGroupMemberEditAccess,
  setFamilyGroupMemberConfirmExempt,
  acceptFamilyInvite as apiAcceptFamilyInvite,
  FamilyGroupRequestError,
  type ApiFamilyGroup,
} from './api'
import { getApiBase } from './env'
import { credFetch } from './http'
import { purgeClientData } from './session-purge'
import { unregisterAllPush } from './push'
import { getAttribution, getLastTouch } from './attribution'
import { turnstileErrorMessage, turnstileHeaders } from './turnstile'
import {
  clearPendingOtp,
  isOtpChallenge,
  readPendingOtp,
  savePendingOtp,
  updatePendingOtp,
  type OtpChallenge,
  type PendingOtp,
} from './otp-pending'
import {
  clearSessionToken,
  dropTokenIfCookieWorks,
  getSessionToken,
  storeSessionToken,
} from '@/lib/session-token'

/** Outcome of signUp: a session, or the email-code step first (§6.4). */
export type SignUpResult = { user: User; otp?: undefined } | { otp: OtpChallenge; user?: undefined }

export interface SignInResult {
  mfaRequired?: boolean
  /** The account's emailed code is next; the challenge is saved for /verify-otp. */
  otpRequired?: boolean
}

interface AuthContextValue {
  user: User | null
  family: FamilyGroup | null
  /** The server family check itself failed — family=null here means
   *  "couldn't look", not "none exists". AppShell must never show
   *  "Create Family Group" on this flag (it reads as account loss). */
  familyLoadFailed: boolean
  isAuthenticated: boolean
  isLoading: boolean
  signUp: (
    name: string,
    email: string,
    password: string,
    ref?: string,
    opts?: { turnstileToken?: string | null; next?: string },
  ) => Promise<SignUpResult>
  /** Resolves with mfaRequired:true when the account has TOTP on — the
   *  login page then calls verifyMfaCode() with the authenticator code —
   *  or otpRequired:true when an emailed code is the second step. */
  signIn: (
    email: string,
    password: string,
    opts?: { turnstileToken?: string | null; rememberMe?: boolean; next?: string },
  ) => Promise<SignInResult>
  /** Email OTP: exchanges the pending challenge plus the code for a session. */
  verifyEmailOtp: (code: string) => Promise<PendingOtp>
  /** Email OTP: a new code in the same chain (same pending token). */
  resendEmailOtp: (turnstileToken: string | null) => Promise<PendingOtp>
  /** Second login step — TOTP or recovery code against the pending token.
   *  OAuth callbacks carry the pending token across a redirect, so the
   *  login page passes it explicitly rather than relying on the ref. */
  verifyMfaCode: (code: string, mfaTokenOverride?: string) => Promise<void>
  /** PRD-123: accept a per-member invite — verifies the token, lands signed in. */
  acceptFamilyInvite: (token: string, password: string) => Promise<{ mfaRequired?: boolean }>
  updateEmail: (email: string) => Promise<User>
  updateProfile: (patch: { name?: string; email?: string }) => Promise<User>
  signInWithProvider: (provider: 'google') => Promise<void>
  signOut: () => void
  /** Resolves to the account's family — the existing one when it already had one. */
  createFamily: (name: string, forUser?: User) => Promise<FamilyGroup | null>
  inviteMember: (
    name: string,
    email: string,
    role: FamilyRole,
    dateOfBirth?: string,
    relationshipLabel?: RelationshipLabel,
  ) => Promise<void>
  removeMember: (id: string) => Promise<void>
  updateMemberRole: (id: string, role: FamilyRole) => Promise<void>
  updateMemberDateOfBirth: (id: string, dateOfBirth: string) => Promise<void>
  /** Organizer only. */
  setMemberEditAccess: (id: string, enabled: boolean) => Promise<void>
  setMemberConfirmExempt: (id: string, exempt: boolean) => Promise<void>
  refresh: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)

const STORAGE_KEY = 'family-auth'

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'family'
  )
}

// Every signup needs a unique workspace slug — the backend rejects a
// collision outright (see apps/api routes/auth-users.ts) rather than
// silently joining an existing tenant, so a random suffix is required,
// not just cosmetic.
function uniqueWorkspaceSlug(seed: string): string {
  return `${slugify(seed)}-${Math.random().toString(36).slice(2, 8)}`
}

// The API's FamilyMember doesn't carry the client-only `emoji` field — the
// client type keeps it (always '' today) for the UI components that expect it.
function toFamilyGroup(api: ApiFamilyGroup): FamilyGroup {
  return {
    id: api.id,
    name: api.name,
    inviteCode: api.inviteCode,
    members: api.members.map((m) => ({ ...m, emoji: '' })),
  }
}

interface ApiUser {
  id: string
  email: string
  name: string
  tenant_id: string
  email_verified?: boolean
}

interface AuthResponse {
  token?: string
  user?: ApiUser
  mfa_required?: boolean
  mfa_token?: string
  otp_required?: boolean
}

/** A refusal the server explained: `code` is its machine-readable error. */
export class AuthRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
    readonly body: Record<string, unknown>,
  ) {
    super(message)
  }
}

async function apiAuthRequest(
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<AuthResponse & Record<string, unknown>> {
  let res: Response
  try {
    res = await credFetch(`${getApiBase()}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  } catch {
    // fetch itself throwing (offline, DNS, CORS) is a browser-level error
    // like "Failed to fetch" — exactly the wrong moment to surface raw
    // technical text to someone trying to get back into the app. Nothing
    // was sent, so there's nothing at risk either way.
    throw new Error(
      "Couldn't reach LifeKeel — check your connection and try again. Nothing was saved.",
    )
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    // A response the server did send but without a specific message is
    // rarer, but still shouldn't read as data loss — distinct wording
    // from the network-failure case above.
    const code = typeof data.error === 'string' ? data.error : undefined
    throw new AuthRequestError(
      turnstileErrorMessage(code) ?? (code || "That didn't go through — try again in a moment."),
      res.status,
      code,
      data,
    )
  }
  return data
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [family, setFamily] = useState<FamilyGroup | null>(null)
  const [familyLoadFailed, setFamilyLoadFailed] = useState(false)
  const [isLoading, setIsLoading] = useState(true)

  useEffect(() => {
    const restore = async () => {
      try {
        const token = getSessionToken()
        // Verify the session against the real API rather than trusting
        // stale local state — an expired/revoked session should sign the
        // user out instead of leaving the app half-authenticated. Cookie-
        // first: credFetch always attaches the httpOnly session cookie;
        // the stored Bearer token is the fallback for browsers that block
        // third-party cookies (the API is cross-site today — see lib/http.ts).
        const res = await credFetch(`${getApiBase()}/auth/me`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        })
        // A token stored by an older build is removed when the cookie works (R21).
        if (res.ok && token) void dropTokenIfCookieWorks(token)
        if (!res.ok) {
          // A rejected session that this device had signed in to must not
          // leave that user's data behind. Anonymous visitors (no prior
          // session) skip the purge — nothing personal to remove.
          const hadSession = Boolean(token || localStorage.getItem(STORAGE_KEY))
          if (res.status === 401 || res.status === 403) {
            if (hadSession) void purgeClientData()
            clearSessionToken()
            localStorage.removeItem(STORAGE_KEY)
            setIsLoading(false)
            return
          }
          // Any other failure (5xx, rate limit, proxy error) is transient,
          // not an auth verdict — treat it like the network-failure catch
          // below and keep the session rather than signing the user out.
          // UAT P9: the channels loop pushed /auth/me over the API's
          // 100/min cap and the resulting 5xx wiped the stored token.
          try {
            const raw = localStorage.getItem(STORAGE_KEY)
            if (raw) {
              const data = JSON.parse(raw)
              setUser(data.user)
              setFamily(data.family)
            }
          } catch {
            // ignore
          }
          setIsLoading(false)
          return
        }
        const me = await res.json()
        const raw = localStorage.getItem(STORAGE_KEY)
        const cached = raw ? JSON.parse(raw) : null
        setUser({
          id: me.user_id,
          name: me.name ?? cached?.user?.name ?? '',
          email: me.email ?? cached?.user?.email ?? '',
          avatar: '',
          country: me.country,
          emailVerified: me.email_verified,
        })

        // The family roster is persisted server-side now — fetch the real
        // one instead of only trusting the local cache, so a login on a
        // fresh session restores the household instead of re-onboarding.
        // The fetch is isolated from the outer try: a failed /family must
        // surface as "couldn't check" (familyLoadFailed), not collapse into
        // "no family" — and it must not discard the fresh /auth/me user by
        // falling into the cache-restore catch below.
        try {
          const apiFamily = await fetchFamilyGroup()
          setFamily(apiFamily ? toFamilyGroup(apiFamily) : (cached?.family ?? null))
          setFamilyLoadFailed(false)
        } catch {
          setFamilyLoadFailed(true)
          setFamily(cached?.family ?? null)
        }
      } catch {
        // Network failure on rehydrate — fall back to cached local state
        // rather than force a logout, since the app is offline-first.
        try {
          const raw = localStorage.getItem(STORAGE_KEY)
          if (raw) {
            const data = JSON.parse(raw)
            setUser(data.user)
            setFamily(data.family)
          }
        } catch {
          // ignore
        }
      }
      setIsLoading(false)
    }
    restore()
  }, [])

  const persist = (u: User | null, f: FamilyGroup | null) => {
    setUser(u)
    setFamily(f)
    // A deliberate write settles the family question one way or the other.
    setFamilyLoadFailed(false)
    try {
      if (u) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ user: u, family: f }))
      } else {
        localStorage.removeItem(STORAGE_KEY)
        clearSessionToken()
      }
    } catch {
      // ignore
    }
  }

  const signUp = async (
    name: string,
    email: string,
    password: string,
    ref?: string,
    opts: { turnstileToken?: string | null; next?: string } = {},
  ): Promise<SignUpResult> => {
    const attribution = getAttribution()
    const lastTouch = getLastTouch()
    const data = await apiAuthRequest(
      '/auth/signup',
      {
        name,
        email,
        password,
        workspace: uniqueWorkspaceSlug(name || email),
        ...(ref ? { ref } : {}),
        ...(attribution ? { attribution } : {}),
        ...(lastTouch ? { last_touch: lastTouch } : {}),
      },
      turnstileHeaders(opts.turnstileToken),
    )
    // Email-OTP signup: no session yet; /verify-otp finishes it.
    if (isOtpChallenge(data)) {
      savePendingOtp({ ...data, purpose: 'signup', ...(opts.next ? { next: opts.next } : {}) })
      return { otp: data }
    }
    const { token, user: apiUser } = data
    // The httpOnly cookie set on the response is the session; the token is
    // still stored as the Bearer fallback for cookie-blocked browsers —
    // see lib/http.ts for when it can go away.
    storeSessionToken(token)
    if (!apiUser) throw new Error('Sign up failed. Please try again.')
    const u: User = {
      id: apiUser.id,
      name: apiUser.name,
      email: apiUser.email,
      avatar: '',
      emailVerified: apiUser.email_verified,
    }
    persist(u, null)
    return { user: u }
  }

  // PUT /auth/profile accepts name and/or email — the backend has
  // supported both since this route was built, but until now the only
  // frontend caller (updateEmail below) only ever sent email, and nothing
  // in the app let a user change their own name at all: the Settings
  // profile row rendered as a tappable button (haptic + press animation)
  // whose onClick did literally nothing.
  const updateProfile = async (patch: { name?: string; email?: string }): Promise<User> => {
    const token = getSessionToken()
    const res = await credFetch(`${getApiBase()}/auth/profile`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(patch),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      throw new Error(data.error || 'Could not update profile.')
    }
    const u: User = {
      id: data.user.id,
      name: data.user.name,
      email: data.user.email,
      avatar: '',
      emailVerified: data.user.email_verified,
    }
    persist(u, family)
    return u
  }

  // KEEL-017 follow-up: links a real email to an already-authenticated
  // account — used when onboarding's recovery-email question is answered
  // by someone who signed up first, whose account therefore already
  // exists and isn't touched by signUp() above.
  const updateEmail = (email: string): Promise<User> => updateProfile({ email })

  // Held only for the seconds between the password check and the code
  // entry — never persisted, so a pending MFA session can't be resumed.
  const mfaTokenRef = useRef<string | null>(null)

  const finishSignIn = async (apiUser: ApiUser) => {
    const u: User = {
      id: apiUser.id,
      name: apiUser.name,
      email: apiUser.email,
      avatar: '',
      emailVerified: apiUser.email_verified,
    }
    // Restore the real family roster on login, same as the mount rehydration
    // path — a returning user who already built a household shouldn't be
    // routed back through family-setup. A failed fetch used to be
    // indistinguishable from "no family yet" (both ended at family=null and
    // AuthGate's "Set up your family" screen, which reads as account loss);
    // now it throws so the login page surfaces a retryable error instead.
    let f: FamilyGroup | null = null
    try {
      const apiFamily = await fetchFamilyGroup()
      f = apiFamily ? toFamilyGroup(apiFamily) : null
    } catch {
      throw new Error(
        "Signed in, but we couldn't load your family. Check your connection and try again.",
      )
    }
    persist(u, f)
  }

  const signIn = async (
    email: string,
    password: string,
    opts: { turnstileToken?: string | null; rememberMe?: boolean; next?: string } = {},
  ): Promise<SignInResult> => {
    const data = await apiAuthRequest(
      '/auth/login',
      { email, password, ...(opts.rememberMe ? { rememberMe: true } : {}) },
      turnstileHeaders(opts.turnstileToken),
    )
    if (isOtpChallenge(data)) {
      // A pending signup that signs in finishes its email check, so the
      // purpose comes from the server's chain, not from this page.
      savePendingOtp({ ...data, purpose: 'login', ...(opts.next ? { next: opts.next } : {}) })
      return { otpRequired: true }
    }
    const { token, user: apiUser, mfa_required, mfa_token } = data
    if (mfa_required) {
      mfaTokenRef.current = mfa_token ?? null
      return { mfaRequired: true }
    }
    storeSessionToken(token)
    if (!apiUser) throw new Error('Sign in failed. Please try again.')
    await finishSignIn(apiUser)
    return {}
  }

  const verifyMfaCode = async (code: string, mfaTokenOverride?: string) => {
    const mfaToken = mfaTokenOverride ?? mfaTokenRef.current
    if (!mfaToken) throw new Error('That sign-in expired — enter your email and password again.')
    const { token, user: apiUser } = await apiAuthRequest('/auth/mfa/verify', {
      mfa_token: mfaToken,
      code,
    })
    mfaTokenRef.current = null
    storeSessionToken(token)
    if (!apiUser) throw new Error('Verification failed. Please try again.')
    await finishSignIn(apiUser)
  }

  const verifyEmailOtp = async (code: string): Promise<PendingOtp> => {
    const pending = readPendingOtp()
    if (!pending) throw new Error('That sign-in expired — start again.')
    const { token, user: apiUser } = await apiAuthRequest('/auth/otp/verify', {
      otp_token: pending.otp_token,
      code,
    })
    clearPendingOtp()
    storeSessionToken(token)
    if (!apiUser) throw new Error('Verification failed. Please try again.')
    await finishSignIn(apiUser)
    return pending
  }

  const resendEmailOtp = async (turnstileToken: string | null): Promise<PendingOtp> => {
    const pending = readPendingOtp()
    if (!pending) throw new Error('That sign-in expired — start again.')
    const data = await apiAuthRequest(
      '/auth/otp/resend',
      { otp_token: pending.otp_token },
      turnstileHeaders(turnstileToken),
    )
    return (
      updatePendingOtp({
        delivery: data['delivery'] as PendingOtp['delivery'],
        code_expires_at: data['code_expires_at'] as string,
        chain_expires_at: data['chain_expires_at'] as string,
        resend_available_at: data['resend_available_at'] as string,
      }) ?? pending
    )
  }

  // Accepting a per-member invite is both account creation/linking AND the
  // first sign-in — the accept route returns a session token, so this mirrors
  // signIn's persist path rather than routing the invitee back through login.
  const acceptFamilyInvite = async (token: string, password: string) => {
    const accepted = await apiAcceptFamilyInvite(token, password)
    if (accepted.mfaToken !== undefined) {
      // Same hand-over as the Google callback: /login?mfa=1 asks for the code.
      sessionStorage.setItem('lifekeel_mfa_pending', accepted.mfaToken)
      return { mfaRequired: true }
    }
    const { token: sessionToken, user: apiUser } = accepted
    storeSessionToken(sessionToken)
    const u: User = {
      id: apiUser.id,
      name: apiUser.name,
      email: apiUser.email,
      avatar: '',
      emailVerified: apiUser.email_verified,
    }
    let f: FamilyGroup | null = null
    try {
      const apiFamily = await fetchFamilyGroup()
      f = apiFamily ? toFamilyGroup(apiFamily) : null
    } catch {
      throw new Error(
        "Invite accepted, but we couldn't load your family. Check your connection and sign in.",
      )
    }
    persist(u, f)
    return {}
  }

  // Google sign-in: redirect to the API's OAuth flow with app=family so the
  // callback redirects back to the LifeKeel app after authentication.
  // app_host carries this app's host through the signed OAuth state so .si
  // users land back on app.lifekeel.si — sessions are per-TLD, so bouncing
  // a .si user to .co.uk would drop them logged-out.
  // Full-page redirect: callers must not navigate after this, or a client-side
  // push races the browser leaving and lands signed-out on an authed route.
  const signInWithProvider = async (provider: 'google') => {
    const host = encodeURIComponent(window.location.host)
    window.location.href = `${getApiBase()}/auth/${provider}/login?app=family&app_host=${host}`
  }

  const signOut = () => {
    // Read before the wipe: the server revokes this exact token (R06), so a
    // copy taken earlier stops working too.
    const tokenToRevoke = getSessionToken()
    // PRD-140: stop this device receiving the signed-out user's alerts. Started
    // first because it reads the session token the wipe below removes, and it
    // needs the session cookie, so the server logout waits for it (at most 3s).
    const pushCleanup = unregisterAllPush().catch(() => {})
    persist(null, null)
    // Also wipe caches, the offline queue and other per-user device data so
    // the next person on a shared device can't read it.
    void purgeClientData()
    // Clear the httpOnly session cookie server-side — fire-and-forget; the
    // local wipe above already signed the user out on this device.
    void Promise.race([pushCleanup, new Promise((r) => setTimeout(r, 3000))]).then(() =>
      credFetch(`${getApiBase()}/auth/logout`, {
        method: 'POST',
        headers: tokenToRevoke ? { Authorization: `Bearer ${tokenToRevoke}` } : {},
      }).catch(() => {}),
    )
  }

  const createFamily = async (name: string, forUser?: User): Promise<FamilyGroup | null> => {
    const owner = forUser ?? user
    if (!owner) return null
    let apiFamily: ApiFamilyGroup | null
    try {
      apiFamily = await createFamilyGroup(name)
    } catch (err) {
      // 409: this account already has a family (another tab, the first-step
      // auto-create, or an earlier visit). Adopt it rather than failing.
      if (!(err instanceof FamilyGroupRequestError && err.status === 409)) throw err
      apiFamily = await fetchFamilyGroup()
      if (!apiFamily) throw err
    }
    const group = toFamilyGroup(apiFamily)
    persist(owner, group)
    return group
  }

  // No local `!family` guard here — the API enforces that a family must
  // exist (404 otherwise). Guarding on local state is unsafe right after
  // createFamily(): setFamily() hasn't re-rendered yet, so a caller that
  // chains inviteMember() immediately after awaiting createFamily() would
  // see a stale null `family` and bail even though the family now exists.
  const inviteMember = async (
    name: string,
    email: string,
    role: FamilyRole,
    dateOfBirth?: string,
    relationshipLabel?: RelationshipLabel,
  ) => {
    // Optimistic: show the pending member immediately; the roster shouldn't
    // wait on the network for an action the user just confirmed.
    const previous = family
    if (family) {
      const optimistic = {
        ...family,
        members: [
          ...family.members,
          {
            id: `pending-${Date.now()}`,
            name,
            email,
            role,
            emoji: ROLE_EMOJI[role],
            status: 'pending' as const,
            joinedAt: new Date().toISOString(),
            ...(dateOfBirth ? { dateOfBirth } : {}),
            ...(relationshipLabel ? { relationshipLabel } : {}),
          },
        ],
      }
      persist(user, optimistic)
    }
    try {
      const apiFamily = await addFamilyGroupMember(
        name,
        email,
        role,
        dateOfBirth,
        relationshipLabel,
      )
      persist(user, toFamilyGroup(apiFamily))
    } catch (err) {
      persist(user, previous)
      throw err
    }
  }

  const removeMember = async (id: string) => {
    const previous = family
    if (family) {
      persist(user, { ...family, members: family.members.filter((m) => m.id !== id) })
    }
    try {
      const apiFamily = await removeFamilyGroupMember(id)
      persist(user, toFamilyGroup(apiFamily))
    } catch (err) {
      persist(user, previous)
      throw err
    }
  }

  const updateMemberRole = async (id: string, role: FamilyRole) => {
    const previous = family
    if (family) {
      persist(user, {
        ...family,
        members: family.members.map((m) =>
          m.id === id ? { ...m, role, emoji: ROLE_EMOJI[role] } : m,
        ),
      })
    }
    try {
      const apiFamily = await updateFamilyGroupMemberRole(id, role)
      persist(user, toFamilyGroup(apiFamily))
    } catch (err) {
      persist(user, previous)
      throw err
    }
  }

  const setMemberEditAccess = async (id: string, enabled: boolean) => {
    const previous = family
    if (family) {
      persist(user, {
        ...family,
        members: family.members.map((m) => (m.id === id ? { ...m, canEdit: enabled } : m)),
      })
    }
    try {
      const apiFamily = await setFamilyGroupMemberEditAccess(id, enabled)
      persist(user, toFamilyGroup(apiFamily))
    } catch (err) {
      persist(user, previous)
      throw err
    }
  }

  const setMemberConfirmExempt = async (id: string, exempt: boolean) => {
    const previous = family
    if (family) {
      persist(user, {
        ...family,
        members: family.members.map((m) => (m.id === id ? { ...m, confirmExempt: exempt } : m)),
      })
    }
    try {
      const apiFamily = await setFamilyGroupMemberConfirmExempt(id, exempt)
      persist(user, toFamilyGroup(apiFamily))
    } catch (err) {
      persist(user, previous)
      throw err
    }
  }

  const updateMemberDateOfBirth = async (id: string, dateOfBirth: string) => {
    const previous = family
    if (family) {
      persist(user, {
        ...family,
        members: family.members.map((m) => (m.id === id ? { ...m, dateOfBirth } : m)),
      })
    }
    try {
      const apiFamily = await updateFamilyGroupMemberDateOfBirth(id, dateOfBirth)
      persist(user, toFamilyGroup(apiFamily))
    } catch (err) {
      persist(user, previous)
      throw err
    }
  }

  const refresh = async () => {
    const token = getSessionToken()
    try {
      const res = await credFetch(`${getApiBase()}/auth/me`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      })
      if (!res.ok) return
      const me = await res.json()
      setUser({
        id: me.user_id,
        name: me.name ?? '',
        email: me.email ?? '',
        avatar: '',
        country: me.country,
      })
      const apiFamily = await fetchFamilyGroup()
      setFamily(apiFamily ? toFamilyGroup(apiFamily) : null)
      setFamilyLoadFailed(false)
    } catch {
      // ignore — keep existing state; a stale familyLoadFailed flag stays
      // so the AppShell retry path keeps working until a check succeeds.
    }
  }

  return (
    <AuthContext.Provider
      value={{
        user,
        family,
        familyLoadFailed,
        isAuthenticated: !!user,
        isLoading,
        signUp,
        signIn,
        verifyMfaCode,
        verifyEmailOtp,
        resendEmailOtp,
        acceptFamilyInvite,
        updateEmail,
        updateProfile,
        signInWithProvider,
        signOut,
        createFamily,
        inviteMember,
        removeMember,
        updateMemberRole,
        updateMemberDateOfBirth,
        setMemberEditAccess,
        setMemberConfirmExempt,
        refresh,
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
