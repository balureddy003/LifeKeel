import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { MongoClient, type Db } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import sgMail from '@sendgrid/mail'

// Campaign sends hit the real lifecycle sendEmail — keep the provider mocked
// and the key present so ledger rows can settle to 'sent'.
vi.mock('@sendgrid/mail', () => ({
  default: { setApiKey: vi.fn(), send: vi.fn().mockResolvedValue([{ statusCode: 202 }]) },
}))

import { registerOperatorRoutes } from '../operator.js'
import { hashAuthToken } from '../auth-users.js'
import { invalidatePlatformConfigCache } from '../../operator/platform-config.js'

let mongod: MongoMemoryServer
let client: MongoClient
let db: Db

async function buildApp(
  userId = 'operator-1',
  iat: number | null = Math.floor(Date.now() / 1000),
): Promise<FastifyInstance> {
  const app = Fastify()
  app.addHook('onRequest', async (request) => {
    request.authContext = {
      user_id: userId,
      tenant_id: 'operator-tenant',
      roles: ['admin'],
      ...(iat !== null ? { iat } : {}),
    }
  })
  await registerOperatorRoutes(app, db)
  await app.ready()
  return app
}

const SECOND_OPERATOR = { id: 'operator-2', email: 'op2@example.com' }

/** A second operator account — dual-control confirmations must come from a
 *  different user_id than the requester. */
async function seedSecondOperator(roles: string[] = ['super_admin']): Promise<void> {
  // No users row on purpose: resolveOperator only needs the
  // platform_operators doc, and a users row would pollute campaign
  // audiences and overview counts.
  await db
    .collection('platform_operators')
    .updateOne(
      { user_id: SECOND_OPERATOR.id },
      { $set: { status: 'active', roles }, $setOnInsert: { user_id: SECOND_OPERATOR.id } },
      { upsert: true },
    )
}

/** Two-phase gated action: post → 202 pending → second operator confirms →
 *  the SAME requester re-posts without confirmation_id and the confirmed
 *  approval is auto-spent (the UI loop). Returns the final response. */
async function confirmedPost(
  app: FastifyInstance,
  url: string,
  payload: Record<string, unknown>,
  confirmerRoles: string[] = ['super_admin'],
) {
  await seedSecondOperator(confirmerRoles)
  const first = await app.inject({ method: 'POST', url, payload })
  expect(first.statusCode, `expected 202 approval pending: ${first.body}`).toBe(202)
  const approvalId = first.json().approval_id as string
  // Idempotent initiation: re-posting while pending returns the SAME
  // approval rather than stacking a duplicate.
  const again = await app.inject({ method: 'POST', url, payload })
  expect(again.statusCode).toBe(202)
  expect(again.json().approval_id).toBe(approvalId)
  const app2 = await buildApp(SECOND_OPERATOR.id)
  const confirm = await app2.inject({
    method: 'POST',
    url: `/operator/dual-approvals/${approvalId}/confirm`,
    payload: { reason: 'Second pair of eyes' },
  })
  expect(confirm.statusCode).toBe(200)
  await app2.close()
  return app.inject({ method: 'POST', url, payload })
}

/** Live credentials a user row can hold beyond the password. */
const USER_SECRETS = {
  password_reset_token_hash: 'x',
  email_verification_token_hash: 'x',
  mfa_secret: 'x',
  mfa_pending_secret: 'x',
  mfa_recovery_hashes: ['x'],
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create()
  client = new MongoClient(mongod.getUri())
  await client.connect()
  db = client.db('operator-routes')
})

beforeEach(async () => {
  process.env['SENDGRID_API_KEY'] = 'test-key'
  // platform_config is cached for 10s — a flag set by one test must not leak
  // into the next after the database is dropped.
  invalidatePlatformConfigCache()
  await db.dropDatabase()
  await db.collection('users').insertMany([
    {
      id: 'operator-1',
      tenant_id: 'operator-tenant',
      email: 'operator@example.com',
      name: 'Operator',
      roles: ['admin'],
      status: 'active',
      password_hash: 'secret-hash',
      salt: 'secret-salt',
      created_at: new Date(),
    },
    {
      id: 'user-2',
      tenant_id: 'family-1',
      email: 'family@example.com',
      name: 'Family User',
      roles: ['admin'],
      status: 'active',
      password_hash: 'secret-hash',
      salt: 'secret-salt',
      created_at: new Date(),
    },
  ])
  await db.collection('tenants').insertMany([
    {
      tenant_id: 'operator-tenant',
      name: 'Operator',
      status: 'active',
      plan: 'free',
      created_at: new Date(),
    },
    {
      tenant_id: 'family-1',
      name: 'Family One',
      status: 'active',
      plan: 'plus',
      created_at: new Date(),
    },
  ])
})

afterAll(async () => {
  await client.close()
  await mongod.stop()
})

