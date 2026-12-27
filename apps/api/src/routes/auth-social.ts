/**
 * Social sign-in: Google and GitHub (OAuth 2.0 authorization code).
 *
 * GET /auth/<provider>/login     redirect to the provider's consent screen
 * GET /auth/<provider>/callback  exchange the code, sign in or sign up, redirect to the app
 *
 * Which account an identity maps to is decided in auth/social-login.ts.
 *
 * Environment: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET (shared with connectors),
 * GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, LIFEKEEL_URL, LIFEKEEL_APP_HOSTS.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from 'mongodb'
import crypto from 'node:crypto'
import { AuthService, createLogger } from '@lifekeel/platform'
import { deploymentConfig } from '../config/deployment.js'
import { setSessionCookie } from '../auth/session-cookie.js'
import { signState, verifyState } from '../auth/signing-key.js'
import { resolveSocialUser, type SocialProfile, type SocialProvider } from '../auth/social-login.js'
import { secretMatches } from '../security/secrets.js'

const log = createLogger({ service: 'auth-social', version: '0.0.0' })

const STATE_TTL_MS = 10 * 60 * 1000
/**
 * Ties the OAuth round trip to the browser that started it. Without it a signed
 * state is valid in anyone's browser, so an attacker could send a victim a
 * finished callback link and have them add documents to the attacker's account.
 */
const NONCE_COOKIE = 'lifekeel_oauth_nonce'

interface OAuthState {
  provider?: string
  app_host?: string
  nonce?: string
}

/** The app host a state names, before the state is verified. Only ever picks from a fixed list. */
function peekAppHost(state: string | undefined): string | undefined {
  try {
    const body = state?.split('.')[0]
    if (!body) return undefined
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString()) as OAuthState
    return typeof parsed.app_host === 'string' ? parsed.app_host : undefined
  } catch {
    return undefined
  }
}

async function postForm(url: string, form: Record<string, string>): Promise<string> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(form),
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`OAuth token exchange failed: ${res.status}`)
  const token = ((await res.json()) as { access_token?: unknown }).access_token
  // GitHub answers a bad code with 200 and an error body.
  if (typeof token !== 'string' || !token) throw new Error('OAuth token exchange returned no token')
  return token
}

async function getJson<T>(url: string, accessToken: string): Promise<T> {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`OAuth profile request failed: ${res.status}`)
  return (await res.json()) as T
}

async function googleProfile(accessToken: string): Promise<SocialProfile> {
  const me = await getJson<{ id: string; email: string; name?: string; verified_email?: boolean }>(
    'https://www.googleapis.com/oauth2/v2/userinfo',
    accessToken,
  )
  return {
    provider: 'google',
    external_id: me.id,
    email: me.email,
    emailVerified: me.verified_email === true,
    name: me.name?.trim() || me.email.split('@')[0] || 'Google user',
  }
}

async function githubProfile(accessToken: string): Promise<SocialProfile> {
  const me = await getJson<{
    id: number
    email: string | null
    login: string
    name: string | null
  }>('https://api.github.com/user', accessToken)
  // Always read the address list: it is the only place GitHub says whether an
  // address is verified, including the public one on the profile (KEEL-005).
  const emails = await getJson<Array<{ email: string; primary: boolean; verified: boolean }>>(
    'https://api.github.com/user/emails',
    accessToken,
  ).catch(() => [])
  const email =
    me.email ??
    emails.find((e) => e.primary && e.verified)?.email ??
    `${me.login}@users.noreply.github.com`
  return {
    provider: 'github',
    external_id: String(me.id),
    email,
    emailVerified: emails.some((e) => e.verified && e.email.toLowerCase() === email.toLowerCase()),
    name: me.name?.trim() || me.login,
  }
}

interface ProviderConfig {
  clientId: () => string | undefined
  clientSecret: () => string | undefined
  redirectUri: string
  authorizeUrl: string
  tokenUrl: string
  scope: string
  profile: (accessToken: string) => Promise<SocialProfile>
}

