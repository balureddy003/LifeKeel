/** Signup and account email handling over a real in-memory MongoDB. */
import Fastify, { type FastifyInstance } from 'fastify'
import type { Db } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthService } from '@lifekeel/platform'
import { hashAuthToken, registerAuthUserRoutes } from '../auth-users.js'
import { closeDb, getDb } from '../../db.js'

const PASSWORD = 'correct-horse-battery'
let mongod: MongoMemoryServer
let db: Db
let app: FastifyInstance
let session: { user_id: string; tenant_id: string; roles: string[] } | null = null

beforeAll(async () => {
  mongod = await MongoMemoryServer.create()
  vi.stubEnv('MONGODB_URL', mongod.getUri())
  vi.stubEnv('MONGODB_DB', 'signup-household')
  app = Fastify()
  app.addHook('onRequest', async (request) => {
    if (session) (request as unknown as Record<string, unknown>)['authContext'] = session
  })
  await registerAuthUserRoutes(app, new AuthService('test-secret'))
  await app.ready()
  db = await getDb()
})
afterAll(async () => {
  await app.close()
  await closeDb()
  await mongod.stop()
  vi.unstubAllEnvs()
})
beforeEach(async () => {
  session = null
  for (const c of ['users', 'tenants', 'login_events']) await db.collection(c).deleteMany({})
  await db.collection('tenants').createIndex({ tenant_id: 1 }, { unique: true })
  await db.collection('users').createIndex({ email: 1 }, { unique: true })
})

const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload })
const signup = (email: string, extra: object = {}) =>
  post('/auth/signup', {
    email,
    password: PASSWORD,
    name: 'Sam',
    workspace: 'The Smiths',
    ...extra,
  })

describe('POST /auth/signup', () => {
  it('two people racing for one workspace never share it', async () => {
    const results = await Promise.all([
      signup('a@example.com'),
      signup('b@example.com'),
      signup('c@example.com'),
    ])
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409, 409])
    // The losers used to be left behind as admins of the winner's household.
    expect(await db.collection('users').countDocuments({ tenant_id: 'the-smiths' })).toBe(1)
  })

  it('releases the workspace when the address turns out to be taken', async () => {
    const results = await Promise.all([
      signup('same@example.com', { workspace: 'One' }),
      signup('same@example.com', { workspace: 'Two' }),
    ])
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409])
    expect(await db.collection('tenants').countDocuments({})).toBe(1)
  })

  it('ignores a linked identity in the request body', async () => {
    await signup('a@example.com', { external_id: 'victim-google-id', external_provider: 'google' })
    const user = await db.collection('users').findOne({ email: 'a@example.com' })
    expect(user?.['external_id'] ?? null).toBeNull()
    expect(user?.['external_provider'] ?? null).toBeNull()
  })

  it('stores the address in one form, and signs in with any spelling of it', async () => {
    expect((await signup('  Sam@Example.com ')).statusCode).toBe(201)
    expect(await db.collection('users').countDocuments({ email: 'sam@example.com' })).toBe(1)
    const res = await post('/auth/login', { email: ' SAM@example.com', password: PASSWORD })
    expect(res.statusCode).toBe(200)
  })

  it.each([
    ['/auth/signup', null],
    ['/auth/login', null],
    ['/auth/request-password-reset', null],
    ['/auth/signup', { email: 'a@example.com', password: PASSWORD, name: 'A', country: {} }],
  ])('%s answers a malformed body with a 400', async (url, body) => {
    const res = await app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify(body),
    })
    expect(res.statusCode).toBe(400)
  })
})

describe('login throttle', () => {
  const attempt = (remoteAddress: string, password = 'wrong-password') =>
    app.inject({
      method: 'POST',
      url: '/auth/login',
      remoteAddress,
      payload: { email: 'sam@example.com', password },
    })

  it('one address hammering an account does not lock its owner out elsewhere', async () => {
    await signup('sam@example.com')
    await db.collection('login_events').insertMany(
      Array.from({ length: 60 }, (_, i) => ({
        email: 'sam@example.com',
        ip: '203.0.113.9',
        success: false,
        reason: i < 5 ? 'bad_password' : 'throttled',
        created_at: new Date(),
      })),
    )
    expect((await attempt('203.0.113.9', PASSWORD)).statusCode).toBe(429)
    expect((await attempt('198.51.100.4', PASSWORD)).statusCode).toBe(200)
  })

  it('still stops guessing spread over many addresses', async () => {
    await signup('sam@example.com')
    await db.collection('login_events').insertMany(
      Array.from({ length: 50 }, (_, i) => ({
        email: 'sam@example.com',
        ip: `203.0.113.${i}`,
        success: false,
        reason: 'bad_password',
        created_at: new Date(),
      })),
    )
    expect((await attempt('198.51.100.4', PASSWORD)).statusCode).toBe(429)
  })
})

describe('PUT /auth/profile', () => {
  beforeEach(async () => {
    await signup('sam@example.com')
    const user = await db.collection('users').findOne({ email: 'sam@example.com' })
    session = { user_id: user!['id'], tenant_id: user!['tenant_id'], roles: ['admin'] }
  })
  const save = (payload: object) => app.inject({ method: 'PUT', url: '/auth/profile', payload })

  it('a changed address cancels a reset link already sent to the old one', async () => {
    await db.collection('users').updateOne(
      { id: session!.user_id },
      {
        $set: {
          password_reset_token_hash: hashAuthToken('old-link'),
          password_reset_expires: new Date(Date.now() + 3_600_000),
        },
      },
    )
    expect((await save({ email: 'new@example.com' })).statusCode).toBe(200)
    const res = await post('/auth/reset-password', {
      token: 'old-link',
      new_password: 'attacker-password',
    })
    expect(res.statusCode).toBe(400)
  })

  it('the same address in another case is not a conflict or a change', async () => {
    expect((await save({ name: 'Sam S', email: 'SAM@example.com ' })).statusCode).toBe(200)
    const user = await db.collection('users').findOne({ id: session!.user_id })
    expect(user).toMatchObject({ email: 'sam@example.com', email_verified: true, name: 'Sam S' })
  })

  it("someone else's address is a 409", async () => {
    await signup('taken@example.com', { workspace: 'Other' })
    expect((await save({ email: 'taken@example.com' })).statusCode).toBe(409)
  })
})