describe('/operator control plane', () => {
  it('rejects an ordinary tenant admin', async () => {
    const app = await buildApp('user-2')
    const response = await app.inject({ method: 'GET', url: '/operator/overview' })
    expect(response.statusCode).toBe(403)
    await app.close()
  })

  it('returns a cross-tenant overview to a platform operator', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    await db.collection('marketing_posts').insertOne({ id: 'post-1', state: 'publish_failed' })
    await db
      .collection('growth_events')
      .insertOne({ event: 'signup_completed', created_at: new Date() })
    const app = await buildApp()
    const response = await app.inject({ method: 'GET', url: '/operator/overview' })
    expect(response.statusCode).toBe(200)
    expect(response.json().users.total).toBe(2)
    expect(response.json().tenants.total).toBe(2)
    expect(response.json().marketing.publish_failed).toBe(1)
    expect(response.json().growth_events_7d).toContainEqual({ event: 'signup_completed', count: 1 })
    // 30-day activity series for the command-center sparklines.
    const activity = response.json().activity_30d as { day: string; event: string; count: number }[]
    expect(activity).toContainEqual(
      expect.objectContaining({ event: 'signup_completed', count: 1 }),
    )
    expect(response.json().users.signups_prev_week).toBe(0)
    expect(response.json().leads_7d).toBe(0)
    await app.close()
  })

  it('serves the activity series from metrics_daily once the rollup has backfilled', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    // A rollup row for an event that does NOT exist in raw growth_events —
    // if it shows up, the overview read the rollup, not the collection scan.
    const today = new Date().toISOString().slice(0, 10)
    await db.collection<{ _id: string }>('metrics_daily').insertMany([
      { _id: 'meta', backfilled_at: new Date() } as never,
      {
        _id: `${today}|growth_event|quiz_completed`,
        day: today,
        metric: 'growth_event',
        dim: 'quiz_completed',
        count: 7,
        updated_at: new Date(),
      } as never,
    ])
    const app = await buildApp()
    const response = await app.inject({ method: 'GET', url: '/operator/overview' })
    expect(response.statusCode).toBe(200)
    const activity = response.json().activity_30d as { day: string; event: string; count: number }[]
    expect(activity).toContainEqual({ day: today, event: 'quiz_completed', count: 7 })
    await app.close()
  })

  it('searches users without returning credential material', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    const app = await buildApp()
    const response = await app.inject({ method: 'GET', url: '/operator/users?q=family' })
    expect(response.statusCode).toBe(200)
    expect(response.json().users).toHaveLength(1)
    expect(response.json().users[0].id).toBe('user-2')
    expect(response.json().users[0].password_hash).toBeUndefined()
    expect(response.json().users[0].salt).toBeUndefined()
    await app.close()
  })

  it('filters users by exact tenant for the members drill-down', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    await db.collection('users').insertOne({
      id: 'user-3',
      tenant_id: 'family-10',
      email: 'other@example.com',
      name: 'Other',
      roles: ['member'],
      status: 'active',
      created_at: new Date(),
    })
    const app = await buildApp()
    const response = await app.inject({ method: 'GET', url: '/operator/users?tenant=family-1' })
    expect(response.statusCode).toBe(200)
    expect(response.json().total).toBe(1)
    expect(response.json().users[0].id).toBe('user-2')
    await app.close()
  })

  it('prevents support operators from suspending users', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/suspend',
      payload: { reason: 'Support request' },
    })
    expect(response.statusCode).toBe(403)
    expect((await db.collection('users').findOne({ id: 'user-2' }))?.['status']).toBe('active')
    await app.close()
  })

  it('suspends a user with a required reason and immutable operator audit entry', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/suspend',
      payload: { reason: 'Confirmed account abuse' },
    })
    expect(response.statusCode).toBe(200)
    expect((await db.collection('users').findOne({ id: 'user-2' }))?.['status']).toBe('suspended')
    const audit = await db.collection('operator_audit_log').findOne({ target_id: 'user-2' })
    expect(audit?.['action']).toBe('operator.user.suspend')
    expect(audit?.['reason']).toBe('Confirmed account abuse')
    expect(audit?.['operator_user_id']).toBe('operator-1')
    await app.close()
  })

  it('lists tenants with cross-tenant member counts', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    const app = await buildApp()
    const response = await app.inject({ method: 'GET', url: '/operator/tenants?q=Family' })
    expect(response.statusCode).toBe(200)
    expect(response.json().tenants).toHaveLength(1)
    expect(response.json().tenants[0]).toMatchObject({ tenant_id: 'family-1', user_count: 1 })
    await app.close()
  })

  it('suspends and reactivates a tenant with audit entries', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    const app = await buildApp()
    const suspend = await confirmedPost(app, '/operator/tenants/family-1/suspend', {
      reason: 'Abuse investigation',
    })
    expect(suspend.statusCode).toBe(200)
    expect((await db.collection('tenants').findOne({ tenant_id: 'family-1' }))?.['status']).toBe(
      'suspended',
    )
    const reactivate = await app.inject({
      method: 'POST',
      url: '/operator/tenants/family-1/reactivate',
      payload: { reason: 'Investigation cleared' },
    })
    expect(reactivate.statusCode).toBe(200)
    const entries = await db
      .collection('operator_audit_log')
      .find({ target_type: 'tenant' })
      .toArray()
    expect(entries.map((e) => e['action']).sort()).toEqual([
      'operator.dual_control.confirm',
      'operator.dual_control.request',
      'operator.tenant.reactivate',
      'operator.tenant.suspend',
    ])
    await app.close()
  })

  it('never brings a deleted household or closed account back to life', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    const app = await buildApp()
    const post = (url: string) =>
      app.inject({ method: 'POST', url, payload: { reason: 'Abuse investigation' } })

    for (const status of ['deleting', 'deleted']) {
      await db.collection('tenants').updateOne({ tenant_id: 'family-1' }, { $set: { status } })
      await db.collection('operator_dual_approvals').deleteMany({})
      const res = await confirmedPost(app, '/operator/tenants/family-1/suspend', {
        reason: `Abuse investigation ${status}`,
      })
      expect(res.statusCode).toBe(404)
      expect((await post('/operator/tenants/family-1/reactivate')).statusCode).toBe(404)
      expect(await db.collection('tenants').findOne({ tenant_id: 'family-1' })).toMatchObject({
        status,
      })
    }

    for (const status of ['erased', 'removed']) {
      await db.collection('users').updateOne({ id: 'user-2' }, { $set: { status } })
      expect((await post('/operator/users/user-2/suspend')).statusCode).toBe(404)
      expect((await post('/operator/users/user-2/reactivate')).statusCode).toBe(404)
      expect((await post('/operator/users/user-2/password-reset')).statusCode).toBe(409)
      expect(await db.collection('users').findOne({ id: 'user-2' })).toMatchObject({ status })
    }
    await app.close()
  })

  it('can suspend a household already suspended for unpaid bills, so paying does not lift it', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    await db
      .collection('tenants')
      .updateOne({ tenant_id: 'family-1' }, { $set: { status: 'suspended' } })
    const app = await buildApp()
    const res = await confirmedPost(app, '/operator/tenants/family-1/suspend', {
      reason: 'Abuse investigation',
    })
    expect(res.statusCode).toBe(200)
    const tenant = await db.collection('tenants').findOne({ tenant_id: 'family-1' })
    expect(tenant?.['suspended_at']).toBeInstanceOf(Date)
    await app.close()
  })

  it("stops alerts to a suspended user's devices", async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    await db.collection('mobile_push_tokens').insertMany([
      { tenant_id: 'family-1', user_id: 'user-2', token: 'a' },
      { tenant_id: 'family-1', user_id: 'user-3', token: 'b' },
    ])
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/suspend',
      payload: { reason: 'Account compromised' },
    })
    expect(res.statusCode).toBe(200)
    const left = await db.collection('mobile_push_tokens').find({}).toArray()
    expect(left.map((d) => d['token'])).toEqual(['b'])
    await app.close()
  })

  it('issues a password-reset token through the standard email path', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/password-reset',
      payload: { reason: 'User requested via support' },
    })
    expect(response.statusCode).toBe(200)
    const user = await db.collection('users').findOne({ id: 'user-2' })
    expect(user?.['password_reset_token']).toBeUndefined()
    const sent = JSON.stringify(vi.mocked(sgMail.send).mock.calls.at(-1)?.[0])
    const token = /reset-password\/confirm#token=([0-9a-f]{64})/.exec(sent)?.[1]
    expect(token).toBeDefined()
    expect(user?.['password_reset_token_hash']).toBe(hashAuthToken(token!))
    expect((user?.['password_reset_expires'] as Date).getTime()).toBeGreaterThan(Date.now())
    await app.close()
  })

  it('mfa-disable clears enrollment, revokes sessions, and writes an audit entry', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    await db
      .collection('users')
      .updateOne(
        { id: 'user-2' },
        { $set: { mfa_enabled: true, mfa_secret: 'SECRETHERE', mfa_recovery_hashes: ['h1'] } },
      )
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/mfa-disable',
      payload: { reason: 'Ticket #1234 — verified via recovery email' },
    })
    expect(response.statusCode).toBe(200)
    const user = await db.collection('users').findOne({ id: 'user-2' })
    expect(user?.['mfa_enabled']).toBe(false)
    expect(user?.['mfa_secret']).toBeUndefined()
    expect(user?.['mfa_recovery_hashes']).toBeUndefined()
    expect(user?.['sessions_revoked_at']).toBeInstanceOf(Date)
    const audit = await db.collection('operator_audit_log').findOne({ target_id: 'user-2' })
    expect(audit?.['action']).toBe('operator.user.mfa_disable')
    await app.close()
  })

  it('mfa-disable 404s when the user has no enrollment and requires a reason', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    const app = await buildApp()
    const noReason = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/mfa-disable',
      payload: {},
    })
    expect(noReason.statusCode).toBe(400)
    const notEnrolled = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/mfa-disable',
      payload: { reason: 'Ticket #1234 — verified' },
    })
    expect(notEnrolled.statusCode).toBe(404)
    await app.close()
  })

  it('manages platform operators while protecting self and the last super_admin', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['super_admin'] })
    const app = await buildApp()

    const create = await confirmedPost(app, '/operator/operators', {
      user_id: 'user-2',
      roles: ['support'],
      reason: 'Support onboarding',
    })
    expect(create.statusCode).toBe(200)

    const demoteSelf = await app.inject({
      method: 'PATCH',
      url: '/operator/operators/operator-1',
      payload: { roles: ['support'], reason: 'Should not work' },
    })
    expect(demoteSelf.statusCode).toBe(409)

    const suspendSelf = await app.inject({
      method: 'POST',
      url: '/operator/operators/operator-1/suspend',
      payload: { reason: 'Should not work' },
    })
    expect(suspendSelf.statusCode).toBe(409)

    const list = await app.inject({ method: 'GET', url: '/operator/operators' })
    expect(list.statusCode).toBe(200)
    // operator-1 (super_admin) + user-2 (created above) + operator-2 (the
    // dual-control confirmer).
    expect(list.json().operators).toHaveLength(3)
    await app.close()
  })

  it('blocks operator management from non-super_admin platform roles', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/operator/operators',
      payload: { user_id: 'user-2', roles: ['support'], reason: 'Not allowed' },
    })
    expect(response.statusCode).toBe(403)
    await app.close()
  })

  it('returns the operator audit trail and operations health', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    await db.collection('insights').insertOne({ state: 'identified' })
    const app = await buildApp()
    const suspend = await confirmedPost(app, '/operator/tenants/family-1/suspend', {
      reason: 'Audit test entry',
    })
    expect(suspend.statusCode).toBe(200)

    const audit = await app.inject({ method: 'GET', url: '/operator/audit?target_type=tenant' })
    expect(audit.statusCode).toBe(200)
    expect(audit.json().entries[0].action).toBe('operator.tenant.suspend')
    expect(audit.json().entries[0].reason).toBe('Audit test entry')

    const ops = await app.inject({ method: 'GET', url: '/operator/operations' })
    expect(ops.statusCode).toBe(200)
    expect(ops.json().mongo.ok).toBe(true)
    expect(ops.json().insights_by_state.identified).toBe(1)
    expect(ops.json().process.uptime_seconds).toBeGreaterThanOrEqual(0)
    await app.close()
  })

  it('lists, updates, and suppresses leads with audit entries', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['marketing_operator'] })
    await db.collection('leads').insertOne({
      id: 'lead-1',
      email: 'lead@example.com',
      stage: 'new',
      source: 'readiness_quiz',
      suppressed: false,
      notes: [],
      consent: { marketing: true },
      created_at: new Date(),
    })
    const app = await buildApp()

    const list = await app.inject({ method: 'GET', url: '/operator/leads?stage=new' })
    expect(list.statusCode).toBe(200)
    expect(list.json().leads).toHaveLength(1)
    expect(list.json().stages.new).toBe(1)
    expect(list.json().sources.readiness_quiz).toBe(1)

    const update = await app.inject({
      method: 'PATCH',
      url: '/operator/leads/lead-1',
      payload: {
        stage: 'contacted',
        note: 'Replied to intro email',
        reason: 'Pipeline progression',
      },
    })
    expect(update.statusCode).toBe(200)
    expect(update.json().lead.stage).toBe('contacted')
    expect(update.json().lead.notes).toHaveLength(1)
    expect(update.json().lead.notes[0].author_id).toBe('operator-1')

    const suppress = await app.inject({
      method: 'POST',
      url: '/operator/leads/lead-1/suppress',
      payload: { reason: 'Unsubscribe request received' },
    })
    expect(suppress.statusCode).toBe(200)
    expect((await db.collection('leads').findOne({ id: 'lead-1' }))?.['suppressed']).toBe(true)

    const actions = (
      await db.collection('operator_audit_log').find({ target_id: 'lead-1' }).toArray()
    ).map((e) => e['action'])
    expect(actions.sort()).toEqual([
      'operator.lead.add_note',
      'operator.lead.suppress',
      'operator.lead.update_stage',
    ])
    await app.close()
  })

  it('blocks lead management from roles without leads.manage', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    const app = await buildApp()
    const response = await app.inject({
      method: 'PATCH',
      url: '/operator/leads/lead-1',
      payload: { stage: 'contacted', reason: 'Should not work' },
    })
    expect(response.statusCode).toBe(403)
    await app.close()
  })

  it('creates, lists, and deactivates promo codes with audit entries', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['finance_operator'] })
    const app = await buildApp()

    const create = await app.inject({
      method: 'POST',
      url: '/operator/promotions',
      payload: { code: 'launch50', grant_credits: 50, max_uses: 100, reason: 'Launch campaign' },
    })
    expect(create.statusCode).toBe(200)
    expect(create.json().code).toBe('LAUNCH50')

    const dup = await app.inject({
      method: 'POST',
      url: '/operator/promotions',
      payload: { code: 'LAUNCH50', grant_credits: 10, max_uses: 1, reason: 'Duplicate attempt' },
    })
    expect(dup.statusCode).toBe(409)

    const list = await app.inject({ method: 'GET', url: '/operator/promotions' })
    expect(list.json().promotions).toHaveLength(1)
    expect(list.json().promotions[0]).toMatchObject({
      code: 'LAUNCH50',
      grant_credits: 50,
      active: true,
      used_count: 0,
    })

    await db.collection('promo_redemptions').insertOne({
      tenant_id: 'family-1',
      code: 'LAUNCH50',
      grant_credits: 50,
      redeemed_at: new Date(),
    })
    const redemptions = await app.inject({
      method: 'GET',
      url: '/operator/promotions/LAUNCH50/redemptions',
    })
    expect(redemptions.statusCode).toBe(200)
    expect(redemptions.json().redemptions).toHaveLength(1)

    const deactivate = await app.inject({
      method: 'POST',
      url: '/operator/promotions/LAUNCH50/deactivate',
      payload: { reason: 'Campaign ended' },
    })
    expect(deactivate.statusCode).toBe(200)
    expect((await db.collection('promo_codes').findOne({ code: 'LAUNCH50' }))?.['active']).toBe(
      false,
    )

    const actions = (
      await db.collection('operator_audit_log').find({ target_type: 'promotion' }).toArray()
    ).map((e) => e['action'])
    expect(actions.sort()).toEqual(['operator.promotion.create', 'operator.promotion.deactivate'])
    await app.close()
  })

  it('blocks promotion management from non-finance roles', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/operator/promotions',
      payload: { code: 'TEST1', grant_credits: 5, reason: 'Should not work' },
    })
    expect(response.statusCode).toBe(403)
    expect(await db.collection('promo_codes').countDocuments({})).toBe(0)
    await app.close()
  })

  it('reports signups grouped by utm_source on the overview', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    await db.collection('users').insertMany([
      {
        id: 'u-x',
        tenant_id: 't-x',
        email: 'x@x.com',
        roles: ['admin'],
        created_at: new Date(),
        attribution: { utm_source: 'linkedin' },
      },
      {
        id: 'u-y',
        tenant_id: 't-y',
        email: 'y@y.com',
        roles: ['admin'],
        created_at: new Date(),
        attribution: { utm_source: 'linkedin' },
      },
      { id: 'u-z', tenant_id: 't-z', email: 'z@z.com', roles: ['admin'], created_at: new Date() },
    ])
    const app = await buildApp()
    const response = await app.inject({ method: 'GET', url: '/operator/overview' })
    expect(response.statusCode).toBe(200)
    expect(response.json().signups_by_source_7d).toEqual({ linkedin: 2, direct: 3 })
    await app.close()
  })

  it('manages the blog lifecycle with audited, reasoned actions', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['marketing_operator'] })
    const app = await buildApp()

    const create = await app.inject({
      method: 'POST',
      url: '/operator/blog/posts',
      payload: {
        title: 'Emergency funds',
        slug: 'emergency-funds',
        content: '# Body',
        excerpt: 'An excerpt',
        category: 'tutorial',
        author: 'Keel',
        meta_description: 'SEO description',
        reason: 'Content calendar week 12',
      },
    })
    expect(create.statusCode).toBe(200)
    const postId = create.json().post.id as string
    expect(create.json().post.published).toBe(false)

    // Drafts must not leak onto the public list (mirrors blog.ts's filter).
    expect(await db.collection('blog_posts').countDocuments({ id: postId, published: true })).toBe(
      0,
    )

    const update = await app.inject({
      method: 'PATCH',
      url: `/operator/blog/posts/${postId}`,
      payload: { excerpt: 'Better excerpt', reason: 'Editorial review' },
    })
    expect(update.statusCode).toBe(200)
    expect(update.json().post.excerpt).toBe('Better excerpt')

    const publish = await app.inject({
      method: 'POST',
      url: `/operator/blog/posts/${postId}/publish`,
      payload: { reason: 'Approved for publication' },
    })
    expect(publish.statusCode).toBe(200)
    const published = await db.collection('blog_posts').findOne({ id: postId })
    expect(published?.['published']).toBe(true)
    expect(published?.['published_at']).toBeInstanceOf(Date)

    const unpublish = await app.inject({
      method: 'POST',
      url: `/operator/blog/posts/${postId}/unpublish`,
      payload: { reason: 'Content needs revision' },
    })
    expect(unpublish.statusCode).toBe(200)
    expect((await db.collection('blog_posts').findOne({ id: postId }))?.['published']).toBe(false)

    const actions = (
      await db.collection('operator_audit_log').find({ target_type: 'blog_post' }).toArray()
    ).map((e) => e['action'])
    expect(actions.sort()).toEqual([
      'operator.blog.create',
      'operator.blog.publish',
      'operator.blog.unpublish',
      'operator.blog.update',
    ])
    await app.close()
  })

  it('rejects duplicate blog slugs and non-marketing roles', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['marketing_operator'] })
    await db.collection('blog_posts').insertOne({
      id: 'p1',
      slug: 'taken',
      title: 'T',
      content: 'C',
      excerpt: 'E',
      category: 'news',
      author: 'A',
      published: true,
      created_at: new Date(),
    })
    const app = await buildApp()

    const dup = await app.inject({
      method: 'POST',
      url: '/operator/blog/posts',
      payload: {
        title: 'T2',
        slug: 'taken',
        content: 'C',
        excerpt: 'E',
        category: 'news',
        author: 'A',
        reason: 'Dup slug attempt',
      },
    })
    expect(dup.statusCode).toBe(409)

    const list = await app.inject({ method: 'GET', url: '/operator/blog/posts' })
    expect(list.statusCode).toBe(200)
    expect(list.json().posts).toHaveLength(1)
    await app.close()

    const app2 = await buildApp('user-2')
    const denied = await app2.inject({ method: 'GET', url: '/operator/blog/posts' })
    expect(denied.statusCode).toBe(403)
    await app2.close()
  })

  it('reports billing overview and tenant ledger detail', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['finance_operator'] })
    await db.collection('tenants').updateOne(
      { tenant_id: 'family-1' },
      {
        $set: {
          billing: { credits_balance: 12, credits_included: 10, currency: 'GBP' },
          stripe_customer_id: 'cus_123',
        },
      },
    )
    await db
      .collection('stripe_webhook_events')
      .insertOne({ event_id: 'evt_1', event_type: 'invoice.paid', processed_at: new Date() })
    const app = await buildApp()

    const overview = await app.inject({ method: 'GET', url: '/operator/billing' })
    expect(overview.statusCode).toBe(200)
    expect(overview.json().tenants_by_plan.plus).toBe(1)
    expect(overview.json().stripe_linked_tenants).toBe(1)
    expect(overview.json().credits_outstanding).toBe(12)
    expect(overview.json().recent_webhooks[0].event_type).toBe('invoice.paid')

    const detail = await app.inject({ method: 'GET', url: '/operator/billing/tenants/family-1' })
    expect(detail.statusCode).toBe(200)
    expect(detail.json().tenant.billing.credits_balance).toBe(12)
    expect(detail.json().tenant.stripe_customer_id).toBe('cus_123')
    await app.close()
  })

  it('adjusts credits atomically with ledger and audit records', async () => {
    process.env['BILLING_V2_ENABLED'] = 'true'
    try {
      await db
        .collection('platform_operators')
        .insertOne({ user_id: 'operator-1', status: 'active', roles: ['finance_operator'] })
      await db
        .collection('tenants')
        .updateOne(
          { tenant_id: 'family-1' },
          { $set: { billing: { credits_balance: 5, credits_included: 5, currency: 'GBP' } } },
        )
      const app = await buildApp()

      const grant = await confirmedPost(
        app,
        '/operator/billing/tenants/family-1/adjust-credits',
        { amount: 10, reason: 'Goodwill after outage' },
        ['finance_operator'],
      )
      expect(grant.statusCode).toBe(200)
      expect(grant.json().credits_balance).toBe(15)

      const overDeduct = await app.inject({
        method: 'POST',
        url: '/operator/billing/tenants/family-1/adjust-credits',
        payload: { amount: -50, reason: 'Should fail' },
      })
      expect(overDeduct.statusCode).toBe(409)
      expect(
        (await db.collection('tenants').findOne({ tenant_id: 'family-1' }))?.['billing']?.[
          'credits_balance'
        ],
      ).toBe(15)

      const deduct = await confirmedPost(
        app,
        '/operator/billing/tenants/family-1/adjust-credits',
        { amount: -5, reason: 'Correction of duplicate grant' },
        ['finance_operator'],
      )
      expect(deduct.statusCode).toBe(200)
      expect(deduct.json().credits_balance).toBe(10)

      const entries = await db
        .collection('credit_ledger')
        .find({ tenant_id: 'family-1', type: 'admin_adjustment' })
        .toArray()
      expect(entries.map((e) => e['amount']).sort((a, b) => (a as number) - (b as number))).toEqual(
        [-5, 10],
      )
      expect(entries[0]?.['actor']).toBe('operator-1')

      const audits = await db
        .collection('operator_audit_log')
        .find({ action: 'operator.billing.adjust_credits' })
        .toArray()
      expect(audits).toHaveLength(2)
      await app.close()
    } finally {
      delete process.env['BILLING_V2_ENABLED']
    }
  })

  it('rejects credit adjustment on unlimited plans and non-finance roles', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['finance_operator'] })
    await db
      .collection('tenants')
      .updateOne(
        { tenant_id: 'family-1' },
        { $set: { billing: { credits_balance: Number.MAX_SAFE_INTEGER, currency: 'GBP' } } },
      )
    const app = await buildApp()
    const unlimited = await app.inject({
      method: 'POST',
      url: '/operator/billing/tenants/family-1/adjust-credits',
      payload: { amount: 10, reason: 'Should not apply' },
    })
    expect(unlimited.statusCode).toBe(409)
    await app.close()

    await db
      .collection('platform_operators')
      .updateOne({ user_id: 'operator-1' }, { $set: { roles: ['support'] } })
    const app2 = await buildApp()
    const denied = await app2.inject({
      method: 'POST',
      url: '/operator/billing/tenants/family-1/adjust-credits',
      payload: { amount: 10, reason: 'Support cannot do this' },
    })
    expect(denied.statusCode).toBe(403)
    await app2.close()
  })
})

