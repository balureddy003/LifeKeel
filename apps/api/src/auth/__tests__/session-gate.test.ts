import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MongoClient, type Db } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { AuthService } from '@lifekeel/platform'
import { authenticateSession } from '../session-gate.js'
import { revokeSessionToken } from '../session-revocation.js'

let mongod: MongoMemoryServer
let client: MongoClient
let db: Db
const auth = new AuthService('session-gate-test-secret-0123456789')

const token = () => auth.sign({ sub: 'u1', tenant_id: 't1', roles: ['admin'] })
const gate = (t: string, database: Db = db) =>
  authenticateSession({ auth, db: database, token: t, devMode: false })

beforeAll(async () => {
  mongod = await MongoMemoryServer.create()
  client = new MongoClient(mongod.getUri())
  await client.connect()
  db = client.db('session-gate')
})
afterAll(async () => {
  await client.close()
  await mongod.stop()
})
beforeEach(async () => {
  await db.dropDatabase()
  await db.collection('users').insertOne({ id: 'u1', tenant_id: 't1', status: 'active' })
  await db.collection('tenants').insertOne({ tenant_id: 't1', status: 'active' })
})

describe('authenticateSession', () => {
  it.each(['active', 'trial', 'past_due'])('lets a %s household in', async (status) => {
    // past_due starts a grace period. Refusing it locked the whole family out,
    // billing page included, on the first failed card payment.
    await db.collection('tenants').updateOne({ tenant_id: 't1' }, { $set: { status } })
    expect((await gate(await token())).ok).toBe(true)
  })

  it.each(['suspended', 'deleted'])('refuses a %s household with a 403', async (status) => {
    await db.collection('tenants').updateOne({ tenant_id: 't1' }, { $set: { status } })
    expect(await gate(await token())).toMatchObject({ ok: false, status: 403 })
  })

  it('refuses a token that does not verify', async () => {
    expect(await gate('not-a-token')).toMatchObject({ ok: false, status: 401 })
  })

  it('throws on a database failure instead of calling the token invalid', async () => {
    const broken = {
      collection: () => ({
        findOne: async () => {
          throw new Error('connection refused')
        },
      }),
    } as unknown as Db
    await expect(gate(await token(), broken)).rejects.toThrow('connection refused')
  })

  it.each([
    [{ status: 'suspended' }],
    [{ status: 'removed' }],
    [{ registration_status: 'pending' }],
    [{ sessions_revoked_at: new Date(Date.now() + 60_000) }],
  ])('refuses a user with %j', async (fields) => {
    await db.collection('users').updateOne({ id: 'u1' }, { $set: fields })
    expect(await gate(await token())).toMatchObject({ ok: false, status: 401 })
  })

  it('refuses a user who no longer exists, and a token that was signed out', async () => {
    const t = await token()
    await revokeSessionToken(db, t)
    expect(await gate(t)).toMatchObject({ ok: false, status: 401 })
    await db.collection('users').deleteMany({})
    expect(await gate(await token())).toMatchObject({ ok: false, status: 401 })
  })

  it('refuses an MFA-pending token', async () => {
    const pending = await auth.sign({
      sub: 'u1',
      tenant_id: 't1',
      roles: ['admin'],
      mfa_pending: true,
    })
    expect(await gate(pending)).toMatchObject({ ok: false, status: 401 })
  })
})
