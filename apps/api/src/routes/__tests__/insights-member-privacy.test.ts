/**
 * Intent 82 / PRD-234: member-scoped private insights are visible only to
 * the roster member they name. The default /insights list must hide them
 * from every other viewer — verified end to end through the route.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { MongoClient, type Db } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import path from 'node:path'
import { Engine } from '@lifekeel/engine'
import { registerInsightRoutes } from '../insights.js'
import { DeliveryRouter } from '../../delivery/delivery-router.js'
import { vi } from 'vitest'

let insightsCol: import('mongodb').Collection
vi.mock('../../db.js', async (orig) => {
  const mod = await orig<object>()
  return {
    ...mod,
    getInsightsCollection: async () => insightsCol,
  }
})

const TENANT = 't-privacy'
const SAM = 'user-sam'
const ALEX = 'user-alex'

let mongod: MongoMemoryServer
let client: MongoClient
let db: Db
let app: FastifyInstance
let currentUser: string | null = SAM

beforeAll(async () => {
  mongod = await MongoMemoryServer.create()
  client = new MongoClient(mongod.getUri())
  await client.connect()
  db = client.db('privacy-test')
  insightsCol = db.collection('insights')
  app = Fastify()
  app.addHook('onRequest', async (request) => {
    if (currentUser) {
      ;(request as unknown as Record<string, unknown>)['authContext'] = {
        tenant_id: TENANT,
        user_id: currentUser,
        roles: ['admin'],
      }
    }
  })
  const engine = new Engine({
    detectorsDir: path.resolve(__dirname, '..', '..', '..', '..', 'detectors'),
    strictValidation: false,
  })
  await registerInsightRoutes(app, engine, undefined, db)
  await app.ready()
})
afterAll(async () => {
  await app.close()
  await client.close()
  await mongod.stop()
})
beforeEach(async () => {
  currentUser = SAM
  for (const c of await db.listCollections().toArray()) await db.collection(c.name).deleteMany({})
  await db.collection('family_groups').insertOne({
    tenant_id: TENANT,
    members: [
      { id: 'm-sam', user_id: SAM, name: 'Sam', role: 'adult', status: 'active' },
      { id: 'm-alex', user_id: ALEX, name: 'Alex', role: 'adult', status: 'active' },
    ],
  })
  await db.collection('insights').insertMany([
    {
      id: 'ins-private',
      entity_key: 'm-alex',
      state: 'identified',
      actions: [],
      tenant_id: TENANT,
      detector_id: 'family_policy_review',
      rule_id: 'nomination_names_ex_partner',
      title: 'Nomination names a person recorded as an ex-partner',
      feature_snapshot: { member_id: 'm-alex', member_private: true },
    },
    {
      tenant_id: TENANT,
      detector_id: 'family_policy_review',
      rule_id: 'premium_increased',
      title: 'Recorded premium went up',
      feature_snapshot: {},
    },
  ])
})

const list = () => app.inject({ method: 'GET', url: '/insights' })

describe('member-scoped private insights', () => {
  it('the named adult sees the flag; the other adult does not', async () => {
    currentUser = ALEX
    const mine = (await list()).json()
    expect(
      mine.insights.some((i: { rule_id: string }) => i.rule_id === 'nomination_names_ex_partner'),
    ).toBe(true)
    currentUser = SAM
    const other = (await list()).json()
    expect(
      other.insights.some((i: { rule_id: string }) => i.rule_id === 'nomination_names_ex_partner'),
    ).toBe(false)
    expect(other.insights.some((i: { rule_id: string }) => i.rule_id === 'premium_increased')).toBe(
      true,
    )
  })

  // The list filter alone is not enough: the member id is the entity key, and an
  // insight id travels in links and notifications.
  it.each([
    ['GET', '/insights/ins-private'],
    ['GET', '/insights/ins-private/action-preview'],
    ['GET', '/insights/ins-private/explain'],
    ['GET', '/moves/ins-private/evidence'],
    ['POST', '/insights/ins-private/approve'],
    ['POST', '/insights/ins-private/dismiss'],
    ['POST', '/insights/ins-private/retry-execution'],
    ['POST', '/insights/ins-private/prepare'],
  ] as const)('%s %s is a 404 for the other adult and changes nothing', async (method, url) => {
    currentUser = SAM
    const res = await app.inject({ method, url })
    expect(res.statusCode).toBe(404)
    expect(res.body).not.toContain('ex-partner')
    expect((await insightsCol.findOne({ id: 'ins-private' }))?.['state']).toBe('identified')
  })

  it('the entity drill-down leaves it out for the other adult and keeps it for the named one', async () => {
    const drill = async () =>
      (await app.inject({ method: 'GET', url: '/insights/entity/m-alex' })).json().count
    currentUser = SAM
    expect(await drill()).toBe(0)
    currentUser = ALEX
    expect(await drill()).toBe(1)
  })

  it('the named adult can open it', async () => {
    currentUser = ALEX
    expect((await app.inject({ method: 'GET', url: '/insights/ins-private' })).statusCode).toBe(200)
  })

  it('is never delivered to household channels or queued for the digest', async () => {
    const deliver = vi.spyOn(DeliveryRouter.prototype, 'getPreferences')
    const router = new DeliveryRouter(db)
    const insight = (await insightsCol.findOne({ id: 'ins-private' })) as Record<string, unknown>
    expect(await router.deliver(insight, TENANT)).toBeNull()
    expect(deliver).not.toHaveBeenCalled()
    expect(await db.collection('digest_queue').countDocuments({})).toBe(0)
  })
})