describe('operations depth', () => {
  it('reports reminder, connector, cron, and queue health without secrets', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['operations'] })
    await db.collection('reminders').insertMany([
      {
        id: 'rem-1',
        tenant_id: 'family-1',
        status: 'failed',
        attempts: 6,
        last_error: 'SMTP timeout',
        due_at: new Date(),
        policy: { type: 'motor', provider: 'Acme', policy_number: 'SECRET-123' },
        updated_at: new Date(),
      },
      {
        id: 'rem-2',
        tenant_id: 'family-1',
        status: 'scheduled',
        attempts: 0,
        due_at: new Date(),
        updated_at: new Date(),
      },
      {
        id: 'rem-3',
        tenant_id: 'family-1',
        status: 'sending',
        attempts: 1,
        due_at: new Date(),
        updated_at: new Date(Date.now() - 20 * 60 * 1000),
      },
    ])
    await db.collection('connector_credentials').insertMany([
      {
        tenant_id: 'family-1',
        connector_id: 'gmail',
        credentials_encrypted: 'enc',
        token_expires_at: new Date(Date.now() + 3 * 86400000),
      },
      { tenant_id: 'family-1', connector_id: 'outlook', credentials_encrypted: 'enc' },
    ])
    await db.collection('cron_locks').insertMany([
      {
        name: 'email-scan',
        owner: 'worker-1',
        acquired_at: new Date(),
        expires_at: new Date(Date.now() + 60000),
      },
      {
        name: 'dead-job',
        owner: 'worker-2',
        acquired_at: new Date(Date.now() - 3600000),
        expires_at: new Date(Date.now() - 60000),
      },
    ])
    await db.collection('marketing_posts').insertOne({
      id: 'post-1',
      state: 'publish_failed',
      channel: 'x',
      publish_error: 'rate limited',
      updated_at: new Date(),
    })

    const app = await buildApp()
    const ops = await app.inject({ method: 'GET', url: '/operator/operations' })
    expect(ops.statusCode).toBe(200)
    const body = ops.json()

    expect(body.reminders_by_state.failed).toBe(1)
    expect(body.reminders_by_state.scheduled).toBe(1)
    expect(body.stale_reminder_claims).toBe(1)
    expect(body.failed_reminders).toHaveLength(1)
    expect(body.failed_reminders[0].id).toBe('rem-1')
    expect(JSON.stringify(body.failed_reminders)).not.toContain('SECRET-123')

    expect(body.connectors.by_connector.gmail).toBe(1)
    expect(body.connectors.expiring_tokens_7d).toBe(1)
    expect(JSON.stringify(body.connectors)).not.toContain('credentials_encrypted')

    const deadJob = body.cron_locks.find((l: { name: string }) => l.name === 'dead-job')
    const liveJob = body.cron_locks.find((l: { name: string }) => l.name === 'email-scan')
    expect(deadJob.stale).toBe(true)
    expect(liveJob.stale).toBe(false)

    expect(body.failed_posts[0].id).toBe('post-1')
    expect(body.queue.available).toBe(false)
    await app.close()
  })

  it('retries a failed reminder with audit, rejects non-failed reminders', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['operations'] })
    await db.collection('reminders').insertMany([
      {
        id: 'rem-1',
        tenant_id: 'family-1',
        status: 'failed',
        attempts: 6,
        last_error: 'SMTP timeout',
        due_at: new Date(),
        updated_at: new Date(),
      },
      {
        id: 'rem-2',
        tenant_id: 'family-1',
        status: 'sent',
        attempts: 1,
        due_at: new Date(),
        updated_at: new Date(),
      },
    ])
    const app = await buildApp()

    const denied = await app.inject({
      method: 'POST',
      url: '/operator/reminders/rem-1/retry',
      payload: { reason: 'no' },
    })
    expect(denied.statusCode).toBe(400)

    const notFailed = await app.inject({
      method: 'POST',
      url: '/operator/reminders/rem-2/retry',
      payload: { reason: 'Trying anyway' },
    })
    expect(notFailed.statusCode).toBe(404)

    const retry = await app.inject({
      method: 'POST',
      url: '/operator/reminders/rem-1/retry',
      payload: { reason: 'SMTP fixed, resending' },
    })
    expect(retry.statusCode).toBe(200)
    const doc = await db.collection('reminders').findOne({ id: 'rem-1' })
    expect(doc?.['status']).toBe('scheduled')
    expect(doc?.['attempts']).toBe(0)
    expect(doc?.['last_error']).toBeUndefined()

    const auditEntry = await db
      .collection('operator_audit_log')
      .findOne({ action: 'operator.reminder.retry' })
    expect(auditEntry?.['reason']).toBe('SMTP fixed, resending')
    await app.close()
  })

  it('denies reminder retry to read-only roles', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    await db.collection('reminders').insertOne({
      id: 'rem-1',
      tenant_id: 'family-1',
      status: 'failed',
      attempts: 6,
      due_at: new Date(),
      updated_at: new Date(),
    })
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/operator/reminders/rem-1/retry',
      payload: { reason: 'Support should not do this' },
    })
    expect(response.statusCode).toBe(403)
    await app.close()
  })
})

describe('session revocation', () => {
  it('stamps sessions_revoked_at with an audit entry', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    const app = await buildApp()

    const missing = await app.inject({
      method: 'POST',
      url: '/operator/users/ghost/revoke-sessions',
      payload: { reason: 'No such user' },
    })
    expect(missing.statusCode).toBe(404)

    const noReason = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/revoke-sessions',
      payload: {},
    })
    expect(noReason.statusCode).toBe(400)

    const res = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/revoke-sessions',
      payload: { reason: 'Device reported stolen' },
    })
    expect(res.statusCode).toBe(200)
    const user = await db.collection('users').findOne({ id: 'user-2' })
    expect(user?.['sessions_revoked_at']).toBeInstanceOf(Date)
    expect(user?.['status']).toBe('active') // revocation does not suspend

    const auditEntry = await db
      .collection('operator_audit_log')
      .findOne({ action: 'operator.user.revoke_sessions' })
    expect(auditEntry?.['target_id']).toBe('user-2')
    await app.close()
  })

  it('denies session revocation to roles without users.manage', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['finance_operator'] })
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/revoke-sessions',
      payload: { reason: 'Finance should not do this' },
    })
    expect(res.statusCode).toBe(403)
    await app.close()
  })
})

describe('dead-letter requeue', () => {
  it('requires operations.manage and a whitelisted queue', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    const app = await buildApp()
    const denied = await app.inject({
      method: 'POST',
      url: '/operator/queues/webhook.ingest/dead/job-1/requeue',
      payload: { reason: 'Support cannot requeue' },
    })
    expect(denied.statusCode).toBe(403)
    await app.close()

    await db
      .collection('platform_operators')
      .updateOne({ user_id: 'operator-1' }, { $set: { roles: ['operations'] } })
    const app2 = await buildApp()
    const unknownQueue = await app2.inject({
      method: 'POST',
      url: '/operator/queues/evil.queue/dead/job-1/requeue',
      payload: { reason: 'Arbitrary key access attempt' },
    })
    expect(unknownQueue.statusCode).toBe(404)
    const noReason = await app2.inject({
      method: 'POST',
      url: '/operator/queues/webhook.ingest/dead/job-1/requeue',
      payload: {},
    })
    expect(noReason.statusCode).toBe(400)
    // No Redis in the test env — inline mode means there is no durable
    // dead-letter list, so the route reports the backend as unavailable.
    const unavailable = await app2.inject({
      method: 'POST',
      url: '/operator/queues/webhook.ingest/dead/job-1/requeue',
      payload: { reason: 'Retry after webhook fix' },
    })
    expect(unavailable.statusCode).toBe(503)
    await app2.close()
  })
})

