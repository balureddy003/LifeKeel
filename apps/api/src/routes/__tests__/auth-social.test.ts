/**
 * Google and GitHub sign-in, over a real in-memory MongoDB so the unique
 * indexes that decide races are the real ones.
 *
 * KEEL-001: a new social account must never be admitted to a household that
 * already holds the id its email suggests.
 * KEEL-005: joining an existing account by email alone needs the provider to
 * say the address is verified.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { MongoClient, type Db } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthService } from '@lifekeel/platform'
import { registerSocialAuthRoutes } from '../auth-social.js'
import { invalidatePlatformConfigCache } from '../../operator/platform-config.js'

const auth = new AuthService('test-secret')
type Provider = 'google' | 'github'

let mongod: MongoMemoryServer
let client: MongoClient
let db: Db
let app: FastifyInstance
let verified: boolean
let email: string

const IDENTITY = { google: 'google-1', github: '99' } as const

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status })
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create()
  client = new MongoClient(mongod.getUri())
  await client.connect()
  db = client.db('auth-social')
})
afterAll(async () => {
  await client.close()
  await mongod.stop()
})

beforeEach(async () => {
  vi.stubEnv('JWT_SECRET', 'test-secret')
  vi.stubEnv('GOOGLE_CLIENT_ID', 'g-client')
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'g-secret')
  vi.stubEnv('GITHUB_CLIENT_ID', 'gh-client')
  vi.stubEnv('GITHUB_CLIENT_SECRET', 'gh-secret')
  vi.stubEnv('API_BASE_URL', 'http://localhost:3001')
  verified = true
  email = 'sarah@example.com'
  await db.dropDatabase()
  await db.collection('tenants').createIndex({ tenant_id: 1 }, { unique: true })
  await db.collection('users').createIndex({ email: 1 }, { unique: true })
  invalidatePlatformConfigCache()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.endsWith('/token') || url.endsWith('/access_token'))
        return json({ access_token: 't' })
      if (url.includes('googleapis.com'))
        return json({ id: IDENTITY.google, email, name: 'Sarah', verified_email: verified })
      if (url.endsWith('/user/emails')) return json([{ email, primary: true, verified }])
      if (url.endsWith('/user')) return json({ id: 99, email, login: 'sarah', name: 'Sarah' })
      throw new Error(`unexpected fetch: ${url}`)
    }),
  )
  app = Fastify()
  await app.register(cookie)
  await registerSocialAuthRoutes(app, auth, db)
})
afterEach(async () => {
  await app.close()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

/** The first leg: returns the state the provider would echo and the browser's cookie. */
async function start(provider: Provider) {
  const res = await app.inject({
    method: 'GET',
    url: `/auth/${provider}/login?app_host=app.lifekeel.si`,
    headers: { host: 'localhost:3001' },
  })
  expect(res.statusCode).toBe(302)
  const state = new URL(res.headers.location as string).searchParams.get('state')!
  const nonce = res.cookies.find((c) => c.name === 'lifekeel_oauth_nonce')!
  return { state, nonce }
}

async function signIn(provider: Provider = 'google') {
  const { state, nonce } = await start(provider)
  const res = await app.inject({
    method: 'GET',
    url: `/auth/${provider}/callback?code=c&state=${encodeURIComponent(state)}`,
    cookies: { lifekeel_oauth_nonce: nonce.value },
  })
  const location = new URL(res.headers.location as string)
  const fragment = new URLSearchParams(location.hash.slice(1))
  return {
    location,
    error: location.searchParams.get('error'),
    token: fragment.get('token'),
    mfaToken: fragment.get('mfa_token'),
  }
}

const users = () => db.collection('users')
const addUser = (doc: Record<string, unknown>) =>
  users().insertOne({ id: 'u-existing', tenant_id: 't-existing', roles: ['admin'], email, ...doc })

describe.each(['google', 'github'] as const)('%s: new account', (provider) => {
  it('creates a household with the same fields as password signup', async () => {
    const { token, location } = await signIn(provider)
    expect(location.origin).toBe('https://app.lifekeel.si')
    const ctx = await auth.verify(token!)
    expect(ctx.tenant_id).toBe('sarah')
    const tenant = await db.collection('tenants').findOne({ tenant_id: 'sarah' })
    expect(tenant).toMatchObject({ plan: 'free', status: 'active', country: 'GB' })
    // Without a billing block the credit gate and trial expiry never applied.
    expect(tenant?.['billing']).toMatchObject({ credits_balance: 10 })
  })

  it('never joins a household that already holds the id', async () => {
    await db.collection('tenants').insertOne({ tenant_id: 'sarah', status: 'active' })
    const { token } = await signIn(provider)
    const ctx = await auth.verify(token!)
    expect(ctx.tenant_id).toMatch(/^sarah-[0-9a-f]{6}$/)
    expect(await users().countDocuments({ tenant_id: 'sarah' })).toBe(0)
  })

  it('is refused when the provider has not verified the address', async () => {
    verified = false
    expect((await signIn(provider)).error).toBe('email_not_verified')
    expect(await users().countDocuments({})).toBe(0)
    expect(await db.collection('tenants').countDocuments({})).toBe(0)
  })

  it('is refused while signups are closed, or when an invite is required', async () => {
    vi.stubEnv('INVITE_CODE_REQUIRED', 'true')
    expect((await signIn(provider)).error).toBe('invite_required')
    await db.collection('platform_config').insertOne({ key: 'global', signups_enabled: false })
    invalidatePlatformConfigCache()
    expect((await signIn(provider)).error).toBe('signups_disabled')
    expect(await users().countDocuments({})).toBe(0)
  })
})

