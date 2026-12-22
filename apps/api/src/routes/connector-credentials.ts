/**
 * Connector credential management routes.
 *
 * GET  /connectors/connected              — list connected connectors for tenant
 * POST /connectors/:id/credentials        — save credentials (API key or OAuth tokens)
 * DELETE /connectors/:id/credentials      — disconnect a connector
 * GET  /connectors/:id/credentials/status — check if connected
 * POST /connectors/:id/backfill           — trigger historical backfill (180 days)
 * GET  /connectors/:id/sync/status        — sync state per resource
 *
 * OAuth callback:
 * GET  /connectors/:id/oauth/callback     — receive OAuth code, exchange for tokens
 *                                           → auto-triggers backfill after first connect
 *
 * Security: all routes require JWT auth. tenant_id always from JWT, never from body.
 */

import type { FastifyInstance } from 'fastify'
import type { Db } from 'mongodb'
import crypto from 'node:crypto'
import { ConnectorActionExecutor, connectorRegistry } from '@lifekeel/workflows'
import { createLogger, getTenantCollection } from '@lifekeel/platform'
import { decryptEnveloped, encryptForTenant } from '../crypto/envelope.js'
import { signState, verifyState } from '../auth/signing-key.js'

const log = createLogger({ service: 'connector-credentials', version: '0.0.0' })
import { ConnectorSyncEngine } from '@lifekeel/pipeline'
import type { ConnectorLoader, EventGenerator } from '@lifekeel/pipeline'
import type { Engine } from '@lifekeel/engine'
import { fetchGmailAddress } from '../email/gmail-oauth.js'
import { scanTenantInbox } from '../jobs/email-scan.js'
import { classifyConnectorAction } from '../connectors/action-gate.js'

// KEEL-002: this route accepted any connector id known to the shared,
// multi-vertical connectorRegistry/connectorLoader (30+ connectors,
// including stripe, sendgrid, twilio, linkedin, twitter_x) with no
// allowlist — only a quota count. The family app's UI only ever offers
// email and open banking (confirmed by grep of apps/web/src for connector
// id literals), so any authenticated tenant could otherwise attach a
// stripe/linkedin credential directly against the API and activate real
// execution the next time an insight's action text happened to match
// action-executor.ts's keyword patterns. Matches
// verticals/family/vertical.yaml's optional_connectors list plus what
// apps/web/src actually sends — hand-written rather than read from that
// YAML at runtime, since the loader that used to parse it (VerticalLoader)
// was already removed (see SECURITY.md).
const FAMILY_CONNECTOR_ALLOWLIST = new Set([
  'gmail',
  'email',
  'open-banking',
  'google_drive',
  'dropbox',
  'onedrive',
])

/** Which frontend initiated the OAuth flow — determines where the callback sends the user back. */
type ReturnTarget = 'studio' | 'lifekeel-web' | 'lifekeel-mobile' | 'family' | 'marketing'

function isReturnTarget(value: unknown): value is ReturnTarget {
  return (
    value === 'studio' ||
    value === 'lifekeel-web' ||
    value === 'lifekeel-mobile' ||
    value === 'family' ||
    value === 'marketing'
  )
}

function signOAuthState(payload: Record<string, unknown>): string {
  return signState('connector-oauth-state', payload)
}

/**
 * The state proves LifeKeel issued it and names the user who started the
 * flow. It does not prove the browser finishing the flow is that user —
 * the completion step (POST /connectors/:id/oauth/complete) does (R37).
 */
function verifyOAuthState(state: string): {
  tenantId: string
  userId: string
  connectorId: string
  returnTo: ReturnTarget
  codeVerifier?: string
} {
  const parsed = verifyState('connector-oauth-state', state) as {
    tenantId?: string
    userId?: string
    connectorId?: string
    returnTo?: string
    codeVerifier?: string
  }
  if (!parsed.tenantId || !parsed.userId || !parsed.connectorId)
    throw new Error('OAuth state missing tenant, user or connector')
  return {
    tenantId: parsed.tenantId,
    userId: parsed.userId,
    connectorId: parsed.connectorId,
    returnTo: isReturnTarget(parsed.returnTo) ? parsed.returnTo : 'studio',
    ...(parsed.codeVerifier ? { codeVerifier: parsed.codeVerifier } : {}),
  }
}

/** Token grant parked between the provider callback and the signed-in completion step. */
interface TokenGrant {
  access_token: string
  refresh_token?: string
  expires_in?: number
}

const PENDING_GRANT_TTL_MS = 10 * 60 * 1000

function hashGrantId(id: string): string {
  return crypto.createHash('sha256').update(id).digest('hex')
}

function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url')
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

/**
 * Where the OAuth callback sends the user back to, keyed by which frontend
 * initiated the flow (see `returnTo` in the signed state). Studio remains the
 * default for any state signed without an explicit `app` query param, so
 * existing Studio-initiated flows are unaffected by this generalization.
 */
function frontendRedirect(returnTo: ReturnTarget, params: Record<string, string>): string {
  if (returnTo === 'lifekeel-mobile') {
    // expo-web-browser's openAuthSessionAsync watches for a redirect to the
    // app's registered custom scheme (see apps/lifekeel-mobile/app.config.js's
    // `scheme: 'lifekeel'`) and hands control back to the app with this URL.
    const url = new URL('lifekeel://oauth-callback')
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
    return url.toString()
  }
  if (returnTo === 'family') {
    // The family app's own Connect Email page, not the generic /connectors
    // dashboard Studio and lifekeel-web use — it's the one screen a family
    // member would recognize the result on.
    const url = new URL('/connect/email', process.env['LIFEKEEL_URL'] ?? 'http://localhost:3002')
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
    return url.toString()
  }
  if (returnTo === 'marketing') {
    // Operator marketing composer — X connect returns here so the
    // Channels card can show the connected/error state inline.
    const url = new URL(
      '/operator/marketing',
      process.env['LIFEKEEL_URL'] ?? 'http://localhost:3002',
    )
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
    return url.toString()
  }
  const base =
    returnTo === 'lifekeel-web'
      ? (process.env['LIFEKEEL_URL'] ?? 'http://localhost:3003')
      : (process.env['STUDIO_URL'] ?? 'http://localhost:3000')
  const url = new URL('/connectors', base)
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  return url.toString()
}