describe('leads detail, funnel, connectors, configuration, infrastructure', () => {
  it('returns a full lead record and the 30d funnel', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['marketing_operator'] })
    await db.collection('leads').insertOne({
      id: 'lead-1',
      email: 'lead@example.com',
      stage: 'new',
      source: 'readiness_quiz',
      suppressed: false,
      notes: [{ text: 'n1', author_id: 'operator-1', created_at: new Date() }],
      consent: { marketing: true },
      attribution: { utm_source: 'x' },
      created_at: new Date(),
    })
    await db.collection('insights').insertOne({ tenant_id: 'family-1', state: 'identified' })
    await db.collection('tenants').updateOne({ tenant_id: 'family-1' }, { $set: { plan: 'plus' } })
    const app = await buildApp()

    const detail = await app.inject({ method: 'GET', url: '/operator/leads/lead-1' })
    expect(detail.statusCode).toBe(200)
    expect(detail.json().lead.attribution.utm_source).toBe('x')
    expect(detail.json().lead.notes).toHaveLength(1)
    expect((await app.inject({ method: 'GET', url: '/operator/leads/ghost' })).statusCode).toBe(404)

    const funnel = await app.inject({ method: 'GET', url: '/operator/funnel' })
    expect(funnel.statusCode).toBe(200)
    expect(funnel.json().totals.leads_30d).toBe(1)
    expect(funnel.json().totals.activated_tenants).toBe(1)
    expect(funnel.json().totals.paying_tenants).toBe(1)
    expect(funnel.json().leads_by_stage.new).toBe(1)
    const quizRow = funnel
      .json()
      .by_source.find((s: { source: string }) => s.source === 'readiness_quiz')
    expect(quizRow.leads).toBe(1)
    await app.close()
  })

  it('revokes a connector credential with audit, never touching secret fields', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['operations'] })
    await db.collection('connector_credentials').insertOne({
      tenant_id: 'family-1',
      connector_id: 'gmail',
      auth_type: 'oauth2',
      access_token: 'enc:secret',
      refresh_token: 'enc:secret',
    })
    const app = await buildApp()

    const missing = await app.inject({
      method: 'POST',
      url: '/operator/connectors/gmail/tenants/ghost/revoke',
      payload: { reason: 'No such credential' },
    })
    expect(missing.statusCode).toBe(404)

    const res = await app.inject({
      method: 'POST',
      url: '/operator/connectors/gmail/tenants/family-1/revoke',
      payload: { reason: 'Tenant requested disconnect' },
    })
    expect(res.statusCode).toBe(200)
    expect(
      await db.collection('connector_credentials').findOne({ tenant_id: 'family-1' }),
    ).toBeNull()

    const entry = await db
      .collection('operator_audit_log')
      .findOne({ action: 'operator.connector.revoke' })
    expect(entry?.['target_id']).toBe('family-1/gmail')

    // The ops view exposes the connector list without credential fields.
    await db.collection('connector_credentials').insertOne({
      tenant_id: 'family-1',
      connector_id: 'outlook',
      auth_type: 'oauth2',
      access_token: 'enc:hidden',
    })
    const ops = await app.inject({ method: 'GET', url: '/operator/operations' })
    expect(ops.json().connectors.list[0].connector_id).toBe('outlook')
    expect(JSON.stringify(ops.json().connectors.list)).not.toContain('enc:hidden')
    await app.close()
  })

  it('denies connector revoke to roles without operations.manage', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    await db
      .collection('connector_credentials')
      .insertOne({ tenant_id: 'family-1', connector_id: 'gmail' })
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/operator/connectors/gmail/tenants/family-1/revoke',
      payload: { reason: 'Not allowed for support' },
    })
    expect(res.statusCode).toBe(403)
    expect(await db.collection('connector_credentials').countDocuments()).toBe(1)
    await app.close()
  })

  it('reads and updates platform configuration with history and audit', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    const app = await buildApp()

    const read = await app.inject({ method: 'GET', url: '/operator/configuration' })
    expect(read.statusCode).toBe(200)
    expect(read.json().config.signups_enabled).toBe(true)

    const noop = await app.inject({
      method: 'PUT',
      url: '/operator/configuration',
      payload: { signups_enabled: true, reason: 'Already enabled' },
    })
    expect(noop.statusCode).toBe(400)

    const update = await app.inject({
      method: 'PUT',
      url: '/operator/configuration',
      payload: {
        maintenance_mode: true,
        marketing_paused: true,
        reason: 'Deploying schema migration',
      },
    })
    expect(update.statusCode).toBe(200)
    expect(update.json().config.maintenance_mode).toBe(true)
    expect(update.json().config.signups_enabled).toBe(true)

    const history = await db.collection('platform_config_history').find({}).toArray()
    expect(history).toHaveLength(1)
    expect(history[0]?.['before'].maintenance_mode).toBe(false)
    expect(history[0]?.['after'].maintenance_mode).toBe(true)

    const entry = await db
      .collection('operator_audit_log')
      .findOne({ action: 'operator.configuration.update' })
    expect(entry?.['reason']).toBe('Deploying schema migration')
    await app.close()
  })

  it('switches the LLM provider override at runtime with audit', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    const app = await buildApp()

    const set = await app.inject({
      method: 'PUT',
      url: '/operator/configuration',
      payload: { llm_provider_override: 'vertex', reason: 'Failover to Vertex' },
    })
    expect(set.statusCode).toBe(200)
    expect(set.json().config.llm_provider_override).toBe('vertex')
    const doc = await db.collection('platform_config').findOne({ key: 'global' })
    expect(doc?.['llm_provider_override']).toBe('vertex')

    const invalid = await app.inject({
      method: 'PUT',
      url: '/operator/configuration',
      payload: { llm_provider_override: 'not-a-provider', reason: 'Bad value' },
    })
    expect(invalid.statusCode).toBe(400)

    // 'auto' stores null — back to router detection.
    const clear = await app.inject({
      method: 'PUT',
      url: '/operator/configuration',
      payload: { llm_provider_override: 'auto', reason: 'Back to auto' },
    })
    expect(clear.statusCode).toBe(200)
    expect(clear.json().config.llm_provider_override).toBeNull()

    const history = await db.collection('platform_config_history').find({}).toArray()
    expect(history).toHaveLength(2)
    expect(history[1]?.['after'].llm_provider_override).toBeNull()
    await app.close()
  })

  it('denies configuration changes to roles without configuration.manage', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['operations'] })
    const app = await buildApp()
    const res = await app.inject({
      method: 'PUT',
      url: '/operator/configuration',
      payload: { maintenance_mode: true, reason: 'Ops should not flip this' },
    })
    expect(res.statusCode).toBe(403)
    await app.close()
  })

  it('records infra cost snapshots and reports latest per service', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['operations'] })
    const app = await buildApp()

    const denied = await app.inject({
      method: 'POST',
      url: '/operator/infrastructure/snapshots',
      payload: { service: 'mongodb', monthly_usd: 10, reason: 'no' },
    })
    expect(denied.statusCode).toBe(400)

    await app.inject({
      method: 'POST',
      url: '/operator/infrastructure/snapshots',
      payload: { service: 'MongoDB Atlas', monthly_usd: 57, reason: 'October bill' },
    })
    await app.inject({
      method: 'POST',
      url: '/operator/infrastructure/snapshots',
      payload: { service: 'mongodb atlas', monthly_usd: 62, reason: 'November bill' },
    })
    await app.inject({
      method: 'POST',
      url: '/operator/infrastructure/snapshots',
      payload: { service: 'Firebase', monthly_usd: 12, reason: 'November bill' },
    })

    const infra = await app.inject({ method: 'GET', url: '/operator/infrastructure' })
    expect(infra.statusCode).toBe(200)
    // Same service name normalizes to one row — latest wins.
    expect(infra.json().services).toHaveLength(2)
    expect(infra.json().total_monthly_usd).toBe(74)
    expect(infra.json().history).toHaveLength(3)

    const entry = await db
      .collection('operator_audit_log')
      .findOne({ action: 'operator.infrastructure.record_cost' })
    expect(entry).not.toBeNull()
    await app.close()
  })

  it('reports delivery pipeline state and recent failures', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['operations'] })
    await db.collection('delivery_queue').insertMany([
      {
        tenant_id: 'family-1',
        insight_id: 'ins-1',
        channel: 'whatsapp',
        status: 'sent',
        created_at: new Date(),
      },
      {
        tenant_id: 'family-1',
        insight_id: 'ins-2',
        channel: 'email',
        status: 'failed',
        error: 'smtp bounce',
        updated_at: new Date(),
      },
      {
        tenant_id: 'family-1',
        insight_id: 'ins-3',
        channel: 'push',
        status: 'queued',
        created_at: new Date(),
      },
    ])
    const app = await buildApp()
    const ops = await app.inject({ method: 'GET', url: '/operator/operations' })
    const body = ops.json()
    expect(body.delivery_by_state.sent).toBe(1)
    expect(body.delivery_by_state.failed).toBe(1)
    expect(body.failed_deliveries).toHaveLength(1)
    expect(body.failed_deliveries[0].channel).toBe('email')
    expect(JSON.stringify(body.failed_deliveries)).not.toContain('ins-2')
    await app.close()
  })
})