export async function registerSocialAuthRoutes(
  fastify: FastifyInstance,
  auth: AuthService,
  db: Db | null,
): Promise<void> {
  if (!db) {
    log.warn({}, 'Social auth routes not registered: database not available')
    return
  }
  const defaultAppUrl = (process.env['LIFEKEEL_URL'] ?? 'http://localhost:3002').replace(/\/$/, '')
  // The provider always returns to the API's own callback, which then sends
  // the browser on to the app.
  const apiUrl = (process.env['API_BASE_URL'] ?? 'http://localhost:3001').replace(/\/$/, '')

  /**
   * Hosts the app may legitimately live on, one per TLD. The web app passes its
   * own host as ?app_host= at /login and the signed state carries it, so each
   * person returns to the TLD they started on (sessions are per registrable
   * domain). Anything not listed falls back to LIFEKEEL_URL.
   */
  const allowedAppHosts = new Set(
    (process.env['LIFEKEEL_APP_HOSTS'] ?? 'app.lifekeel.co.uk,app.lifekeel.si')
      .split(',')
      .map((h) => h.trim())
      .filter(Boolean),
  )
  const appUrl = (appHost: string | undefined): string =>
    appHost && allowedAppHosts.has(appHost) ? `https://${appHost}` : defaultAppUrl
  const fail = (reply: FastifyReply, error: string, appHost: string | undefined) =>
    reply.redirect(`${appUrl(appHost)}/login?error=${encodeURIComponent(error)}`)

  const providers: Record<SocialProvider, ProviderConfig> = {
    google: {
      clientId: () => process.env['GOOGLE_CLIENT_ID'],
      clientSecret: () => process.env['GOOGLE_CLIENT_SECRET'],
      redirectUri: process.env['GOOGLE_SOCIAL_REDIRECT_URI'] ?? `${apiUrl}/auth/google/callback`,
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      scope: 'openid email profile',
      profile: googleProfile,
    },
    github: {
      clientId: () => process.env['GITHUB_CLIENT_ID'],
      clientSecret: () => process.env['GITHUB_CLIENT_SECRET'],
      redirectUri: process.env['GITHUB_REDIRECT_URI'] ?? `${apiUrl}/auth/github/callback`,
      authorizeUrl: 'https://github.com/login/oauth/authorize',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      scope: 'user:email',
      profile: githubProfile,
    },
  }

  const nonceCookie = {
    path: '/',
    httpOnly: true,
    secure: deploymentConfig.mode === 'cloud' || deploymentConfig.mode === 'accountant',
    // Lax still rides the provider's top-level redirect back to us.
    sameSite: 'lax' as const,
  }

  for (const provider of ['google', 'github'] as const) {
    const config = providers[provider]

    fastify.get<{ Querystring: { app_host?: string; bound?: string } }>(
      `/auth/${provider}/login`,
      async (request, reply) => {
        const clientId = config.clientId()
        if (!clientId)
          return reply.status(500).send({ error: `${provider} sign-in not configured` })

        // The nonce cookie has to be set on the host the provider returns to.
        // When the app reached us on another one (a proxy or an alias), restart
        // there. `bound` allows that once, so a proxy that rewrites Host cannot loop.
        const callback = new URL(config.redirectUri)
        if (request.headers.host !== callback.host && request.query.bound !== '1') {
          const restart = new URL(callback.pathname.replace(/\/callback$/, '/login'), callback)
          if (request.query.app_host) restart.searchParams.set('app_host', request.query.app_host)
          restart.searchParams.set('bound', '1')
          return reply.redirect(restart.toString())
        }

        const nonce = crypto.randomBytes(24).toString('base64url')
        reply.setCookie(NONCE_COOKIE, nonce, { ...nonceCookie, maxAge: STATE_TTL_MS / 1000 })
        const url = new URL(config.authorizeUrl)
        url.search = new URLSearchParams({
          client_id: clientId,
          redirect_uri: config.redirectUri,
          response_type: 'code',
          scope: config.scope,
          state: signState('social-oauth-state', {
            provider,
            exp: Date.now() + STATE_TTL_MS,
            app_host: request.query.app_host,
            nonce,
          }),
        }).toString()
        return reply.redirect(url.toString())
      },
    )

    fastify.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
      `/auth/${provider}/callback`,
      async (request, reply) => {
        const { code, state, error } = request.query
        const peeked = peekAppHost(state)
        if (error) return fail(reply, error, peeked)
        if (!code || !state) return fail(reply, 'missing_oauth_params', peeked)

        let appHost: string | undefined
        try {
          const parsed = verifyState('social-oauth-state', state) as OAuthState
          if (parsed.provider !== provider) return fail(reply, 'invalid_oauth_provider', peeked)
          if (!nonceMatches(request, parsed.nonce)) throw new Error('state from another browser')
          appHost = parsed.app_host
        } catch {
          return fail(reply, 'invalid_oauth_state', peeked)
        }
        reply.clearCookie(NONCE_COOKIE, nonceCookie)

        const clientId = config.clientId()
        const clientSecret = config.clientSecret()
        if (!clientId || !clientSecret)
          return fail(reply, `${provider}_oauth_not_configured`, appHost)

        try {
          const accessToken = await postForm(config.tokenUrl, {
            grant_type: 'authorization_code',
            code,
            redirect_uri: config.redirectUri,
            client_id: clientId,
            client_secret: clientSecret,
          })
          const result = await resolveSocialUser(db, await config.profile(accessToken))
          if (!result.ok) return fail(reply, result.error, appHost)
          const { user } = result
          const claims = {
            sub: user.id,
            tenant_id: user.tenant_id,
            roles: user.roles ?? ['viewer'],
          }

          // MFA gate, same contract as password login: a pending token that only
          // /auth/mfa/verify can exchange. The web callback routes it to code entry.
          if (user.mfa_enabled && user.mfa_secret) {
            const mfaToken = await auth.sign({ ...claims, mfa_pending: true }, '5m')
            return reply.redirect(`${appUrl(appHost)}/auth/callback#mfa_token=${mfaToken}`)
          }

          // There is no "remember me" box here, so it gets the longer duration.
          const token = await auth.sign(claims, '30d')
          // The cookie is the session. The fragment is the fallback for browsers
          // that block it, and is never sent to a server.
          setSessionCookie(reply, token, 30 * 24 * 60 * 60)
          return reply.redirect(
            `${appUrl(appHost)}/auth/callback#token=${token}&tenant=${encodeURIComponent(user.tenant_id)}`,
          )
        } catch (err) {
          log.error({ err, provider }, 'Social sign-in failed')
          return fail(reply, 'oauth_failed', appHost)
        }
      },
    )
  }
}

function nonceMatches(request: FastifyRequest, expected: string | undefined): boolean {
  return secretMatches(request.cookies?.[NONCE_COOKIE], expected)
}