/**
 * Best-effort `returnTo` extraction for the provider-error redirect path,
 * which fires before the state is otherwise parsed/verified. Not a trust
 * boundary — `frontendRedirect` only ever picks from the fixed 3-value enum
 * above, so a forged/garbled state can at worst mis-route to the wrong
 * (still trusted) frontend, never to an attacker-controlled URL.
 */
function peekReturnTo(state: string | undefined): ReturnTarget {
  if (!state) return 'studio'
  try {
    const [body] = state.split('.')
    if (!body) return 'studio'
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString()) as { returnTo?: string }
    return isReturnTarget(parsed.returnTo) ? parsed.returnTo : 'studio'
  } catch {
    return 'studio'
  }
}

// Google connectors that can use shared credentials
const GOOGLE_CONNECTORS = [
  'google_calendar',
  'gmail',
  'google_drive',
  'youtube',
  'google_sheets',
  'google_business',
]

// Meta app credentials cover Facebook Login, Instagram Graph, and Threads —
// one Meta app can hold all three products. Threads also accepts its own
// purpose-named pair (Meta originally shipped Threads apps with separate
// credentials; keep that path working).
const META_CONNECTORS = ['facebook_pages', 'instagram_business', 'instagram']

function getGoogleClientId(connectorId: string): string | undefined {
  // Try connector-specific first for backward compatibility
  const specificId = process.env[`LIFEKEEL_${connectorId.toUpperCase()}_CLIENT_ID`]
  if (specificId) return specificId

  // Purpose-named pairs (what .env.example documents for the marketing
  // connect flows).
  if (connectorId === 'twitter_x') return process.env['X_CLIENT_ID']
  if (connectorId === 'linkedin') return process.env['LINKEDIN_CLIENT_ID']
  if (connectorId === 'threads')
    return process.env['THREADS_CLIENT_ID'] ?? process.env['META_CLIENT_ID']
  if (META_CONNECTORS.includes(connectorId)) return process.env['META_CLIENT_ID']

  // Fall back to shared Google credentials for Google services
  if (GOOGLE_CONNECTORS.includes(connectorId)) {
    return process.env['GOOGLE_CLIENT_ID']
  }

  return undefined
}

function getGoogleClientSecret(connectorId: string): string {
  // Try connector-specific first for backward compatibility
  const specificSecret = process.env[`LIFEKEEL_${connectorId.toUpperCase()}_CLIENT_SECRET`]
  if (specificSecret) return specificSecret

  if (connectorId === 'twitter_x') return process.env['X_CLIENT_SECRET'] ?? ''
  if (connectorId === 'linkedin') return process.env['LINKEDIN_CLIENT_SECRET'] ?? ''
  if (connectorId === 'threads')
    return process.env['THREADS_CLIENT_SECRET'] ?? process.env['META_CLIENT_SECRET'] ?? ''
  if (META_CONNECTORS.includes(connectorId)) return process.env['META_CLIENT_SECRET'] ?? ''

  // Fall back to shared Google credentials for Google services
  if (GOOGLE_CONNECTORS.includes(connectorId)) {
    return process.env['GOOGLE_CLIENT_SECRET'] ?? ''
  }

  return ''
}