describe('security monitoring', () => {
  it('surfaces locked accounts and supports audited early unlock', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    await db
      .collection('users')
      .updateOne(
        { id: 'user-2' },
        { $set: { failed_login_attempts: 5, locked_until: new Date(Date.now() + 10 * 60 * 1000) } },
      )
    const app = await buildApp()

    const sec = await app.inject({ method: 'GET', url: '/operator/security' })
    expect(sec.statusCode).toBe(200)
    expect(sec.json().locked_users).toHaveLength(1)
    expect(sec.json().locked_users[0].id).toBe('user-2')
    expect(sec.json().users_with_failed_logins).toBe(1)

    // users list now carries lockout state
    const list = await app.inject({ method: 'GET', url: '/operator/users?q=family@example.com' })
    expect(list.json().users[0].locked_until).toBeDefined()

    const unlock = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/unlock',
      payload: { reason: 'Verified identity via support call' },
    })
    expect(unlock.statusCode).toBe(200)
    const user = await db.collection('users').findOne({ id: 'user-2' })
    expect(user?.['locked_until']).toBeUndefined()
    expect(user?.['failed_login_attempts']).toBe(0)

    const again = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/unlock',
      payload: { reason: 'Already unlocked now' },
    })
    expect(again.statusCode).toBe(404)

    const entry = await db
      .collection('operator_audit_log')
      .findOne({ action: 'operator.user.unlock' })
    expect(entry?.['target_id']).toBe('user-2')
    await app.close()
  })

  it('denies unlock to roles without users.manage', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/unlock',
      payload: { reason: 'Support cannot unlock' },
    })
    expect(res.statusCode).toBe(403)
    await app.close()
  })

  it('aggregates 24h login telemetry — failures by IP, first-seen IPs, event feed', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    const now = Date.now()
    await db.collection('login_events').insertMany([
      {
        email: 'family@example.com',
        user_id: 'user-2',
        success: false,
        reason: 'bad_password',
        ip: '203.0.113.9',
        created_at: new Date(now - 3600_000),
      },
      {
        email: 'family@example.com',
        user_id: 'user-2',
        success: false,
        reason: 'bad_password',
        ip: '203.0.113.9',
        created_at: new Date(now - 3500_000),
      },
      {
        email: 'operator@example.com',
        user_id: 'operator-1',
        success: true,
        ip: '198.51.100.4',
        created_at: new Date(now - 1800_000),
      },
      // A week-old failure — outside the 24h window, must not be counted.
      {
        email: 'family@example.com',
        user_id: 'user-2',
        success: false,
        reason: 'bad_password',
        ip: '203.0.113.9',
        created_at: new Date(now - 7 * 86400_000),
      },
    ])
    const app = await buildApp()

    const res = await app.inject({ method: 'GET', url: '/operator/security' })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.logins_24h).toEqual({ successful: 1, failed: 2 })
    expect(body.failed_by_ip_24h).toEqual([{ ip: '203.0.113.9', count: 2 }])
    expect(body.new_ip_logins_24h).toEqual([
      { email: 'operator@example.com', ip: '198.51.100.4', first_seen: expect.any(String) },
    ])
    expect(body.recent_login_events).toHaveLength(4)
    expect(body.recent_login_events[0].success).toBe(true)
    await app.close()
  })

  it('/operator/me resolves the permission union for the operator roles', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/operator/me' })
    expect(res.statusCode).toBe(200)
    const { permissions } = res.json()
    expect(permissions).toContain('users.read')
    expect(permissions).toContain('audit.read')
    // Support is read-only — manage perms must not resolve.
    expect(permissions).not.toContain('users.manage')
    expect(permissions).not.toContain('operators.manage')
    await app.close()
  })

  it('keyset-paginates users with next_cursor and no overlap', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    // Controlled timestamps — the two seeded users share created_at ~now.
    const base = Date.now() - 60_000
    await db.collection('users').insertMany(
      [0, 1, 2].map((i) => ({
        id: `page-user-${i}`,
        tenant_id: 'family-1',
        email: `page${i}@example.com`,
        name: `Page ${i}`,
        roles: ['member'],
        status: 'active',
        created_at: new Date(base - i * 1000),
      })),
    )
    const app = await buildApp()

    const seen: string[] = []
    let cursor: string | undefined
    for (let page = 0; page < 10; page++) {
      const url = `/operator/users?q=page${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}&limit=2`
      const res = await app.inject({ method: 'GET', url })
      expect(res.statusCode).toBe(200)
      const body = res.json()
      seen.push(...body.users.map((u: { id: string }) => u.id))
      cursor = body.next_cursor
      if (!cursor) break
    }
    expect(seen).toEqual(['page-user-0', 'page-user-1', 'page-user-2'])
    expect(new Set(seen).size).toBe(3)
    await app.close()
  })

  it('rejects a malformed cursor', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: `/operator/users?cursor=${Buffer.from('not-a-cursor').toString('base64url')}`,
    })
    expect(res.statusCode).toBe(400)
    await app.close()
  })

  it('exports a user bundle without credential material', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    await db.collection('users').updateOne({ id: 'user-2' }, { $set: USER_SECRETS })
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/export',
      payload: { reason: 'GDPR data request ticket #42' },
    })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.user.id).toBe('user-2')
    expect(body.user.email).toBe('family@example.com')
    expect(body.user.password_hash).toBeUndefined()
    expect(body.user.salt).toBeUndefined()
    for (const field of Object.keys(USER_SECRETS)) expect(body.user).not.toHaveProperty(field)
    expect(body.tenant.tenant_id).toBe('family-1')
    expect(body.members).toHaveLength(1)
    const audit = await db
      .collection('operator_audit_log')
      .findOne({ action: 'operator.user.export' })
    expect(audit?.['reason']).toBe('GDPR data request ticket #42')
    await app.close()
  })

  it('erases a user — anonymizes, revokes sessions, tombstones the lead', async () => {
    await db.collection('platform_operators').insertMany([
      { user_id: 'operator-1', status: 'active', roles: ['platform_admin'] },
      { user_id: 'user-2', status: 'active', roles: ['support'] },
    ])
    await db.collection('leads').insertOne({
      id: 'lead-1',
      email: 'family@example.com',
      name: 'Family User',
      source: 'readiness_quiz',
      stage: 'new',
      created_at: new Date(),
    })
    await db.collection('users').updateOne({ id: 'user-2' }, { $set: USER_SECRETS })
    const app = await buildApp()

    const res = await confirmedPost(app, '/operator/users/user-2/erase', {
      reason: 'Right-to-erasure request #7',
    })
    expect(res.statusCode).toBe(200)
    const user = await db.collection('users').findOne({ id: 'user-2' })
    expect(user?.['status']).toBe('erased')
    expect(user?.['email']).toBe('erased-user-2@erased.invalid')
    expect(user?.['name']).toBe('Erased user')
    expect(user?.['password_hash']).toBeUndefined()
    for (const field of Object.keys(USER_SECRETS)) expect(user).not.toHaveProperty(field)
    expect(user?.['sessions_revoked_at']).toBeInstanceOf(Date)
    // Operator privileges die with the account.
    expect(await db.collection('platform_operators').findOne({ user_id: 'user-2' })).toBeNull()
    // The lead is tombstoned, not deleted — suppression survives.
    const lead = await db.collection('leads').findOne({ id: 'lead-1' })
    expect(lead?.['email']).toBe('erased-user-2@erased.invalid')
    expect(lead?.['suppressed']).toBe(true)
    const audit = await db
      .collection('operator_audit_log')
      .findOne({ action: 'operator.user.erase' })
    expect(audit?.['target_id']).toBe('user-2')

    // Idempotent-ish: a second erase refuses rather than re-scrubbing.
    const again = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/erase',
      payload: { reason: 'Duplicate request' },
    })
    expect(again.statusCode).toBe(409)
    await app.close()
  })

  it('refuses self-erasure and denies erase to read-only roles', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    const app = await buildApp()
    const self = await app.inject({
      method: 'POST',
      url: '/operator/users/operator-1/erase',
      payload: { reason: 'Must not be allowed' },
    })
    expect(self.statusCode).toBe(409)
    await app.close()

    const app2 = await buildApp()
    await db
      .collection('platform_operators')
      .updateOne({ user_id: 'operator-1' }, { $set: { roles: ['support'] } })
    const denied = await app2.inject({
      method: 'POST',
      url: '/operator/users/user-2/erase',
      payload: { reason: 'Support cannot erase' },
    })
    expect(denied.statusCode).toBe(403)
    await app2.close()
  })

  it('returns a support dossier with logins, insights, ledger, cases and audit trail', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000)
    await db.collection('login_events').insertMany([
      {
        user_id: 'user-2',
        tenant_id: 'family-1',
        success: true,
        method: 'password',
        ip: '10.0.0.1',
        created_at: yesterday,
      },
      {
        user_id: 'user-2',
        tenant_id: 'family-1',
        success: false,
        method: 'password',
        ip: '10.0.0.9',
        created_at: new Date(),
      },
    ])
    await db.collection('insights').insertMany([
      { tenant_id: 'family-1', state: 'sent' },
      { tenant_id: 'family-1', state: 'sent' },
      { tenant_id: 'family-1', state: 'dismissed' },
    ])
    await db.collection('support_cases').insertOne({
      id: 'case-1',
      user_id: 'user-2',
      tenant_id: 'family-1',
      subject: 'Billing question',
      status: 'open',
      messages: [
        { id: 'm1', author: 'user', text: 'should not be projected', created_at: new Date() },
      ],
      created_at: new Date(),
      updated_at: new Date(),
    })
    const app = await buildApp()
    const response = await app.inject({ method: 'GET', url: '/operator/users/user-2' })
    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.user.email).toBe('family@example.com')
    expect(body.user.password_hash).toBeUndefined()
    expect(body.tenant.tenant_id).toBe('family-1')
    expect(body.dossier.recent_logins).toHaveLength(2)
    expect(body.dossier.insights).toEqual({ sent: 2, dismissed: 1 })
    expect(body.dossier.support_cases).toHaveLength(1)
    expect(body.dossier.support_cases[0].subject).toBe('Billing question')
    // Message bodies are case content, not account context — the dossier
    // shows metadata only; the inbox owns the thread.
    expect(body.dossier.support_cases[0].messages?.[0]?.text).toBeUndefined()
    expect(body.dossier.ledger_tail).toEqual([])
    // Opening the dossier is recorded for the household (G-OFI-04) but kept
    // out of the dossier's own trail, which is for changes.
    expect(body.dossier.audit_trail).toEqual([])
    const viewed = await db
      .collection('operator_audit_log')
      .findOne({ action: 'operator.user.view', target_id: 'user-2' })
    expect(viewed?.['operator_user_id']).toBe('operator-1')
    await app.close()
  })

  it('scores tenant health from operational signals and explains deductions', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    await db
      .collection('tenants')
      .updateOne({ tenant_id: 'family-1' }, { $set: { created_at: old } })
    await db.collection('users').updateOne({ id: 'user-2' }, { $set: { created_at: old } })
    await db.collection('reminders').insertOne({ tenant_id: 'family-1', status: 'failed' })
    await db
      .collection('users')
      .updateOne({ id: 'user-2' }, { $set: { locked_until: new Date(Date.now() + 60_000) } })
    await db.collection('connector_credentials').insertOne({
      tenant_id: 'family-1',
      connector_id: 'bank',
      token_expires_at: new Date(Date.now() + 60_000),
    })
    await db.collection('support_cases').insertOne({
      id: 'case-h',
      user_id: 'user-2',
      tenant_id: 'family-1',
      subject: 'Help',
      status: 'open',
      messages: [],
      created_at: new Date(),
      updated_at: new Date(),
    })
    const app = await buildApp()
    const response = await app.inject({ method: 'GET', url: '/operator/tenants' })
    expect(response.statusCode).toBe(200)
    const rows = response.json().tenants as {
      tenant_id: string
      health: { score: number; factors: { label: string; points: number }[] }
    }[]
    const family = rows.find((t) => t.tenant_id === 'family-1')!
    // 100 - 10 (reminder) - 15 (locked) - 20 (token) - 10 (case) - 25 (stale)
    expect(family.health.score).toBe(20)
    expect(family.health.factors.length).toBe(5)
    expect(family.health.factors.map((f) => f.points).every((p) => p < 0)).toBe(true)
    const clean = rows.find((t) => t.tenant_id === 'operator-tenant')!
    expect(clean.health.score).toBe(100)
    expect(clean.health.factors).toEqual([])

    // Same score surfaces on the single-tenant view.
    const detail = await app.inject({ method: 'GET', url: '/operator/tenants/family-1' })
    expect(detail.statusCode).toBe(200)
    expect(detail.json().health.score).toBe(20)
    const viewed = await db
      .collection('operator_audit_log')
      .findOne({ action: 'operator.tenant.view', target_id: 'family-1' })
    expect(viewed?.['operator_user_id']).toBe('operator-1')
    await app.close()
  })

  it('reports activation steps and median time-to-first-insight for the signup cohort', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    // user-2 (family-1) signed up now in beforeEach. Give family-1 a
    // profile, a connector, and a first insight ~2h after signup.
    const twoHours = 2 * 60 * 60 * 1000
    await db
      .collection('family_financial_profile')
      .insertOne({ tenant_id: 'family-1', updated_at: new Date() })
    await db.collection('connector_credentials').insertOne({
      tenant_id: 'family-1',
      connector_id: 'bank',
      token_expires_at: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000),
    })
    await db.collection('insights').insertOne({
      tenant_id: 'family-1',
      state: 'sent',
      created_at: new Date(Date.now() + twoHours),
    })
    const app = await buildApp()
    const response = await app.inject({ method: 'GET', url: '/operator/funnel' })
    expect(response.statusCode).toBe(200)
    const activation = response.json().activation
    // operator-tenant also has a cohort signup (operator-1) with no profile,
    // insight or connector — so the cohort is 2 signups, half activating.
    expect(activation.cohort_signups_30d).toBe(2)
    const steps = Object.fromEntries(
      activation.steps.map((s: { key: string; count: number; pct: number }) => [s.key, s]),
    )
    expect(steps.signed_up.count).toBe(2)
    expect(steps.profile_completed.count).toBe(1)
    expect(steps.first_insight.count).toBe(1)
    expect(steps.connector_connected.count).toBe(1)
    expect(steps.profile_completed.pct).toBe(50)
    // First insight timestamp - user-2 signup timestamp ≈ +2h.
    expect(activation.median_time_to_first_insight_hours).toBeCloseTo(2, 0)
    await app.close()
  })

  it('reports the revenue leg — payers in-window, trial pipeline, MRR, per-source', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    // family-1 (plan 'plus' from beforeEach) upgraded 5 days ago per the
    // ledger — a new payer in-window. family-2 is a free tenant mid-trial.
    const fiveDays = 5 * 24 * 60 * 60 * 1000
    await db.collection('credit_ledger').insertOne({
      tenant_id: 'family-1',
      type: 'plan_grant',
      amount: 100,
      balance_after: 100,
      reference: 'plus',
      reason: 'test',
      actor: 'stripe_webhook',
      timestamp: new Date(Date.now() - fiveDays),
    })
    await db.collection('tenants').insertOne({
      tenant_id: 'family-2',
      name: 'Trialing',
      status: 'active',
      plan: 'free',
      billing: { trial_ends_at: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000) },
      created_at: new Date(),
    })
    await db.collection('users').insertOne({
      id: 'user-3',
      tenant_id: 'family-2',
      email: 't@example.com',
      name: 'T',
      roles: ['admin'],
      status: 'active',
      attribution: { utm_source: 'instagram' },
      created_at: new Date(),
    })
    // user-2's signup attribution — family-1's paying status should join to it.
    await db
      .collection('users')
      .updateOne({ id: 'user-2' }, { $set: { attribution: { utm_source: 'x' } } })
    const app = await buildApp()

    const funnel = await app.inject({ method: 'GET', url: '/operator/funnel' })
    expect(funnel.statusCode).toBe(200)
    const revenue = funnel.json().revenue
    expect(revenue.paying_tenants).toBe(1)
    expect(revenue.paying_30d).toBe(1)
    expect(revenue.trialing_tenants).toBe(1)
    expect(revenue.mrr_pence).toBe(0) // 'plus' isn't a priced tier — only starter counts
    expect(revenue.median_days_to_paid).toBeNull() // paidAt (5d ago) predates signup (now)

    const xRow = funnel.json().by_source.find((s: { source: string }) => s.source === 'x')
    expect(xRow.paying).toBe(1)
    const igRow = funnel.json().by_source.find((s: { source: string }) => s.source === 'instagram')
    expect(igRow.trialing).toBe(1)
    await app.close()
  })

  it('persists alert triage state with an audit entry per action', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    const app = await buildApp()

    const empty = await app.inject({ method: 'GET', url: '/operator/alerts' })
    expect(empty.json().alerts).toEqual([])

    const ack = await app.inject({
      method: 'POST',
      url: '/operator/alerts/state',
      payload: {
        dedup_key: 'dead_letters',
        action: 'ack',
        title: '2 dead-lettered jobs',
        severity: 'danger',
        signal_value: 2,
      },
    })
    expect(ack.statusCode).toBe(200)
    let doc = await db.collection('operator_alerts').findOne({ dedup_key: 'dead_letters' })
    expect(doc?.['status']).toBe('ack')

    const resolve = await app.inject({
      method: 'POST',
      url: '/operator/alerts/state',
      payload: { dedup_key: 'dead_letters', action: 'resolve', signal_value: 2 },
    })
    expect(resolve.statusCode).toBe(200)
    doc = await db.collection('operator_alerts').findOne({ dedup_key: 'dead_letters' })
    expect(doc?.['status']).toBe('resolved')
    expect(doc?.['resolved_signal_value']).toBe(2)

    const auditCount = await db
      .collection('operator_audit_log')
      .countDocuments({ action: { $in: ['operator.alert.ack', 'operator.alert.resolve'] } })
    expect(auditCount).toBe(2)

    // Non-operators can't touch triage state.
    const outsider = await buildApp('user-2')
    const denied = await outsider.inject({
      method: 'POST',
      url: '/operator/alerts/state',
      payload: { dedup_key: 'x', action: 'resolve' },
    })
    expect(denied.statusCode).toBe(403)
    await outsider.close()
    await app.close()
  })

  it('schedules, exposes, and clears a maintenance window', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    const app = await buildApp()
    const window = {
      starts_at: new Date(Date.now() + 3600_000).toISOString(),
      ends_at: new Date(Date.now() + 7200_000).toISOString(),
      message: 'DB maintenance',
    }
    const set = await app.inject({
      method: 'PUT',
      url: '/operator/configuration',
      payload: { maintenance_window: window, reason: 'Planned DB upgrade' },
    })
    expect(set.statusCode).toBe(200)
    expect(set.json().config.maintenance_window.message).toBe('DB maintenance')

    // Backwards window rejected.
    const bad = await app.inject({
      method: 'PUT',
      url: '/operator/configuration',
      payload: {
        maintenance_window: { starts_at: window.ends_at, ends_at: window.starts_at, message: 'x' },
        reason: 'Bad window',
      },
    })
    expect(bad.statusCode).toBe(400)

    const cleared = await app.inject({
      method: 'PUT',
      url: '/operator/configuration',
      payload: { maintenance_window: null, reason: 'Maintenance finished early' },
    })
    expect(cleared.statusCode).toBe(200)
    expect(cleared.json().config.maintenance_window).toBeNull()
    await app.close()
  })

  it('serves runbook notes alongside operations health', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['operations'] })
    const app = await buildApp()
    const response = await app.inject({ method: 'GET', url: '/operator/operations' })
    expect(response.statusCode).toBe(200)
    const runbooks = response.json().runbooks
    expect(runbooks.dead_letters.safe_to_requeue).toContain('Yes')
    expect(runbooks['metrics-rollup'].what).toContain('metrics_daily')
    await app.close()
  })

  it('serves the referral leaderboard with totals and tenant names', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    await db.collection('referral_codes').insertMany([
      { tenant_id: 'family-1', code: 'KEEL-AAAA', created_at: new Date() },
      { tenant_id: 'family-2', code: 'KEEL-BBBB', created_at: new Date() },
    ])
    await db.collection('tenants').insertOne({
      tenant_id: 'family-2',
      name: 'Family Two',
      status: 'active',
      created_at: new Date(),
    })
    await db.collection('referrals').insertMany([
      {
        referrer_tenant_id: 'family-1',
        referred_tenant_id: 'family-9',
        code: 'KEEL-AAAA',
        status: 'rewarded',
        created_at: new Date(),
        rewarded_at: new Date(),
      },
      {
        referrer_tenant_id: 'family-1',
        referred_tenant_id: 'family-8',
        code: 'KEEL-AAAA',
        status: 'pending',
        created_at: new Date(),
      },
    ])
    const app = await buildApp()
    const response = await app.inject({ method: 'GET', url: '/operator/referrals' })
    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.totals).toEqual({
      codes_issued: 2,
      referrals: 2,
      pending: 1,
      rewarded: 1,
      credits_granted: 50,
    })
    // Family One tops the board; the zero-referral code still appears as a signal.
    expect(body.leaderboard[0].tenant_name).toBe('Family One')
    expect(body.leaderboard[0]).toMatchObject({
      code: 'KEEL-AAAA',
      rewarded: 1,
      pending: 1,
      referrals: 2,
    })
    expect(body.leaderboard[1]).toMatchObject({
      tenant_name: 'Family Two',
      code: 'KEEL-BBBB',
      referrals: 0,
    })
    expect(body.recent[0].referrer_name).toBe('Family One')
    await app.close()
  })

  it('denies the referral leaderboard to non-operators', async () => {
    const app = await buildApp('user-2')
    const response = await app.inject({ method: 'GET', url: '/operator/referrals' })
    expect(response.statusCode).toBe(403)
    await app.close()
  })

  it('lists autopilot rules all-disabled and toggles one with audit', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['operations'] })
    const app = await buildApp()

    const list = await app.inject({ method: 'GET', url: '/operator/autopilot' })
    expect(list.statusCode).toBe(200)
    const rules = list.json().rules as { rule: string; enabled: boolean }[]
    expect(rules.length).toBeGreaterThanOrEqual(4)
    expect(rules.every((r) => r.enabled === false)).toBe(true)
    expect(list.json().never_autonomous).toContain('user.erase')
    expect(list.json().never_autonomous).toContain('marketing.publish')

    const toggle = await app.inject({
      method: 'PUT',
      url: '/operator/autopilot/auto_unlock_expired',
      payload: { enabled: true, max_blast_radius: 5, reason: 'Trial the safest rule first' },
    })
    expect(toggle.statusCode).toBe(200)
    expect(toggle.json().rule.enabled).toBe(true)
    expect(toggle.json().rule.max_blast_radius).toBe(5)

    // Unknown rules can't be invented — the never-autonomous boundary is
    // enforced by the registry, not by naming.
    const bogus = await app.inject({
      method: 'PUT',
      url: '/operator/autopilot/user.erase',
      payload: { enabled: true, reason: 'Try to automate erasure' },
    })
    expect(bogus.statusCode).toBe(404)

    const auditCount = await db
      .collection('operator_audit_log')
      .countDocuments({ action: 'operator.autopilot.update' })
    expect(auditCount).toBe(1)
    await app.close()
  })

  it('denies autopilot changes to roles without operations.manage', async () => {
    // support has operations.read but not operations.manage
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    const app = await buildApp()
    const denied = await app.inject({
      method: 'PUT',
      url: '/operator/autopilot/auto_unlock_expired',
      payload: { enabled: true, reason: 'Support should not touch this' },
    })
    expect(denied.statusCode).toBe(403)
    const list = await app.inject({ method: 'GET', url: '/operator/autopilot' })
    expect(list.statusCode).toBe(200)
    await app.close()
  })

  it('keeps a shadowing rule from going live until its reviewed precision clears the bar', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    const app = await buildApp()
    const put = (payload: Record<string, unknown>) =>
      app.inject({ method: 'PUT', url: '/operator/autopilot/auto_unlock_expired', payload })

    const shadow = await put({ enabled: true, mode: 'shadow', reason: 'Trial in shadow first' })
    expect(shadow.statusCode).toBe(200)
    expect(shadow.json().rule.mode).toBe('shadow')

    const rows = Array.from({ length: 20 }, (_, i) => ({
      id: `sh-${i}`,
      rule: 'auto_unlock_expired',
      dedup_key: `shadow:k${i}`,
      target_type: 'user',
      target_id: `u${i}`,
      reason: 'r',
      status: 'shadow',
      created_at: new Date(),
    }))
    await db.collection('autopilot_actions').insertMany(rows)

    // Nothing reviewed yet → refused, with the track record in the body.
    const early = await put({ mode: 'live', reason: 'Skip the trial please' })
    expect(early.statusCode).toBe(409)
    expect(early.json().code).toBe('shadow_not_promotable')
    expect(early.json().shadow).toMatchObject({ reviewed: 0, promotable: false })

    // 17 of 20 right (85%) — enough reviews, not enough precision.
    for (let i = 0; i < 20; i++) {
      const r = await app.inject({
        method: 'POST',
        url: `/operator/autopilot/shadow/sh-${i}/review`,
        payload: { verdict: i < 17 ? 'right' : 'wrong', reason: 'Checked against the user' },
      })
      expect(r.statusCode).toBe(200)
    }
    expect((await put({ mode: 'live', reason: 'Close but not there' })).statusCode).toBe(409)

    // Fix one verdict → 18/20 = 90% → promotable.
    await app.inject({
      method: 'POST',
      url: '/operator/autopilot/shadow/sh-17/review',
      payload: { verdict: 'right', reason: 'Re-checked, it was right' },
    })
    const live = await put({ mode: 'live', reason: 'Earned it: 90% over 20 rows' })
    expect(live.statusCode).toBe(200)
    expect(live.json().rule.mode).toBe('live')

    const modeAudits = await db
      .collection('operator_audit_log')
      .countDocuments({ action: 'operator.autopilot.mode' })
    expect(modeAudits).toBe(2) // shadow + live; the refused promotions are not audited as changes
    expect(
      await db
        .collection('operator_audit_log')
        .countDocuments({ action: 'operator.autopilot.shadow_review' }),
    ).toBe(21)
    await app.close()
  })

  it('exposes shadow stats and the kill switch on GET /operator/autopilot', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    const app = await buildApp()
    await app.inject({
      method: 'PUT',
      url: '/operator/autopilot/auto_unlock_expired',
      payload: { enabled: true, mode: 'shadow', reason: 'Trial in shadow first' },
    })
    const before = await app.inject({ method: 'GET', url: '/operator/autopilot' })
    expect(before.json().paused).toBe(false)
    expect(before.json().shadow_promotion).toEqual({ min_reviewed: 20, min_precision: 0.9 })
    const rule = (before.json().rules as { rule: string; shadow: unknown }[]).find(
      (r) => r.rule === 'auto_unlock_expired',
    )
    expect(rule?.shadow).toMatchObject({ total: 0, reviewed: 0, promotable: false })

    const pause = await app.inject({
      method: 'PUT',
      url: '/operator/configuration',
      payload: { autopilot_paused: true, reason: 'Kill switch drill' },
    })
    expect(pause.statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/operator/autopilot' })).json().paused).toBe(
      true,
    )
    await app.close()
  })

  it('reviewing a shadow row needs operations.manage and an existing shadow row', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    const app = await buildApp()
    const denied = await app.inject({
      method: 'POST',
      url: '/operator/autopilot/shadow/anything/review',
      payload: { verdict: 'right', reason: 'Support cannot judge rules' },
    })
    expect(denied.statusCode).toBe(403)
    await app.close()

    await db.collection('platform_operators').deleteMany({})
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['operations'] })
    const ops = await buildApp()
    const missing = await ops.inject({
      method: 'POST',
      url: '/operator/autopilot/shadow/nope/review',
      payload: { verdict: 'right', reason: 'No such row exists' },
    })
    expect(missing.statusCode).toBe(404)
    await ops.close()
  })

  describe('marketing revenue (read-only Stripe)', () => {
    const asOperator = async (roles: string[]) => {
      await db.collection('platform_operators').deleteMany({})
      await db
        .collection('platform_operators')
        .insertOne({ user_id: 'operator-1', status: 'active', roles })
      return buildApp()
    }
    afterEach(() => {
      delete process.env['STRIPE_READONLY_KEY']
    })

    it('is readable by marketing roles only', async () => {
      const marketing = await asOperator(['marketing_operator'])
      const ok = await marketing.inject({ method: 'GET', url: '/operator/marketing/revenue' })
      expect(ok.statusCode).toBe(200)
      expect(ok.json()).toMatchObject({ synced: false, stripe_configured: false })
      await marketing.close()

      const support = await asOperator(['support'])
      expect(
        (await support.inject({ method: 'GET', url: '/operator/marketing/revenue' })).statusCode,
      ).toBe(403)
      await support.close()
    })

    it('refuses to sync without a restricted key, and says what to create', async () => {
      const app = await asOperator(['operations'])
      const res = await app.inject({
        method: 'POST',
        url: '/operator/marketing/revenue/sync',
        payload: { reason: 'First revenue sync' },
      })
      expect(res.statusCode).toBe(409)
      expect(res.json().code).toBe('stripe_readonly_not_configured')
      await app.close()
    })

    it('refuses a full secret key placed in the read-only variable', async () => {
      process.env['STRIPE_READONLY_KEY'] = 'sk_test_not_restricted'
      const app = await asOperator(['operations'])
      const res = await app.inject({
        method: 'POST',
        url: '/operator/marketing/revenue/sync',
        payload: { reason: 'Trying a secret key' },
      })
      expect(res.statusCode).toBe(400)
      expect(res.json().error).toMatch(/restricted key/i)
      expect(await db.collection('revenue_events').countDocuments()).toBe(0)
      await app.close()
    })

    it('requires operations.manage and a reason to sync', async () => {
      process.env['STRIPE_READONLY_KEY'] = 'rk_test_abc'
      const marketing = await asOperator(['marketing_operator'])
      expect(
        (
          await marketing.inject({
            method: 'POST',
            url: '/operator/marketing/revenue/sync',
            payload: { reason: 'Not mine to run' },
          })
        ).statusCode,
      ).toBe(403)
      await marketing.close()
      const ops = await asOperator(['operations'])
      expect(
        (await ops.inject({ method: 'POST', url: '/operator/marketing/revenue/sync', payload: {} }))
          .statusCode,
      ).toBe(400)
      await ops.close()
    })

    it('funnel MRR is the labelled estimate until Stripe has synced, then the real figure', async () => {
      await db
        .collection('tenants')
        .insertOne({ tenant_id: 'payer', plan: 'starter', name: 'Payer', status: 'active' })
      const app = await asOperator(['platform_admin'])
      const before = (await app.inject({ method: 'GET', url: '/operator/funnel' })).json().revenue
      expect(before).toMatchObject({
        mrr_source: 'estimate',
        mrr_pence: 799,
        revenue_30d_pence: null,
      })

      await db.collection('revenue_sync').insertOne({ _id: 'last' as never, synced_at: new Date() })
      await db.collection('revenue_subscriptions').insertOne({
        subscription_id: 'sub_1',
        tenant_id: 'payer',
        status: 'active',
        currency: 'gbp',
        mrr_pence: 1234,
      })
      const after = (await app.inject({ method: 'GET', url: '/operator/funnel' })).json().revenue
      expect(after).toMatchObject({ mrr_source: 'stripe', mrr_pence: 1234 })
      await app.close()
    })
  })

  describe('marketing economics and spend', () => {
    const asOperator = async (roles: string[]) => {
      await db.collection('platform_operators').deleteMany({})
      await db
        .collection('platform_operators')
        .insertOne({ user_id: 'operator-1', status: 'active', roles })
      return buildApp()
    }
    const spend = {
      month: '2026-10',
      channel: 'bluesky',
      amount_pence: 5000,
      note: 'Boosted post',
      reason: 'October channel spend',
    }

    it('records spend with an audit row, validates it, and lists it', async () => {
      const app = await asOperator(['marketing_operator'])
      const bad = await app.inject({
        method: 'POST',
        url: '/operator/marketing/spend',
        payload: { ...spend, month: '2026-13' },
      })
      expect(bad.statusCode).toBe(400)
      expect(bad.json().error).toMatch(/month/)
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/operator/marketing/spend',
            payload: { ...spend, amount_pence: -5 },
          })
        ).statusCode,
      ).toBe(400)
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/operator/marketing/spend',
            payload: { ...spend, reason: 'no' },
          })
        ).statusCode,
      ).toBe(400)

      const ok = await app.inject({
        method: 'POST',
        url: '/operator/marketing/spend',
        payload: spend,
      })
      expect(ok.statusCode).toBe(201)
      expect(ok.json().entry).toMatchObject({
        month: '2026-10',
        channel: 'bluesky',
        amount_pence: 5000,
      })
      const list = await app.inject({ method: 'GET', url: '/operator/marketing/spend' })
      expect(list.json().entries).toHaveLength(1)
      const audit = await db
        .collection('operator_audit_log')
        .findOne({ action: 'operator.marketing.spend_add' })
      expect(audit).toMatchObject({
        reason: 'October channel spend',
        metadata: { channel: 'bluesky', amount_pence: 5000 },
      })
      await app.close()
    })

    it('normalises the channel to the attribution key', async () => {
      const app = await asOperator(['marketing_operator'])
      const res = await app.inject({
        method: 'POST',
        url: '/operator/marketing/spend',
        payload: { ...spend, channel: '  BlueSky ' },
      })
      expect(res.statusCode).toBe(201)
      expect(res.json().entry.channel).toBe('bluesky')
      await app.close()
    })

    it('deletes spend with a reason and audits it; a missing entry is a 404', async () => {
      const app = await asOperator(['marketing_operator'])
      const id = (
        await app.inject({ method: 'POST', url: '/operator/marketing/spend', payload: spend })
      ).json().entry.id
      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: `/operator/marketing/spend/${id}`,
            payload: {},
          })
        ).statusCode,
      ).toBe(400)
      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: `/operator/marketing/spend/${id}`,
            payload: { reason: 'Entered twice' },
          })
        ).statusCode,
      ).toBe(200)
      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: `/operator/marketing/spend/${id}`,
            payload: { reason: 'Entered twice' },
          })
        ).statusCode,
      ).toBe(404)
      expect(
        await db
          .collection('operator_audit_log')
          .countDocuments({ action: 'operator.marketing.spend_delete' }),
      ).toBe(1)
      await app.close()
    })

    it('reads need marketing.read and writes need marketing.manage', async () => {
      const finance = await asOperator(['finance_operator']) // no marketing permissions
      expect(
        (await finance.inject({ method: 'GET', url: '/operator/marketing/economics' })).statusCode,
      ).toBe(403)
      expect(
        (await finance.inject({ method: 'GET', url: '/operator/marketing/spend' })).statusCode,
      ).toBe(403)
      await finance.close()

      const ops = await asOperator(['operations']) // marketing.read only
      expect(
        (await ops.inject({ method: 'GET', url: '/operator/marketing/economics' })).statusCode,
      ).toBe(200)
      expect(
        (await ops.inject({ method: 'GET', url: '/operator/marketing/spend' })).statusCode,
      ).toBe(200)
      expect(
        (await ops.inject({ method: 'POST', url: '/operator/marketing/spend', payload: spend }))
          .statusCode,
      ).toBe(403)
      await ops.close()

      const family = await buildApp('user-2')
      expect(
        (await family.inject({ method: 'GET', url: '/operator/marketing/economics' })).statusCode,
      ).toBe(403)
      await family.close()
    })

    it('returns an honest empty economics view before there is any data', async () => {
      const app = await asOperator(['marketing_operator'])
      const res = await app.inject({ method: 'GET', url: '/operator/marketing/economics' })
      expect(res.statusCode).toBe(200)
      const body = res.json()
      expect(body).toMatchObject({ window_days: 90, model: 'first', revenue: { synced: false } })
      expect(body.totals.confidence).toBe('insufficient')
      expect(body.notes.join(' ')).toMatch(/Payback is blank/)
      await app.close()
    })

    it('reports synced revenue that could not be linked to a family', async () => {
      await db.collection('revenue_events').insertMany([
        { invoice_id: 'u1', tenant_id: null, currency: 'gbp', net_pence: 799, paid_at: new Date() },
        {
          invoice_id: 'l1',
          tenant_id: 'family-1',
          currency: 'gbp',
          net_pence: 799,
          paid_at: new Date(),
        },
      ])
      const app = await asOperator(['marketing_operator'])
      const body = (
        await app.inject({ method: 'GET', url: '/operator/marketing/economics?days=30' })
      ).json()
      expect(body.unattributed).toEqual({ invoices: 1, revenue_pence: 799 })
      expect(body.notes.join(' ')).toMatch(/could not be linked to a family/)
      await app.close()
    })

    it('rejects a bad window or model', async () => {
      const app = await asOperator(['marketing_operator'])
      expect(
        (await app.inject({ method: 'GET', url: '/operator/marketing/economics?days=3' }))
          .statusCode,
      ).toBe(400)
      expect(
        (await app.inject({ method: 'GET', url: '/operator/marketing/economics?model=middle' }))
          .statusCode,
      ).toBe(400)
      await app.close()
    })

    it('combines rollups, spend and synced revenue into per-source economics', async () => {
      const today = new Date().toISOString().slice(0, 10)
      const month = today.slice(0, 7)
      const t = 'bluesky|pillar_chart|p1'
      await db.collection('metrics_daily').insertMany([
        {
          _id: 'v' as never,
          metric: 'funnel',
          day: today,
          dim: 'visit|bluesky|pillar_chart',
          count: 200,
        },
        { _id: 's' as never, metric: 'journey', day: today, dim: `first|signup|${t}`, count: 20 },
        { _id: 'p' as never, metric: 'journey', day: today, dim: `first|paid|${t}`, count: 4 },
        {
          _id: 'r' as never,
          metric: 'journey',
          day: today,
          dim: `first|revenue|${t}`,
          count: 3196,
        },
      ])
      await db.collection('revenue_sync').insertOne({ _id: 'last' as never, synced_at: new Date() })
      await db
        .collection('revenue_subscriptions')
        .insertOne({ subscription_id: 'sub', status: 'active', currency: 'gbp', mrr_pence: 799 })
      const app = await asOperator(['marketing_operator'])
      await app.inject({
        method: 'POST',
        url: '/operator/marketing/spend',
        payload: { month, channel: 'bluesky', amount_pence: 30000, reason: 'This month' },
      })
      const res = await app.inject({ method: 'GET', url: '/operator/marketing/economics?days=30' })
      const row = (
        res.json().by_source as {
          key: string
          paid: number
          cac_pence: number | null
          confidence: string
        }[]
      ).find((r) => r.key === 'bluesky')!
      expect(row).toMatchObject({ paid: 4, confidence: 'directional' })
      expect(row.cac_pence).toBeGreaterThan(0)
      expect(res.json().arpu_pence).toBe(799)
      expect(res.json().revenue).toMatchObject({ synced: true, mrr_pence: 799 })
      await app.close()
    })
  })

  describe('mission control', () => {
    const proposal = (id: string, kind: string, perm: string) => ({
      id,
      rule: 'propose_suspend_brute_force',
      dedup_key: `k-${id}`,
      target_type: 'user',
      target_id: 'user-2',
      reason: 'Credential stuffing',
      status: 'proposed',
      proposal: {
        kind,
        required_permission: perm,
        summary: `Do ${id}`,
        payload: { user_id: 'user-2' },
      },
      created_at: new Date(),
    })

    it('lists decisions for the caller and reports the kill switch', async () => {
      await db
        .collection('platform_operators')
        .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
      await db
        .collection('autopilot_actions')
        .insertOne(proposal('p1', 'user.suspend', 'users.manage'))
      await db.collection('operator_alerts').insertOne({
        dedup_key: 'dead_letters',
        title: 'Dead jobs',
        severity: 'danger',
        status: 'open',
        updated_at: new Date(),
      })
      const app = await buildApp()
      const res = await app.inject({ method: 'GET', url: '/operator/mission-control' })
      expect(res.statusCode).toBe(200)
      expect(res.json().autopilot_paused).toBe(false)
      const ids = (res.json().decisions as { id: string }[]).map((d) => d.id)
      expect(ids).toContain('alert:dead_letters')
      expect(ids).not.toContain('proposal:p1') // support lacks users.manage
      await app.close()
    })

    it('denies mission control to non-operators', async () => {
      const app = await buildApp('user-2')
      expect(
        (await app.inject({ method: 'GET', url: '/operator/mission-control' })).statusCode,
      ).toBe(403)
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/operator/mission-control/batch',
            payload: { items: [{ id: 'alert:x', action: 'ack' }], reason: 'nope nope' },
          })
        ).statusCode,
      ).toBe(403)
      await app.close()
    })

    it('batch acks alerts and rejects proposals, one audit row per item plus a batch row', async () => {
      await db
        .collection('platform_operators')
        .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
      await db
        .collection('autopilot_actions')
        .insertMany([
          proposal('p1', 'user.suspend', 'users.manage'),
          proposal('p2', 'user.suspend', 'users.manage'),
        ])
      const app = await buildApp()
      const res = await app.inject({
        method: 'POST',
        url: '/operator/mission-control/batch',
        payload: {
          reason: 'Triage sweep',
          items: [
            { id: 'proposal:p1', action: 'reject' },
            { id: 'proposal:p2', action: 'reject' },
            { id: 'alert:dead_letters', action: 'ack' },
          ],
        },
      })
      expect(res.statusCode).toBe(200)
      expect((res.json().results as { ok: boolean }[]).every((r) => r.ok)).toBe(true)
      expect(await db.collection('autopilot_actions').countDocuments({ status: 'rejected' })).toBe(
        2,
      )
      expect(
        (await db.collection('operator_alerts').findOne({ dedup_key: 'dead_letters' }))?.['status'],
      ).toBe('ack')
      const audits = db.collection('operator_audit_log')
      expect(await audits.countDocuments({ action: 'operator.autopilot.reject' })).toBe(2)
      expect(await audits.countDocuments({ action: 'operator.alert.ack' })).toBe(1)
      expect(await audits.countDocuments({ action: 'operator.mission_control.batch' })).toBe(1)
      await app.close()
    })

    it('refuses a batch containing anything not batchable, applying none of it', async () => {
      await db
        .collection('platform_operators')
        .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
      await db
        .collection('autopilot_actions')
        .insertOne(proposal('p1', 'user.suspend', 'users.manage'))
      const app = await buildApp()
      for (const bad of [
        { id: 'post_draft:m1', action: 'approve' },
        { id: 'campaign_draft:k1', action: 'approve' },
        { id: 'dual_approval:d1', action: 'approve' },
        { id: 'plan_week:2026-10-26', action: 'approve' },
        { id: 'plan_missing:2026-10-26', action: 'approve' },
        { id: 'channel_attention:t1:x', action: 'ack' },
        { id: 'profile_drift:t1:x', action: 'approve' },
        { id: 'proposal:p1', action: 'ack' },
        { id: 'alert:x', action: 'approve' },
      ]) {
        const res = await app.inject({
          method: 'POST',
          url: '/operator/mission-control/batch',
          payload: {
            reason: 'Should be refused',
            items: [{ id: 'proposal:p1', action: 'reject' }, bad],
          },
        })
        expect(res.statusCode, JSON.stringify(bad)).toBe(400)
      }
      // The valid first item must not have been applied by any refused batch.
      expect((await db.collection('autopilot_actions').findOne({ id: 'p1' }))?.['status']).toBe(
        'proposed',
      )
      await app.close()
    })

    it("enforces each item's own permission without aborting the rest", async () => {
      // operations carries operations.manage (reject ok) but not marketing.manage (approve the draft proposal).
      await db
        .collection('platform_operators')
        .insertOne({ user_id: 'operator-1', status: 'active', roles: ['operations'] })
      await db
        .collection('autopilot_actions')
        .insertMany([
          proposal('p-draft', 'marketing.blog_draft', 'marketing.manage'),
          proposal('p-other', 'user.suspend', 'users.manage'),
        ])
      const app = await buildApp()
      const res = await app.inject({
        method: 'POST',
        url: '/operator/mission-control/batch',
        payload: {
          reason: 'Mixed permissions',
          items: [
            { id: 'proposal:p-draft', action: 'approve' },
            { id: 'proposal:p-other', action: 'reject' },
          ],
        },
      })
      expect(res.statusCode).toBe(200)
      const byId = Object.fromEntries(
        (res.json().results as { id: string; ok: boolean; status: number }[]).map((r) => [r.id, r]),
      )
      expect(byId['proposal:p-draft']).toMatchObject({ ok: false, status: 403 })
      expect(byId['proposal:p-other']).toMatchObject({ ok: true })
      expect(
        (await db.collection('autopilot_actions').findOne({ id: 'p-draft' }))?.['status'],
      ).toBe('proposed')
      await app.close()
    })

    it('requires a recent login (step-up) and caps the batch size', async () => {
      await db
        .collection('platform_operators')
        .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
      const stale = await buildApp('operator-1', Math.floor(Date.now() / 1000) - 3600)
      const res = await stale.inject({
        method: 'POST',
        url: '/operator/mission-control/batch',
        payload: { reason: 'Old session', items: [{ id: 'alert:x', action: 'ack' }] },
      })
      expect(res.statusCode).toBe(403)
      expect(res.json().code).toBe('step_up_required')
      await stale.close()

      const app = await buildApp()
      const tooMany = await app.inject({
        method: 'POST',
        url: '/operator/mission-control/batch',
        payload: {
          reason: 'Too many',
          items: Array.from({ length: 21 }, (_, i) => ({ id: `alert:a${i}`, action: 'ack' })),
        },
      })
      expect(tooMany.statusCode).toBe(400)
      await app.close()
    })
  })

  it('approves a suspend proposal — executes the mutation, audits, and cannot be re-approved', async () => {
    // platform_admin carries both operations.read and users.manage.
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    await db.collection('autopilot_actions').insertOne({
      id: 'prop-1',
      rule: 'propose_suspend_brute_force',
      dedup_key: 'dk1',
      target_type: 'user',
      target_id: 'user-2',
      reason: '30 failed logins / 5 IPs',
      status: 'proposed',
      proposal: {
        kind: 'user.suspend',
        required_permission: 'users.manage',
        summary: 'Suspend family@example.com',
        payload: { user_id: 'user-2' },
      },
      created_at: new Date(),
    })
    const app = await buildApp()

    const approve = await app.inject({
      method: 'POST',
      url: '/operator/autopilot/proposals/prop-1/approve',
      payload: { reason: 'Confirmed credential-stuffing pattern' },
    })
    expect(approve.statusCode).toBe(200)
    expect(approve.json().result).toContain('suspended')
    expect((await db.collection('users').findOne({ id: 'user-2' }))!['status']).toBe('suspended')
    expect(
      (await db.collection('users').findOne({ id: 'user-2' }))!['sessions_revoked_at'],
    ).toBeTruthy()

    const row = await db.collection('autopilot_actions').findOne({ id: 'prop-1' })
    expect(row).toMatchObject({ status: 'executed', resolved_by: 'operator-1' })
    // Terminal — second approve 404s rather than re-running.
    const again = await app.inject({
      method: 'POST',
      url: '/operator/autopilot/proposals/prop-1/approve',
      payload: { reason: 'Second click must not re-execute' },
    })
    expect(again.statusCode).toBe(404)
    expect(
      await db
        .collection('operator_audit_log')
        .countDocuments({ action: 'operator.autopilot.approve' }),
    ).toBe(1)
    await app.close()
  })

  it('enforces the proposal required_permission — operations alone cannot approve a suspend', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['operations'] })
    await db.collection('autopilot_actions').insertOne({
      id: 'prop-1',
      rule: 'propose_suspend_brute_force',
      dedup_key: 'dk1',
      target_type: 'user',
      target_id: 'user-2',
      reason: 'x',
      status: 'proposed',
      proposal: {
        kind: 'user.suspend',
        required_permission: 'users.manage',
        summary: 's',
        payload: { user_id: 'user-2' },
      },
      created_at: new Date(),
    })
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/operator/autopilot/proposals/prop-1/approve',
      payload: { reason: 'operations role lacks users.manage' },
    })
    expect(res.statusCode).toBe(403)
    expect((await db.collection('users').findOne({ id: 'user-2' }))!['status']).toBe('active')
    expect((await db.collection('autopilot_actions').findOne({ id: 'prop-1' }))!['status']).toBe(
      'proposed',
    )
    await app.close()
  })

  it('rejects a proposal with reason — terminal and audited', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['operations'] })
    await db.collection('autopilot_actions').insertOne({
      id: 'prop-1',
      rule: 'propose_suspend_brute_force',
      dedup_key: 'dk1',
      target_type: 'user',
      target_id: 'user-2',
      reason: 'x',
      status: 'proposed',
      proposal: {
        kind: 'user.suspend',
        required_permission: 'users.manage',
        summary: 's',
        payload: { user_id: 'user-2' },
      },
      created_at: new Date(),
    })
    const app = await buildApp()
    const noReason = await app.inject({
      method: 'POST',
      url: '/operator/autopilot/proposals/prop-1/reject',
      payload: {},
    })
    expect(noReason.statusCode).toBe(400)
    const reject = await app.inject({
      method: 'POST',
      url: '/operator/autopilot/proposals/prop-1/reject',
      payload: { reason: 'Just a forgetful user, watching instead' },
    })
    expect(reject.statusCode).toBe(200)
    expect((await db.collection('autopilot_actions').findOne({ id: 'prop-1' }))!['status']).toBe(
      'rejected',
    )
    expect((await db.collection('users').findOne({ id: 'user-2' }))!['status']).toBe('active')
    expect(
      await db
        .collection('operator_audit_log')
        .countDocuments({ action: 'operator.autopilot.reject' }),
    ).toBe(1)
    // A rejected proposal cannot later execute.
    const app2 = await buildApp()
    const lateApprove = await app2.inject({
      method: 'POST',
      url: '/operator/autopilot/proposals/prop-1/approve',
      payload: { reason: 'Trying to approve a rejected proposal' },
    })
    expect(lateApprove.statusCode).toBe(404)
    await app.close()
    await app2.close()
  })

  it('serves the latest weekly digest and generates one on demand', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['operations'] })
    const app = await buildApp()

    const empty = await app.inject({ method: 'GET', url: '/operator/digest' })
    expect(empty.statusCode).toBe(200)
    expect(empty.json().digest).toBeNull()

    const send = await app.inject({ method: 'POST', url: '/operator/digest/send' })
    expect(send.statusCode).toBe(200)
    expect(send.json().digest.signups_7d).toBe(2) // the two seeded users

    const latest = await app.inject({ method: 'GET', url: '/operator/digest' })
    expect(latest.json().digest.id).toBe(send.json().digest.id)
    expect(
      await db.collection('operator_audit_log').countDocuments({ action: 'operator.digest.send' }),
    ).toBe(1)
    await app.close()
  })
})