describe.each(['google', 'github'] as const)('%s: existing account', (provider) => {
  it('links by a verified email', async () => {
    await addUser({ email_verified: true })
    const { token } = await signIn(provider)
    expect((await auth.verify(token!)).user_id).toBe('u-existing')
    expect(await users().findOne({ id: 'u-existing' })).toMatchObject({
      external_id: IDENTITY[provider],
      external_provider: provider,
    })
  })

  it('does not link by an unverified email', async () => {
    verified = false
    await addUser({ email_verified: true })
    expect((await signIn(provider)).error).toBe('email_not_verified')
    expect((await users().findOne({ id: 'u-existing' }))?.['external_id']).toBeUndefined()
  })

  it('signs in an already linked identity whatever the email says', async () => {
    verified = false
    await addUser({
      email: 'other@example.com',
      external_id: IDENTITY[provider],
      external_provider: provider,
    })
    expect((await auth.verify((await signIn(provider)).token!)).user_id).toBe('u-existing')
  })
})

describe('which account wins', () => {
  it('prefers the linked identity over another account with the same email', async () => {
    await addUser({ email_verified: true })
    await users().insertOne({
      id: 'u-linked',
      tenant_id: 't-linked',
      roles: ['admin'],
      email: 'old@example.com',
      external_id: IDENTITY.google,
      external_provider: 'google',
    })
    expect((await auth.verify((await signIn()).token!)).user_id).toBe('u-linked')
  })

  it('does not join an active account whose address was never confirmed', async () => {
    // It may be a typo. Joining would show this person someone else's family.
    await addUser({ email_verified: false, password_hash: 'h', salt: 's' })
    expect((await signIn()).error).toBe('email_unconfirmed')
    expect(await users().findOne({ id: 'u-existing' })).toMatchObject({ password_hash: 'h' })
  })

  it('finishes an unverified signup and drops the password someone else may have set', async () => {
    await addUser({
      email_verified: false,
      registration_status: 'pending',
      registration_version: 'v1',
      password_hash: 'attacker',
      salt: 's',
    })
    expect((await signIn()).token).toBeTruthy()
    const after = await users().findOne({ id: 'u-existing' })
    expect(after).toMatchObject({
      registration_status: 'active',
      email_verified: true,
      password_hash: '',
    })
    expect(after?.['registration_version']).toBeUndefined()
  })

  it.each(['suspended', 'removed', 'erased'])('refuses a %s account', async (status) => {
    await addUser({ email_verified: true, status })
    const res = await signIn()
    expect(res.error).toBe('account_unavailable')
    expect(res.token).toBeNull()
  })

  it.each(['google', 'github'] as const)('%s asks for the second factor', async (provider) => {
    await addUser({ email_verified: true, mfa_enabled: true, mfa_secret: 'x' })
    const res = await signIn(provider)
    expect(res.token).toBeNull()
    expect((await auth.verify(res.mfaToken!)).mfa_pending).toBe(true)
  })
})

describe('the round trip belongs to one browser', () => {
  it('refuses a callback without the cookie the login leg set', async () => {
    const { state } = await start('google')
    const res = await app.inject({
      method: 'GET',
      url: `/auth/google/callback?code=c&state=${encodeURIComponent(state)}`,
    })
    expect(res.headers.location).toContain('error=invalid_oauth_state')
    expect(await users().countDocuments({})).toBe(0)
  })

  it('refuses a state issued for the other provider', async () => {
    const { state, nonce } = await start('github')
    const res = await app.inject({
      method: 'GET',
      url: `/auth/google/callback?code=c&state=${encodeURIComponent(state)}`,
      cookies: { lifekeel_oauth_nonce: nonce.value },
    })
    expect(res.headers.location).toContain('error=invalid_oauth_provider')
  })

  it('restarts on the callback host once when reached through another one', async () => {
    const via = (url: string) =>
      app.inject({ method: 'GET', url, headers: { host: 'proxy.example' } })
    const first = await via('/auth/google/login?app_host=app.lifekeel.si')
    expect(first.headers.location).toBe(
      'http://localhost:3001/auth/google/login?app_host=app.lifekeel.si&bound=1',
    )
    const second = await via('/auth/google/login?bound=1')
    expect(second.headers.location).toContain('https://accounts.google.com/')
  })

  it('sends an unlisted app host to the default app', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/auth/google/callback?error=${encodeURIComponent('a&b')}&state=${Buffer.from(
        JSON.stringify({ app_host: 'evil.example' }),
      ).toString('base64url')}.x`,
    })
    expect(res.headers.location).toBe('http://localhost:3002/login?error=a%26b')
  })
})