export function registerConnectorCredentialRoutes(
  fastify: FastifyInstance,
  db: Db,
  connectorLoader?: ConnectorLoader,
  eventGenerator?: EventGenerator,
  engine?: Engine,
): void {
  const executor = new ConnectorActionExecutor(db)
  // Sync engine is optional — only wired when full pipeline deps are available

  const syncEngine =
    connectorLoader && eventGenerator && engine
      ? new ConnectorSyncEngine(db as any, eventGenerator, engine)
      : null

  // GET /connectors/connected — list all connected connectors for tenant
  fastify.get('/connectors/connected', async (req) => {
    const tenantId = req.authContext.tenant_id
    const connected = await executor.listConnected(tenantId)
    return {
      connected: connected.map((c) => ({
        connector_id: c.connector_id,
        auth_type: c.auth_type,
        updated_at: c.updated_at,
        name: connectorRegistry.get(c.connector_id)?.name ?? c.connector_id,
        icon: connectorRegistry.get(c.connector_id)?.icon ?? '🔌',
      })),
    }
  })

  // GET /connectors/:id/credentials/status — is this connector connected?
  fastify.get<{ Params: { id: string } }>('/connectors/:id/credentials/status', async (req) => {
    const tenantId = req.authContext.tenant_id
    const connected = await executor.hasCredentials(tenantId, req.params.id)
    const def = connectorRegistry.get(req.params.id)
    return { connected, connector_id: req.params.id, auth_type: def?.auth ?? 'unknown' }
  })

  // POST /connectors/:id/test — verify stored credentials with one real, read-only request
  fastify.post<{ Params: { id: string } }>('/connectors/:id/test', async (req, reply) => {
    const tenantId = req.authContext.tenant_id
    const actionDef = connectorRegistry.get(req.params.id)
    // `connectorRegistry` (write actions) has no `resources` field — the sync
    // pipeline's YAML-parsed config (via connectorLoader) is what actually
    // declares readable resources, so use that for the real connectivity test.
    const syncDef = connectorLoader?.get(req.params.id)
    if (!actionDef && !syncDef) return reply.status(404).send({ error: 'Connector not found' })

    if (!syncEngine || !syncDef?.resources?.length) {
      // No sync pipeline wired (e.g. write-only action connectors) — fall back
      // to a credentials-exist check rather than claiming a real test ran.
      const name = actionDef?.name ?? syncDef?.name ?? req.params.id
      const connected = await executor.hasCredentials(tenantId, req.params.id)
      return connected
        ? {
            success: true,
            message: `${name} has stored credentials (no readable resources to verify against).`,
          }
        : { success: false, error: 'No credentials stored for this connector yet.' }
    }

    const result = await syncEngine.testConnection(syncDef, tenantId)
    if (!result.success) return { success: false, error: result.message }
    return { success: true, message: result.message }
  })

  // POST /connectors/:id/credentials — save API key or OAuth tokens
  fastify.post<{
    Params: { id: string }
    Body: {
      auth_type: 'oauth2' | 'oauth1a' | 'api_key' | 'basic'
      api_key?: string
      api_key_header?: string
      api_key_prefix?: string
      access_token?: string
      refresh_token?: string
      token_expires_at?: string
      username?: string
      password?: string
      extra?: Record<string, string>
      // OAuth 1.0a
      oauth1_consumer_key?: string
      oauth1_consumer_secret?: string
      oauth1_access_token?: string
      oauth1_token_secret?: string
    }
  }>('/connectors/:id/credentials', async (req, reply) => {
    const tenantId = req.authContext.tenant_id
    const { auth_type, token_expires_at, ...rest } = req.body ?? {}

    if (!FAMILY_CONNECTOR_ALLOWLIST.has(req.params.id)) {
      return reply
        .status(403)
        .send({ error: `Connector '${req.params.id}' is not available in this app` })
    }

    if (!auth_type) return reply.status(400).send({ error: 'auth_type required' })

    // M1: Enforce connectors_max quota — but only for new connections,
    // not re-saving credentials for an already-connected connector.
    const existing = await db.collection('connector_credentials').findOne({
      tenant_id: tenantId,
      connector_id: req.params.id,
    })
    if (!existing) {
      const tenant = await db.collection('tenants').findOne({ tenant_id: tenantId })
      const limit = tenant?.['quotas']?.['connectors_max'] as number | undefined
      if (limit !== undefined && limit !== -1) {
        const count = await db
          .collection('connector_credentials')
          .countDocuments({ tenant_id: tenantId })
        if (count >= limit) {
          return reply.status(429).send({
            error: 'Connector quota exceeded',
            resource: 'connectors_max',
            limit,
            used: count,
            upgrade_url: '/billing/checkout',
          })
        }
      }
    }

    // SECURITY: encrypt sensitive fields at rest before storing in MongoDB
    const cred: Record<string, unknown> = {
      tenant_id: tenantId,
      connector_id: req.params.id,
      auth_type,
    }
    if (rest.api_key) cred['api_key'] = await encryptForTenant(db, tenantId, rest.api_key as string)
    if (rest.access_token)
      cred['access_token'] = await encryptForTenant(db, tenantId, rest.access_token as string)
    if (rest.refresh_token)
      cred['refresh_token'] = await encryptForTenant(db, tenantId, rest.refresh_token as string)
    if (rest.password)
      cred['password'] = await encryptForTenant(db, tenantId, rest.password as string)
    if (rest.username) cred['username'] = rest.username
    if (rest.extra) cred['extra'] = rest.extra
    if (token_expires_at) cred['token_expires_at'] = new Date(token_expires_at)
    if (rest.oauth1_consumer_key)
      cred['oauth1_consumer_key'] = await encryptForTenant(
        db,
        tenantId,
        rest.oauth1_consumer_key as string,
      )
    if (rest.oauth1_consumer_secret)
      cred['oauth1_consumer_secret'] = await encryptForTenant(
        db,
        tenantId,
        rest.oauth1_consumer_secret as string,
      )
    if (rest.oauth1_access_token)
      cred['oauth1_access_token'] = await encryptForTenant(
        db,
        tenantId,
        rest.oauth1_access_token as string,
      )
    if (rest.oauth1_token_secret)
      cred['oauth1_token_secret'] = await encryptForTenant(
        db,
        tenantId,
        rest.oauth1_token_secret as string,
      )
    await executor.saveCredentials(tenantId, cred as Parameters<typeof executor.saveCredentials>[1])

    // ── Validate credentials with a real, read-only request before success ─
    // Catches expired/revoked API keys immediately instead of the user finding
    // out later from failed backfills or silent data staleness.
    if (syncEngine && connectorLoader) {
      const connector = connectorLoader.get(req.params.id)
      // Only test credentials for connectors with readable resources.
      // Action-only connectors (e.g. Slack) have no resources to probe, so a
      // test would falsely fail and we'd delete valid credentials.
      if (connector && connector.resources && connector.resources.length > 0) {
        const testResult = await syncEngine.testConnection(connector, tenantId)
        if (!testResult.success) {
          // Don't leave the refused ones behind: put back what was working
          // before, or nothing when this was the first attempt.
          if (existing) {
            await db
              .collection('connector_credentials')
              .replaceOne({ tenant_id: tenantId, connector_id: req.params.id }, existing, {
                upsert: true,
              })
          } else {
            await executor.deleteCredentials(tenantId, req.params.id)
          }
          return reply.status(422).send({
            error: 'Invalid credentials — the provider rejected the API key.',
            detail: testResult.message,
            code: 'CREDENTIALS_REJECTED',
          })
        }

        // Credentials verified — trigger backfill in background.
        syncEngine
          .backfill(connector, tenantId)
          .then((result) => {
            fastify.log.info(
              { connector_id: req.params.id, tenant_id: tenantId, ...result },
              'Backfill complete',
            )
          })
          .catch((err) => {
            fastify.log.error({ err, connector_id: req.params.id }, 'Backfill failed')
          })
      }
    }

    return { ok: true, connector_id: req.params.id, connected: true }
  })

  // DELETE /connectors/:id/credentials — disconnect
  fastify.delete<{ Params: { id: string } }>('/connectors/:id/credentials', async (req) => {
    const tenantId = req.authContext.tenant_id
    await executor.deleteCredentials(tenantId, req.params.id)
    return { ok: true, disconnected: req.params.id }
  })

  // POST /connectors/:id/actions/:action — execute a real connector action
  // (This is what connector_action workflow nodes call via ConnectorActionExecutor)
  fastify.post<{
    Params: { id: string; action: string }
    Body: Record<string, unknown>
  }>('/connectors/:id/actions/:action', async (req, reply) => {
    const tenantId = req.authContext.tenant_id
    // Read-only route: anything that is not exactly a registry GET action is refused (see connectors/action-gate.ts).
    const actionClass = classifyConnectorAction(req.params.id, req.params.action)
    if (actionClass === 'write') {
      return reply.status(403).send({
        ok: false,
        error: 'action_requires_approval',
        message:
          'This action has external effects and cannot be run directly. It needs an explicit human approval flow.',
      })
    }
    if (actionClass === 'unknown') {
      return reply.status(404).send({ ok: false, error: 'unknown_action' })
    }
    const result = await executor.execute(
      tenantId,
      req.params.id,
      req.params.action,
      req.body ?? {},
    )
    if (!result.ok) {
      return reply.status(result.status || 400).send({ ok: false, error: result.error })
    }
    return { ok: true, status: result.status, ...result.state_updates, body: result.body }
  })

  const pendingGrants = db.collection('oauth_pending_grants')
  void Promise.resolve()
    .then(() =>
      Promise.all([
        pendingGrants.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 }),
        pendingGrants.createIndex({ grant_id_hash: 1 }, { unique: true }),
      ]),
    )
    .catch((err: unknown) => log.error({ err }, 'oauth_pending_grants index creation failed'))

  /** Everything that used to run inside the callback after token exchange.
   *  Returns the query params the frontend shows the result with. */
  async function finishConnect(
    connectorId: string,
    tenantId: string,
    returnTo: ReturnTarget,
    data: TokenGrant,
  ): Promise<Record<string, string>> {
    const clientId = getGoogleClientId(connectorId) ?? ''
    const clientSecret = getGoogleClientSecret(connectorId)
    await executor.saveCredentials(tenantId, {
      tenant_id: tenantId,
      connector_id: connectorId,
      auth_type: 'oauth2',
      access_token: await encryptForTenant(db, tenantId, data.access_token),
      ...(data.refresh_token
        ? { refresh_token: await encryptForTenant(db, tenantId, data.refresh_token) }
        : {}),
      ...(data.expires_in
        ? { token_expires_at: new Date(Date.now() + data.expires_in * 1000) }
        : {}),
      token_type: 'Bearer',
    })
    // A fresh grant clears any earlier dead-refresh-token flag.
    await getTenantCollection<Record<string, unknown>>(
      db,
      'connector_credentials',
      tenantId,
    ).updateOne({ connector_id: connectorId }, { $set: { needs_reauth: false } })

    // X: resolve the account handle once so /marketing/connections can
    // show "X (@handle)" instead of a bare channel name. Best-effort —
    // a failed lookup never fails the connect flow.
    if (connectorId === 'twitter_x') {
      try {
        const meRes = await fetch('https://api.x.com/2/users/me', {
          headers: { Authorization: `Bearer ${data.access_token}` },
        })
        const me = (await meRes.json()) as { data?: { id?: string; username?: string } }
        if (meRes.ok && me.data?.username) {
          await getTenantCollection<Record<string, unknown>>(
            db,
            'connector_credentials',
            tenantId,
          ).updateOne(
            { connector_id: 'twitter_x' },
            {
              $set: {
                'extra.username': me.data.username,
                ...(me.data.id ? { 'extra.user_id': me.data.id } : {}),
              },
            },
          )
          // Mirror the user-context token onto social_connections so the
          // publish path (handlerForConnection) reads the same store Bluesky
          // uses — the connector_credentials row stays the OAuth registry.
          await getTenantCollection<Record<string, unknown>>(
            db,
            'social_connections',
            tenantId,
          ).updateOne(
            { channel: 'x' },
            {
              $set: {
                tenant_id: tenantId,
                channel: 'x',
                handle: me.data.username,
                credentials: {
                  access_token: await encryptForTenant(db, tenantId, data.access_token),
                  ...(data.refresh_token
                    ? {
                        refresh_token: await encryptForTenant(
                          db,
                          tenantId,
                          data.refresh_token as string,
                        ),
                      }
                    : {}),
                },
                status: 'active',
                connected_by: 'oauth',
                updated_at: new Date(),
              },
              $setOnInsert: { created_at: new Date() },
            },
            { upsert: true },
          )
        }
      } catch {
        // display nicety only
      }
    }

    // ── Meta: Facebook Pages + Instagram Business ────────────────────────
    // The OAuth grant returns a short-lived USER token, but page posts and
    // IG media publish under a PAGE token. Exchange the user token for a
    // long-lived one (60d), read /me/accounts, take the first page's
    // non-expiring page token, and store THAT as the credential's
    // access_token — it's what publishing and engagement reads use. A user
    // with no managed page can't publish, so that's a hard error here
    // rather than a dead connection.
    if (
      connectorId === 'facebook_pages' ||
      connectorId === 'instagram_business' ||
      connectorId === 'instagram'
    ) {
      try {
        const exchange = await fetch(
          `https://graph.facebook.com/v19.0/oauth/access_token?grant_type=fb_exchange_token` +
            `&client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}` +
            `&fb_exchange_token=${encodeURIComponent(data.access_token)}`,
        )
        const longLived = (await exchange.json()) as { access_token?: string }
        const userToken = longLived.access_token ?? data.access_token

        const accountsRes = await fetch(
          `https://graph.facebook.com/v19.0/me/accounts?fields=id,name,access_token&access_token=${encodeURIComponent(userToken)}`,
        )
        const accounts = (await accountsRes.json()) as {
          data?: { id: string; name: string; access_token: string }[]
        }
        const page = accounts.data?.[0]
        if (!page?.id || !page.access_token) {
          return { connect: connectorId, error: 'no_facebook_page' }
        }

        const extra: Record<string, string> = { page_id: page.id, page_name: page.name }

        // Instagram Business: the IG account hangs off the page — resolve
        // ig_user_id now so publishing never has to rediscover it.
        if (connectorId !== 'facebook_pages') {
          const igRes = await fetch(
            `https://graph.facebook.com/v19.0/${page.id}?fields=instagram_business_account&access_token=${encodeURIComponent(page.access_token)}`,
          )
          const ig = (await igRes.json()) as { instagram_business_account?: { id?: string } }
          const igId = ig.instagram_business_account?.id
          if (!igId) {
            return {
              connect: connectorId,
              error: 'no_instagram_business_account',
            }
          }
          extra['ig_user_id'] = igId
          try {
            const igUserRes = await fetch(
              `https://graph.facebook.com/v19.0/${igId}?fields=username&access_token=${encodeURIComponent(page.access_token)}`,
            )
            const igUser = (await igUserRes.json()) as { username?: string }
            if (igUser.username) extra['ig_username'] = `@${igUser.username}`
          } catch {
            // display nicety only
          }
        }

        // Page tokens derived from a long-lived user token don't expire —
        // drop the short-lived expiry the generic save just wrote.
        await getTenantCollection<Record<string, unknown>>(
          db,
          'connector_credentials',
          tenantId,
        ).updateOne(
          { connector_id: connectorId },
          {
            $set: {
              access_token: await encryptForTenant(db, tenantId, page.access_token),
              extra,
            },
            $unset: { token_expires_at: '' },
          },
        )
      } catch (err) {
        log.error({ err, connector_id: connectorId }, 'Meta page resolution failed')
        return {
          connect: connectorId,
          error: 'meta_page_resolution_failed',
        }
      }
    }

    // ── Threads ──────────────────────────────────────────────────────────
    // Same Meta umbrella, different token service: exchange the ~1hr user
    // token for a 60-day token, then read /me once for the user id the
    // publish endpoints need. th_refresh_token keeps it alive from there.
    if (connectorId === 'threads') {
      try {
        const longLivedRes = await fetch(
          `https://graph.threads.net/access_token?grant_type=th_exchange_token` +
            `&client_secret=${encodeURIComponent(clientSecret)}&access_token=${encodeURIComponent(data.access_token)}`,
        )
        const longLived = (await longLivedRes.json()) as {
          access_token?: string
          expires_in?: number
        }
        const token = longLived.access_token ?? data.access_token

        const meRes = await fetch(
          `https://graph.threads.net/v1.0/me?fields=id,username&access_token=${encodeURIComponent(token)}`,
        )
        const me = (await meRes.json()) as { id?: string; username?: string }
        if (!me.id) {
          return { connect: 'threads', error: 'threads_me_failed' }
        }
        await getTenantCollection<Record<string, unknown>>(
          db,
          'connector_credentials',
          tenantId,
        ).updateOne(
          { connector_id: 'threads' },
          {
            $set: {
              access_token: await encryptForTenant(db, tenantId, token),
              extra: { user_id: me.id, ...(me.username ? { username: `@${me.username}` } : {}) },
              ...(longLived.expires_in
                ? { token_expires_at: new Date(Date.now() + longLived.expires_in * 1000) }
                : {}),
            },
          },
        )
      } catch (err) {
        log.error({ err }, 'Threads token exchange failed')
        return { connect: 'threads', error: 'threads_exchange_failed' }
      }
    }

    // ── LinkedIn ─────────────────────────────────────────────────────────
    // Publishing needs the author URN; /v2/userinfo gives `sub` under the
    // openid scope. No refresh token — the ~60d token then needs_reauth.
    if (connectorId === 'linkedin') {
      try {
        const meRes = await fetch('https://api.linkedin.com/v2/userinfo', {
          headers: { Authorization: `Bearer ${data.access_token}` },
        })
        const me = (await meRes.json()) as { sub?: string; name?: string }
        if (!me.sub) {
          return {
            connect: 'linkedin',
            error: 'linkedin_userinfo_failed',
          }
        }
        await getTenantCollection<Record<string, unknown>>(
          db,
          'connector_credentials',
          tenantId,
        ).updateOne(
          { connector_id: 'linkedin' },
          {
            $set: {
              extra: {
                author_urn: `urn:li:person:${me.sub}`,
                ...(me.name ? { name: me.name } : {}),
              },
            },
          },
        )
      } catch (err) {
        log.error({ err }, 'LinkedIn userinfo failed')
        return { connect: 'linkedin', error: 'linkedin_userinfo_failed' }
      }
    }

    // ── Family app: mirror into its own connector_id: 'email' shape ─────
    // The family app's inbox scanner (jobs/email-scan.ts) reads IMAP
    // credentials under connector_id 'email', not the platform's own
    // connector_id 'gmail' record saved above — same OAuth grant, two
    // different consumers. IMAP over Gmail supports XOAUTH2 (an access
    // token in place of a password), so this reuses the exact same scan/
    // classify pipeline the manual App-Password flow already goes through
    // instead of adding a second, Gmail-API-specific path.
    if (connectorId === 'gmail' && returnTo === 'family') {
      const emailAddress = await fetchGmailAddress(data.access_token)
      if (!emailAddress) {
        return {
          connect: connectorId,
          error: 'Could not read the connected Gmail address',
        }
      }

      const familyCreds = getTenantCollection<Record<string, unknown>>(
        db,
        'connector_credentials',
        tenantId,
      )
      const existing = (await familyCreds.findOne({ connector_id: 'email' })) as {
        extra?: { refresh_token?: string }
      } | null
      // Google only reissues a refresh_token on the first consent for a
      // given scope — a reconnect often comes back without one, so keep
      // the previously stored one rather than overwriting it with nothing.
      const refreshToken = data.refresh_token
        ? await encryptForTenant(db, tenantId, data.refresh_token)
        : existing?.extra?.refresh_token

      const credentialDoc = {
        tenant_id: tenantId,
        connector_id: 'email',
        auth_type: 'oauth',
        username: emailAddress,
        extra: {
          host: 'imap.gmail.com',
          port: 993,
          use_tls: true,
          provider: 'gmail',
          access_token: await encryptForTenant(db, tenantId, data.access_token),
          ...(refreshToken ? { refresh_token: refreshToken } : {}),
          ...(data.expires_in
            ? { token_expires_at: new Date(Date.now() + data.expires_in * 1000) }
            : {}),
        },
        updated_at: new Date(),
        needs_reauth: false,
      }
      await familyCreds.updateOne(
        { connector_id: 'email' },
        { $set: credentialDoc },
        { upsert: true },
      )

      log.info(
        { tenant_id: tenantId, email: emailAddress },
        'Gmail connected via OAuth for family email connector',
      )

      scanTenantInbox(db, tenantId, credentialDoc as Parameters<typeof scanTenantInbox>[2]).catch(
        (err) => {
          log.error({ err, tenant_id: tenantId }, 'Initial email scan failed (OAuth connect)')
        },
      )

      return { connected: 'email', email: emailAddress }
    }

    // ── Auto-trigger historical backfill in background ──────────────────
    // Run async so the OAuth redirect completes immediately.
    // The backfill will replay up to 180 days of historical data.
    if (syncEngine && connectorLoader) {
      const connector = connectorLoader.get(connectorId)
      if (connector) {
        syncEngine
          .backfill(connector, tenantId)
          .then((result) => {
            fastify.log.info(
              { connector_id: connectorId, tenant_id: tenantId, ...result },
              'Backfill complete',
            )
          })
          .catch((err) => {
            fastify.log.error({ err, connector_id: connectorId }, 'Backfill failed')
          })
      }
    }

    return { connected: connectorId }
  }

  // POST /connectors/:id/oauth/complete — the signed-in app claims the
  // grant the callback parked (R37). Single use; the grant is deleted on
  // first claim whether or not the caller matches.
  fastify.post<{ Params: { id: string }; Body: { grant?: unknown } }>(
    '/connectors/:id/oauth/complete',
    async (req, reply) => {
      const grantId = req.body?.grant
      if (typeof grantId !== 'string' || grantId.length < 16 || grantId.length > 128) {
        return reply.status(400).send({ error: 'grant required' })
      }
      const doc = await pendingGrants.findOneAndDelete({
        grant_id_hash: hashGrantId(grantId),
        connector_id: req.params.id,
        expires_at: { $gt: new Date() },
      })
      if (!doc) {
        return reply.status(404).send({ error: 'This connection link has expired. Start again.' })
      }
      const { tenant_id, user_id } = req.authContext
      if (doc['tenant_id'] !== tenant_id || doc['user_id'] !== user_id) {
        log.warn(
          { connector_id: req.params.id, tenant_id, grant_tenant: doc['tenant_id'] },
          'OAuth grant claimed by a different user — discarded',
        )
        return reply
          .status(403)
          .send({ error: 'This connection was started by a different account. Start again.' })
      }
      const returnTo = isReturnTarget(doc['return_to']) ? doc['return_to'] : 'studio'
      const raw = await decryptEnveloped(db, doc['token'] as string)
      if (!raw) return reply.status(500).send({ error: 'Stored grant unreadable' })
      try {
        const params = await finishConnect(
          req.params.id,
          tenant_id,
          returnTo,
          JSON.parse(raw) as TokenGrant,
        )
        return { params }
      } catch (err) {
        log.error({ err, connector_id: req.params.id }, 'OAuth completion failed')
        return { params: { connect: req.params.id, error: 'connect_failed' } }
      }
    },
  )

  // GET /connectors/:id/oauth/start — redirect to OAuth provider
  fastify.get<{
    Params: { id: string }
    Querystring: { redirect_uri?: string; mode?: string; app?: string }
  }>('/connectors/:id/oauth/start', async (req, reply) => {
    const connDef = connectorRegistry.get(req.params.id)
    if (!connDef) return reply.status(404).send({ error: 'Connector not found' })
    if (connDef.auth !== 'oauth2') {
      return reply.status(400).send({ error: 'Connector does not use OAuth2' })
    }
    // Which frontend to send the user back to once the callback completes —
    // carried through the signed state so the callback (a separate request,
    // possibly minutes later) still knows. Defaults to Studio.
    const returnTo: ReturnTarget = isReturnTarget(req.query.app) ? req.query.app : 'studio'

    // Defense-in-depth follow-up to KEEL-002: the allowlist above only ever
    // gated POST /connectors/:id/credentials — this route could still walk
    // the full OAuth handshake for any of the 30+ registered connectors
    // (twitter_x included) with zero gating. Scoped to `family` only —
    // Studio and the other frontends legitimately use connectors (like
    // twitter_x) this app never offers.
    if (returnTo === 'family' && !FAMILY_CONNECTOR_ALLOWLIST.has(req.params.id)) {
      return reply
        .status(403)
        .send({ error: `Connector '${req.params.id}' is not available in this app` })
    }

    const clientId = getGoogleClientId(req.params.id)
    if (!clientId) {
      const envVar = GOOGLE_CONNECTORS.includes(req.params.id)
        ? 'GOOGLE_CLIENT_ID'
        : `LIFEKEEL_${req.params.id.toUpperCase()}_CLIENT_ID`
      return reply
        .status(400)
        .send({ error: `OAuth client not configured for ${req.params.id}. Set ${envVar} env var.` })
    }

    const tenantId = req.authContext.tenant_id
    const redirectUri =
      req.query.redirect_uri ??
      `${process.env['API_BASE_URL'] ?? 'http://localhost:3001'}/connectors/${req.params.id}/oauth/callback`

    // Signed state binds the provider callback to this tenant+connector.
    const pkce = createPkcePair()
    const state = signOAuthState({
      tenantId,
      userId: req.authContext.user_id,
      connectorId: req.params.id,
      returnTo,
      codeVerifier: pkce.verifier,
      exp: Date.now() + 10 * 60 * 1000,
    })

    // Connector-specific OAuth URLs
    const authUrls: Record<string, string> = {
      xero: `https://login.xero.com/identity/connect/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=openid+profile+email+accounting.transactions+accounting.contacts&state=${state}`,
      hubspot: `https://app.hubspot.com/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=contacts+crm.objects.contacts.write&state=${state}`,
      google_calendar: `https://accounts.google.com/o/oauth2/v2/auth?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=https://www.googleapis.com/auth/calendar&access_type=offline&state=${state}`,
      // prompt=consent (same as google_drive below) — without it, Google only
      // issues a refresh_token on the very first authorization for a given
      // account+scope; any reconnect after that returns none, silently
      // breaking token refresh once the access token expires (~1hr). Found
      // by testing the family app's Gmail connector end to end: a reconnect
      // came back with no refresh_token at all.
      //
      // gmail.readonly only (R38). The family inbox scan reads through the
      // Gmail REST API (email/gmail-api.ts), so neither the full-mailbox
      // https://mail.google.com/ scope IMAP needed nor gmail.send is requested.
      gmail: `https://accounts.google.com/o/oauth2/v2/auth?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=https://www.googleapis.com/auth/gmail.readonly&access_type=offline&prompt=consent&state=${state}`,
      shopify: `https://{shop}.myshopify.com/admin/oauth/authorize?client_id=${clientId}&scope=read_orders,write_orders&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`,
      // Cloud storage
      google_drive: `https://accounts.google.com/o/oauth2/v2/auth?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=https://www.googleapis.com/auth/drive.readonly+https://www.googleapis.com/auth/drive.metadata.readonly&access_type=offline&prompt=consent&state=${state}`,
      onedrive: `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=Files.Read+offline_access&state=${state}`,
      dropbox: `https://www.dropbox.com/oauth2/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&token_access_type=offline&state=${state}`,
      twitter_x: `https://x.com/i/oauth2/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent('tweet.read tweet.write users.read offline.access')}&state=${state}&code_challenge=${pkce.challenge}&code_challenge_method=S256`,
      // Social media — scopes request what publishing actually needs:
      // pages_show_list alone lets the callback read the page list but every
      // post attempt would 403 (pages_manage_posts). instagram_content_publish
      // drives the media container→publish flow; pages_read_engagement backs
      // the hourly metrics poll.
      facebook_pages: `https://www.facebook.com/v19.0/dialog/oauth?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent('pages_show_list,pages_manage_posts,pages_read_engagement')}&response_type=code&state=${state}`,
      instagram_business: `https://www.facebook.com/v19.0/dialog/oauth?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent('pages_show_list,instagram_basic,instagram_content_publish')}&response_type=code&state=${state}`,
      instagram: `https://www.facebook.com/v19.0/dialog/oauth?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent('pages_show_list,instagram_basic,instagram_content_publish')}&response_type=code&state=${state}`,
      threads: `https://threads.net/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent('threads_basic,threads_content_publish')}&response_type=code&state=${state}`,
      linkedin: `https://www.linkedin.com/oauth/v2/authorization?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent('openid profile w_member_social')}&state=${state}`,
      youtube: `https://accounts.google.com/o/oauth2/v2/auth?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${encodeURIComponent('https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube')}&access_type=offline&state=${state}`,
    }

    // Add token exchange URLs for cloud storage
    // Merge into TOKEN_URLS used in callback (via closure reference — handled below)

    const authUrl = authUrls[req.params.id]
    if (!authUrl) {
      return reply.status(400).send({ error: `OAuth flow not configured for ${req.params.id}` })
    }

    if (req.query.mode === 'json' || req.headers.accept?.includes('application/json')) {
      return { auth_url: authUrl, connector_id: req.params.id }
    }

    return reply.redirect(authUrl)
  })

  // GET /connectors/:id/oauth/callback — exchange code for tokens
  fastify.get<{
    Params: { id: string }
    Querystring: {
      code?: string
      state: string
      error?: string
      error_description?: string
    }
  }>('/connectors/:id/oauth/callback', async (req, reply) => {
    if (req.query.error) {
      return reply.redirect(
        frontendRedirect(peekReturnTo(req.query.state), {
          connect: req.params.id,
          error: req.query.error,
          ...(req.query.error_description ? { detail: req.query.error_description } : {}),
        }),
      )
    }

    let tenantId: string
    let userId: string
    let returnTo: ReturnTarget
    let codeVerifier: string | undefined
    try {
      const stateData = verifyOAuthState(req.query.state)
      if (stateData.connectorId !== req.params.id) {
        return reply.redirect(
          frontendRedirect(stateData.returnTo, {
            connect: req.params.id,
            error: 'oauth_state_connector_mismatch',
          }),
        )
      }
      tenantId = stateData.tenantId
      userId = stateData.userId
      returnTo = stateData.returnTo
      codeVerifier = stateData.codeVerifier
    } catch {
      return reply.redirect(
        frontendRedirect(peekReturnTo(req.query.state), {
          connect: req.params.id,
          error: 'invalid_oauth_state',
        }),
      )
    }

    // Defense-in-depth mirror of the same check on oauth/start — a
    // correctly gated /start should make this unreachable going forward,
    // but a signed state from before this fix deploys stays valid for up
    // to its 10-minute expiry, so this closes that window too.
    if (returnTo === 'family' && !FAMILY_CONNECTOR_ALLOWLIST.has(req.params.id)) {
      return reply.redirect(
        frontendRedirect(returnTo, { connect: req.params.id, error: 'connector_not_available' }),
      )
    }

    const clientId = getGoogleClientId(req.params.id) ?? ''
    const clientSecret = getGoogleClientSecret(req.params.id)
    const redirectUri = `${process.env['API_BASE_URL'] ?? 'http://localhost:3001'}/connectors/${req.params.id}/oauth/callback`

    // Token exchange endpoints
    const tokenUrls: Record<string, string> = {
      xero: 'https://identity.xero.com/connect/token',
      hubspot: 'https://api.hubapi.com/oauth/v1/token',
      google_calendar: 'https://oauth2.googleapis.com/token',
      gmail: 'https://oauth2.googleapis.com/token',
      google_drive: 'https://oauth2.googleapis.com/token',
      onedrive: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      dropbox: 'https://api.dropboxapi.com/oauth2/token',
      twitter_x: 'https://api.x.com/2/oauth2/token',
      stripe: '', // Stripe uses API keys, not OAuth code flow
      // Social media
      facebook_pages: 'https://graph.facebook.com/v19.0/oauth/access_token',
      instagram_business: 'https://graph.facebook.com/v19.0/oauth/access_token',
      instagram: 'https://graph.facebook.com/v19.0/oauth/access_token',
      threads: 'https://graph.threads.net/oauth/access_token',
      linkedin: 'https://www.linkedin.com/oauth/v2/accessToken',
      youtube: 'https://oauth2.googleapis.com/token',
    }

    const tokenUrl = tokenUrls[req.params.id]
    if (!tokenUrl) {
      return reply.redirect(
        frontendRedirect(returnTo, { connect: req.params.id, error: 'oauth_not_configured' }),
      )
    }

    if (!req.query.code) {
      return reply.redirect(
        frontendRedirect(returnTo, { connect: req.params.id, error: 'missing_code' }),
      )
    }

    try {
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code: req.query.code,
        redirect_uri: redirectUri,
        client_id: clientId,
      })
      if (req.params.id === 'twitter_x' && codeVerifier) body.set('code_verifier', codeVerifier)

      const headers: Record<string, string> = {
        'Content-Type': 'application/x-www-form-urlencoded',
      }
      if (req.params.id === 'twitter_x' && clientSecret) {
        headers['Authorization'] =
          `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`
      } else if (clientSecret) {
        body.set('client_secret', clientSecret)
      }

      const res = await fetch(tokenUrl, {
        method: 'POST',
        headers,
        body: body.toString(),
      })

      const data = (await res.json()) as {
        access_token: string
        refresh_token?: string
        expires_in?: number
        error?:
          | string
          | {
              message?: string
              type?: string
              code?: number
            }
        error_description?: string
      }

      if (!res.ok || data.error) {
        // Handle both flat error structure and nested error object (Facebook style)
        const errorMessage =
          typeof data.error === 'object'
            ? data.error.message || data.error_description || 'token_exchange_failed'
            : data.error_description || data.error || 'token_exchange_failed'
        log.error(
          { connector_id: req.params.id, status: res.status, data },
          'OAuth token exchange failed',
        )
        return reply.redirect(
          frontendRedirect(returnTo, { connect: req.params.id, error: errorMessage }),
        )
      }

      // Park the grant instead of saving it (R37). Only the signed-in user
      // who started the flow can claim it, so a victim tricked into
      // completing someone else's authorization link never attaches their
      // account to that person's household.
      const grantId = crypto.randomBytes(24).toString('base64url')
      const grant: TokenGrant = {
        access_token: data.access_token,
        ...(data.refresh_token ? { refresh_token: data.refresh_token } : {}),
        ...(data.expires_in ? { expires_in: data.expires_in } : {}),
      }
      await pendingGrants.insertOne({
        grant_id_hash: hashGrantId(grantId),
        tenant_id: tenantId,
        user_id: userId,
        connector_id: req.params.id,
        return_to: returnTo,
        token: await encryptForTenant(db, tenantId, JSON.stringify(grant)),
        created_at: new Date(),
        expires_at: new Date(Date.now() + PENDING_GRANT_TTL_MS),
      })
      return reply.redirect(
        frontendRedirect(returnTo, { connect: req.params.id, complete: grantId }),
      )
    } catch (err) {
      return reply.redirect(
        frontendRedirect(returnTo, { connect: req.params.id, error: String(err) }),
      )
    }
  })

  // POST /connectors/:id/backfill — manually trigger (or re-trigger) historical backfill
  fastify.post<{ Params: { id: string } }>('/connectors/:id/backfill', async (req, reply) => {
    const tenantId = req.authContext.tenant_id
    if (!syncEngine || !connectorLoader) {
      return reply.status(503).send({ error: 'Sync engine not available' })
    }
    const connector = connectorLoader.get(req.params.id)
    if (!connector) return reply.status(404).send({ error: 'Connector not found' })
    const connected = await executor.hasCredentials(tenantId, req.params.id)
    if (!connected) return reply.status(400).send({ error: 'Connector not connected' })

    // Fire and forget — returns immediately, runs in background
    syncEngine
      .backfill(connector, tenantId)
      .then((r) => fastify.log.info({ ...r }, 'Manual backfill complete'))
      .catch((err) => fastify.log.error({ err }, 'Manual backfill failed'))

    return reply.status(202).send({
      status: 'backfill_started',
      connector_id: req.params.id,
      lookback_days: 180,
      message: 'Backfill running in background. Check /connectors/:id/sync/status for progress.',
    })
  })

  // GET /connectors/:id/sync/status — sync state per resource
  fastify.get<{ Params: { id: string } }>('/connectors/:id/sync/status', async (req) => {
    const tenantId = req.authContext.tenant_id
    const stateCol = db.collection('connector_sync_state')
    const states = await stateCol
      .find({
        tenant_id: tenantId,
        connector_id: req.params.id,
      })
      .toArray()
    return {
      connector_id: req.params.id,

      resources: (states as any[]).map((s) => ({
        resource: s.resource as string,
        last_synced_at: s.last_synced_at as Date | null,
        backfill_complete: s.backfill_complete as boolean,
        total_records_synced: s.total_records_synced as number,
        last_error: (s.last_error ?? null) as {
          status: number
          status_text: string
          at: Date
        } | null,
      })),
    }
  })

  // GET /memory/:workflowId — list agent memory entries for a workflow
  fastify.get<{ Params: { workflowId: string } }>('/memory/:workflowId', async (req) => {
    const tenantId = req.authContext.tenant_id
    const col = db.collection('agent_memory')
    const entries = await col
      .find({ tenant_id: tenantId, workflow_id: req.params.workflowId })
      .sort({ created_at: -1 })
      .limit(50)
      .toArray()
    return { entries, total: entries.length }
  })

  // DELETE /memory/:workflowId/:key — forget a specific memory
  fastify.delete<{ Params: { workflowId: string; key: string } }>(
    '/memory/:workflowId/:key',
    async (req) => {
      const tenantId = req.authContext.tenant_id
      const col = db.collection('agent_memory')
      await col.deleteOne({
        tenant_id: tenantId,
        workflow_id: req.params.workflowId,
        key: req.params.key,
      })
      return { ok: true }
    },
  )
}