describe('segment campaigns', () => {
  const campaignBody = {
    name: 'March nudge',
    subject: 'A quick hello',
    body_text: 'Hi {{first_name}},\n\nOak misses you.',
    filter: { audience: 'users' },
    reason: 'Targeted winback test campaign',
  }

  it('creates, previews, sends once — all audited', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['marketing_operator'] })
    const app = await buildApp()

    // Preview reflects seeded users (operator-1 + user-2 are both active).
    const preview = await app.inject({
      method: 'POST',
      url: '/operator/campaigns/preview',
      payload: { audience: 'users' },
    })
    expect(preview.statusCode).toBe(200)
    expect(preview.json().count).toBe(2)

    const created = await app.inject({
      method: 'POST',
      url: '/operator/campaigns',
      payload: campaignBody,
    })
    expect(created.statusCode).toBe(200)
    const id = created.json().campaign.id

    const list = await app.inject({ method: 'GET', url: '/operator/campaigns' })
    expect(list.json().campaigns).toHaveLength(1)
    expect(list.json().campaigns[0].status).toBe('draft')

    const send = await confirmedPost(
      app,
      `/operator/campaigns/${id}/send`,
      { reason: 'Firing the campaign' },
      ['marketing_operator'],
    )
    expect(send.statusCode).toBe(200)
    // B11: send is queue-driven — the route claims each recipient and
    // returns the targeted count; workers settle rows asynchronously.
    expect(send.json().stats).toMatchObject({ targeted: 2 })
    expect((await db.collection('campaigns').findOne({ id }))?.['status']).toBe('sending')

    // One-shot — a second send is a hard 409.
    const resend = await app.inject({
      method: 'POST',
      url: `/operator/campaigns/${id}/send`,
      payload: { reason: 'Trying again anyway' },
    })
    expect(resend.statusCode).toBe(409)

    expect(
      await db
        .collection('operator_audit_log')
        .countDocuments({ action: 'operator.campaign.create' }),
    ).toBe(1)
    expect(
      await db
        .collection('operator_audit_log')
        .countDocuments({ action: 'operator.campaign.send' }),
    ).toBe(1)
    expect(await db.collection('lifecycle_sends').countDocuments({ sequence: 'campaign' })).toBe(2)
    await app.close()
  })

  it('pauses and resumes an in-flight send — both audited', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['marketing_operator'] })
    const app = await buildApp()
    const created = await app.inject({
      method: 'POST',
      url: '/operator/campaigns',
      payload: campaignBody,
    })
    const id = created.json().campaign.id
    const fired = await confirmedPost(
      app,
      `/operator/campaigns/${id}/send`,
      { reason: 'Firing the campaign' },
      ['marketing_operator'],
    )
    expect(fired.statusCode).toBe(200)

    const pause = await app.inject({
      method: 'POST',
      url: `/operator/campaigns/${id}/pause`,
      payload: { reason: 'Provider throttling, hold the blast' },
    })
    expect(pause.statusCode).toBe(200)
    expect((await db.collection('campaigns').findOne({ id }))?.['status']).toBe('paused')

    // Pause on a non-sending campaign is a hard conflict.
    const wrongState = await app.inject({
      method: 'POST',
      url: `/operator/campaigns/${id}/pause`,
      payload: { reason: 'Second pause should conflict' },
    })
    expect(wrongState.statusCode).toBe(409)

    const resume = await app.inject({
      method: 'POST',
      url: `/operator/campaigns/${id}/resume`,
      payload: { reason: 'Throttle cleared, carry on' },
    })
    expect(resume.statusCode).toBe(200)
    expect(resume.json().requeued).toBe(2)
    expect((await db.collection('campaigns').findOne({ id }))?.['status']).toBe('sending')

    for (const action of ['operator.campaign.pause', 'operator.campaign.resume']) {
      expect(await db.collection('operator_audit_log').countDocuments({ action })).toBe(1)
    }
    await app.close()
  })

  it('denies campaign writes to operators without marketing.manage', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['support'] })
    const app = await buildApp()
    const created = await app.inject({
      method: 'POST',
      url: '/operator/campaigns',
      payload: campaignBody,
    })
    expect(created.statusCode).toBe(403)
    await app.close()
  })

  it('skips users who opted out of marketing email', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['marketing_operator'] })
    await db.collection('users').updateOne({ id: 'user-2' }, { $set: { email_opt_out: true } })
    const app = await buildApp()
    const created = await app.inject({
      method: 'POST',
      url: '/operator/campaigns',
      payload: campaignBody,
    })
    const id = created.json().campaign.id
    const send = await confirmedPost(
      app,
      `/operator/campaigns/${id}/send`,
      { reason: 'Firing the campaign' },
      ['marketing_operator'],
    )
    // Queue-driven send: the response reports who was claimed. Only
    // operator-1 — user-2 opted out before resolution.
    expect(send.json().stats.targeted).toBe(1)
    const keys = await db
      .collection('lifecycle_sends')
      .find({ sequence: 'campaign' }, { projection: { _id: 0, recipient: 1 } })
      .toArray()
    expect(keys).toHaveLength(1)
    expect(keys[0]!['recipient']).not.toBe('user-2')
    await app.close()
  })
})

