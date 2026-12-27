/** One rule for a policy confirmed from a document or an email. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MongoClient, type Db } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { addReviewedPolicy, policyMemberError, readReviewedPolicy } from '../reviewed-policy.js'

const T = 't-policy'
let mongod: MongoMemoryServer
let client: MongoClient
let db: Db

beforeAll(async () => {
  mongod = await MongoMemoryServer.create()
  client = new MongoClient(mongod.getUri())
  await client.connect()
  db = client.db('reviewed-policy')
})
afterAll(async () => {
  await client.close()
  await mongod.stop()
})
beforeEach(async () => {
  await db.collection('family_financial_profile').deleteMany({})
  await db.collection('family_groups').deleteMany({})
})

const draft = (over: Record<string, unknown> = {}) => {
  const read = readReviewedPolicy({
    type: 'home',
    provider: ' Example Mutual ',
    coverageAmountMinor: 100,
    monthlyPremiumMinor: 10,
    renewalDate: '2027-02-28',
    ...over,
  })
  if ('error' in read) throw new Error(read.error)
  return read.policy
}
const profile = () => db.collection('family_financial_profile').findOne({ tenant_id: T })

describe('readReviewedPolicy', () => {
  it.each([
    [null],
    [{ type: 'boat', provider: 'X' }],
    [{ type: ['home'], provider: 'X' }],
    [{ type: 'home', provider: 5 }],
    [{ type: 'home', provider: 'X', renewalDate: '2027-02-30' }],
    [{ type: 'home', provider: 'X', renewalDate: 'next spring' }],
    [{ type: 'home', provider: 'X', renewalDate: { $gt: '' } }],
  ])('refuses %j', (body) => {
    expect(readReviewedPolicy(body)).toHaveProperty('error')
  })

  it('keeps only text and whole amounts', () => {
    expect(
      draft({ policyNumber: { a: 1 }, contactPhone: 7, coverageAmountMinor: 1.5, memberId: ' ' }),
    ).toEqual({
      type: 'home',
      provider: 'Example Mutual',
      coverage_amount_minor: 0,
      monthly_premium_minor: 10,
      renewal_date: '2027-02-28',
    })
  })
})

describe('policyMemberError', () => {
  it('accepts only people on this family’s list', async () => {
    await db.collection('family_groups').insertOne({ tenant_id: T, members: [{ id: 'm1' }] })
    expect(await policyMemberError(db, T, draft({ memberId: 'm1' }))).toBeNull()
    expect(await policyMemberError(db, T, draft({ memberId: 'someone' }))).toMatch(/family list/)
  })
})

describe('addReviewedPolicy', () => {
  it('moves the version on, so an open profile form cannot save the policy away', async () => {
    await db
      .collection('family_financial_profile')
      .insertOne({ tenant_id: T, version: 4, policies: [] })
    const { added, policy } = await addReviewedPolicy(db, T, draft())
    expect(added).toBe(true)
    expect(policy['id']).toMatch(/^pol_/)
    expect((await profile())?.['version']).toBe(5)
  })

  it('adds the same policy once, and a different one again', async () => {
    const first = await addReviewedPolicy(db, T, draft())
    const second = await addReviewedPolicy(db, T, draft())
    expect(second).toEqual({ policy: first.policy, added: false })
    await addReviewedPolicy(db, T, draft({ policyNumber: 'B2' }))
    expect((await profile())?.['policies']).toHaveLength(2)
    expect((await profile())?.['version']).toBe(2)
  })
})