describe('operator hardening (B10)', () => {
  it('step-up: stale sessions are denied on elevated routes, allowed on reads', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    const stale = Math.floor(Date.now() / 1000) - 60 * 60 // 1h old session
    const app = await buildApp('operator-1', stale)

    const elevated = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/suspend',
      payload: { reason: 'Stale session must not suspend' },
    })
    expect(elevated.statusCode).toBe(403)
    expect(elevated.json().code).toBe('step_up_required')

    // Reads and non-elevated state stay usable on an older session.
    const read = await app.inject({ method: 'GET', url: '/operator/overview' })
    expect(read.statusCode).toBe(200)
    const supportReply = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/unlock',
      payload: { reason: 'Also elevated — still stale' },
    })
    expect(supportReply.statusCode).toBe(403)
    await app.close()

    // A session with no iat at all fails closed on elevated routes.
    const noIat = await buildApp('operator-1', null)
    const denied = await noIat.inject({
      method: 'POST',
      url: '/operator/users/user-2/suspend',
      payload: { reason: 'Missing iat must not pass' },
    })
    expect(denied.statusCode).toBe(403)
    await noIat.close()
  })

  it('dual control: pending → self-confirm refused → second operator confirms → one spend', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    const app = await buildApp()

    const first = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/erase',
      payload: { reason: 'DSAR ticket #9' },
    })
    expect(first.statusCode).toBe(202)
    const approvalId = first.json().approval_id as string

    // Self-confirmation is refused — the point of four-eyes.
    const selfConfirm = await app.inject({
      method: 'POST',
      url: `/operator/dual-approvals/${approvalId}/confirm`,
      payload: { reason: 'Me again' },
    })
    expect(selfConfirm.statusCode).toBe(403)

    // A second operator without the required permission cannot confirm.
    await seedSecondOperator(['support'])
    const app2 = await buildApp(SECOND_OPERATOR.id)
    const wrongRole = await app2.inject({
      method: 'POST',
      url: `/operator/dual-approvals/${approvalId}/confirm`,
      payload: { reason: 'No permission' },
    })
    expect(wrongRole.statusCode).toBe(403)
    await db
      .collection('platform_operators')
      .updateOne({ user_id: SECOND_OPERATOR.id }, { $set: { roles: ['platform_admin'] } })
    const confirm = await app2.inject({
      method: 'POST',
      url: `/operator/dual-approvals/${approvalId}/confirm`,
      payload: { reason: 'Reviewed DSAR ticket' },
    })
    expect(confirm.statusCode).toBe(200)

    // Payload tampering between request and spend is caught by the hash.
    const tampered = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/erase',
      payload: { reason: 'A different reason entirely', confirmation_id: approvalId },
    })
    expect(tampered.statusCode).toBe(409)

    const execute = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/erase',
      payload: { reason: 'DSAR ticket #9', confirmation_id: approvalId },
    })
    expect(execute.statusCode).toBe(200)

    // A consumed approval cannot be spent twice — but the user is already
    // erased anyway, so verify the approval doc is spent either way.
    const doc = await db.collection('operator_dual_approvals').findOne({ id: approvalId })
    expect(doc?.['status']).toBe('consumed')
    await app.close()
    await app2.close()
  })

  it('dual control: request and confirmation are both audited', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    const app = await buildApp()
    const res = await confirmedPost(app, '/operator/users/user-2/erase', {
      reason: 'Audited erasure',
    })
    expect(res.statusCode).toBe(200)
    const actions = (
      await db
        .collection('operator_audit_log')
        .find({}, { projection: { action: 1 } })
        .toArray()
    ).map((e) => e['action'])
    expect(actions).toContain('operator.dual_control.request')
    expect(actions).toContain('operator.dual_control.confirm')
    expect(actions).toContain('operator.user.erase')
    await app.close()
  })

  it('records before/after state hashes on destructive audit entries', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/operator/users/user-2/suspend',
      payload: { reason: 'Suspicious login pattern' },
    })
    expect(res.statusCode).toBe(200)
    const entry = await db
      .collection('operator_audit_log')
      .findOne({ action: 'operator.user.suspend' })
    expect(entry?.['before_hash']).toMatch(/^[0-9a-f]{64}$/)
    expect(entry?.['after_hash']).toMatch(/^[0-9a-f]{64}$/)
    expect(entry?.['before_hash']).not.toBe(entry?.['after_hash'])
    await app.close()
  })

  it('unified audit: source=all folds product audit_log rows into the feed', async () => {
    await db
      .collection('platform_operators')
      .insertOne({ user_id: 'operator-1', status: 'active', roles: ['platform_admin'] })
    await db.collection('audit_log').insertOne({
      tenant_id: 'family-1',
      user_id: 'user-2',
      action: 'insight.approve',
      resource_type: 'insight',
      resource_id: 'insight-9',
      ip: '1.2.3.4',
      user_agent: 'test',
      timestamp: new Date(),
    })
    const app = await buildApp()
    await confirmedPost(app, '/operator/tenants/family-1/suspend', {
      reason: 'Unified feed test',
    })

    const operatorOnly = await app.inject({
      method: 'GET',
      url: '/operator/audit?target_id=family-1',
    })
    const unified = await app.inject({
      method: 'GET',
      url: '/operator/audit?target_id=family-1&source=all',
    })
    expect(operatorOnly.statusCode).toBe(200)
    expect(unified.statusCode).toBe(200)
    const unifiedEntries = unified.json().entries as Record<string, unknown>[]
    // The operator row (tenant.suspend on family-1) and the product row
    // (insight.approve inside tenant family-1) share one feed.
    expect(unifiedEntries.some((e) => e['source'] === 'operator')).toBe(true)
    expect(
      unifiedEntries.some((e) => e['source'] === 'product' && e['action'] === 'insight.approve'),
    ).toBe(true)
    await app.close()
  })
})
