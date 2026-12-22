/**
 * Family Join Routes — PRD-110: a second real login for an existing
 * family, gated on explicit organizer approval.
 *
 * POST /family/join                              — public: submit a join request against a family's invite code
 * GET  /family/access-requests                    — organizer-only: list pending requests for their family
 * POST /family/access-requests/:id/approve        — organizer-only: create the real login, add them to the roster
 * POST /family/access-requests/:id/deny           — organizer-only: discard the request, nothing was ever created
 * POST /family/invite-code/reset                  — organizer-only: invalidate the old code for new join attempts
 *
 * PRD-123 (per-member invite — the reverse direction):
 * POST /family/members/:id/invite                 — organizer-only: email a specific pending roster member an invite
 * GET  /family/invite/:token                      — public: resolve a token to member+family names for the accept page
 * POST /family/invite/accept                      — public: verify token, create/link the login, activate the roster entry
 *
 * Open-route allowlist note: `/family/invite/…` shares no prefix with the
 * organizer-only `/family/invite-code/reset` — `startsWith('/family/invite/')`
 * (with the trailing slash) matches the token routes and NOT `invite-code`.
 *
 * Security posture (see PRD-110's "Trust tier"): POST /family/join never
 * creates a `users` row and never grants any access by itself, no matter
 * what code was entered — only an explicit organizer approval does. This
 * mirrors the Act layer's own "prepare, don't auto-execute" discipline,
 * applied to account access instead of financial/legal/medical actions.
 *
 * Route naming note: deliberately NOT `/family/join-requests` — the auth
 * hook's open-route allowlist in server.ts matches by `startsWith`, and
 * `/family/join-requests` starts with `/family/join`, which would have
 * made the organizer-only list/approve/deny endpoints public too.
 * `/family/access-requests` shares no prefix with `/family/join`.
 */

import type { FastifyInstance } from 'fastify'
import type { Db } from 'mongodb'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createLogger, getTenantCollection } from '@lifekeel/platform'
import {
  getFamilyGroupsCollection,
  getFamilyJoinRequestsCollection,
  getFamilyMemberInvitesCollection,
} from '../db.js'
import { getAuditLogger } from '../audit/audit-log.js'
import {
  hashPassword,
  getUsersCollection,
  AVATAR_COLORS,
  EMAIL_FORMAT_RE,
  type User,
} from './auth-users.js'
import { sendFamilyInviteEmail, sendJoinApprovedEmail } from '../auth-email.js'
import { emailVerificationEnabled, issueEmailVerification } from './auth-users.js'
import { emailConfigured } from '../email/transport.js'
import { isMinorMember, memberMatchesUser } from '../family/family-permissions.js'
import { generateInviteCode, type FamilyGroupDoc, type FamilyMemberDoc } from './family-group.js'
import type { AuthService } from '@lifekeel/platform'
import { setSessionCookie } from '../auth/session-cookie.js'
import { bindBriefSharesToMember } from '../briefs/briefs.js'
import { isDuplicateKey } from '../auth/household.js'
import { displayNameError } from '../validation/display-name.js'

const log = createLogger({ service: 'family-join', version: '0.0.0' })

interface FamilyJoinRequestDoc extends Record<string, unknown> {
  id: string
  tenant_id: string
  name: string
  email: string
  password_hash: string
  salt: string
  status: 'pending'
  requested_at: Date
}

// A per-member invite (PRD-123) is bearer-token access to a specific pending
// roster entry — whoever presents the token claims that member's identity.
// It therefore expires, is deleted on use, and is never written to logs or
// audit metadata.
interface FamilyMemberInviteDoc extends Record<string, unknown> {
  id: string
  tenant_id: string
  member_id: string
  email: string
  /** SHA-256 of the emailed token (R39). Invites created before this change hold the raw token. */
  token: string
  expires_at: Date
  created_at: Date
  /** First name of the organizer who sent it. The email and the accept page say this instead of the family's name. */
  invited_by_first_name?: string
}

function inviteTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** Matches an invite by hashed token, or by raw token for invites still in flight from before hashing. */
function inviteTokenFilter(token: unknown): { token: { $in: string[] } } | null {
  if (typeof token !== 'string') return null
  const raw = token.trim()
  if (!/^[a-f0-9]{16,128}$/i.test(raw)) return null
  return { token: { $in: [inviteTokenHash(raw), raw] } }
}

/** Invitation emails per household per day (R43): each is a real message to an address the organizer chose. */
const MAX_INVITES_PER_DAY = 20

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** The only place an invite may send someone after they join: a brief shared with them. */
const BRIEF_NEXT_RE = /^\/b\/[0-9a-f]{48}$/
/** Live brief-carrying invites kept per member, so an earlier brief's link still works. */
const MAX_LIVE_INVITES_PER_MEMBER = 5

/** A join request nobody answers stops being valid, and stops blocking a fresh one. */
export const JOIN_REQUEST_TTL_DAYS = 14
const requestCutoff = () => new Date(Date.now() - JOIN_REQUEST_TTL_DAYS * 86_400_000)

/**
 * After an organizer declines a request, that person cannot put another in front of them
 * for this long. The person is not told: the reply looks like any waiting request, because
 * telling someone the family is avoiding them could provoke them. A request that merely
 * lapsed is not a decline. The organizer can still bring someone in by inviting them by name.
 */
export const DECLINE_BLOCK_DAYS = 90

interface JoinBody {
  invite_code?: string
  name?: string
  email?: string
  password?: string
}

export function registerFamilyJoinRoutes(
  fastify: FastifyInstance,
  db: Db,
  auth?: AuthService,
): void {
  const requests = getFamilyJoinRequestsCollection(db)
  const blocks = db.collection<{ tenant_id: string; email: string; until: Date }>(
    'family_join_blocks',
  )
  blocks.createIndex({ tenant_id: 1, email: 1 }).catch(() => {})
  requests.createIndex({ tenant_id: 1, status: 1 }).catch(() => {})
  const invites = getFamilyMemberInvitesCollection(db)
  invites.createIndex({ token: 1 }, { unique: true }).catch(() => {})
  invites.createIndex({ tenant_id: 1, member_id: 1 }).catch(() => {})

  const groupsFor = (tenantId: string) =>
    getTenantCollection<FamilyGroupDoc>(db, 'family_groups', tenantId)

  // Resolves whether the authenticated caller is the organizer of their
  // own family — the same check the PRD's acceptance criteria requires,
  // and one that didn't exist anywhere yet: every other /family/members
  // write today only checks tenant_id, not role, because there was never
  // a second real login in that tenant to distinguish from the organizer.
  const requireOrganizer = async (
    tenantId: string,
    userId: string,
  ): Promise<FamilyGroupDoc | null> => {
    const family = await groupsFor(tenantId).findOne({})
    if (!family) return null
    const caller = family.members.find((m) => memberMatchesUser(m, userId))
    if (caller?.role !== 'organizer' || caller.status !== 'active') return null
    return family
  }

  // ── POST /family/join ───────────────────────────────────────────────────
  fastify.post<{ Body: JoinBody }>(
    '/family/join',
    // Rate-limited like signup — an invite code is a shared, guessable-ish
    // secret (6 hex characters), so brute-forcing it needs the same
    // per-route throttle signup already applies to email enumeration,
    // plus Turnstile (§4.1 group J).
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' }, turnstile: 'family_join' } },
    async (req, reply) => {
      const { invite_code, name, email, password } = req.body ?? {}
      if (typeof invite_code !== 'string' || !invite_code.trim())
        return reply.status(400).send({ error: 'Invite code required' })
      // The organizer reads this name in the request, so it gets the same
      // check as every other name people choose.
      const nameError = displayNameError(name)
      if (nameError || typeof name !== 'string') return reply.status(400).send({ error: nameError })
      if (typeof email !== 'string' || !EMAIL_FORMAT_RE.test(email.trim()))
        return reply.status(400).send({ error: 'Valid email required' })
      if (typeof password !== 'string' || password.length < 8 || password.length > 1024)
        return reply.status(400).send({ error: 'Password must be at least 8 characters' })

      const normalizedEmail = email.trim().toLowerCase()

      // Raw, unscoped lookup — the whole point is the requester has no
      // tenant context yet. invite_code is globally unique (family-group.ts's
      // own index), so this resolves to at most one family.
      const rawGroups = getFamilyGroupsCollection(db)
      const family = (await rawGroups.findOne({
        invite_code: invite_code.trim().toUpperCase(),
      })) as FamilyGroupDoc | null
      if (!family) return reply.status(400).send({ error: 'Invalid invite code' })

      // Declined before: say nothing different, and put nothing in front of the organizer.
      if (
        await blocks.findOne({
          tenant_id: family.tenant_id,
          email: normalizedEmail,
          until: { $gt: new Date() },
        })
      )
        return reply.status(201).send({ status: 'pending' })

      const users = await getUsersCollection()
      const existingUser = await users.findOne({ email: normalizedEmail })
      if (existingUser) return reply.status(409).send({ error: 'Email already registered' })

      const existingRequest = await requests.findOne({
        tenant_id: family.tenant_id,
        email: normalizedEmail,
        status: 'pending',
      })
      if (existingRequest && (existingRequest['requested_at'] as Date) < requestCutoff()) {
        await requests.deleteOne({ id: existingRequest['id'] })
      } else if (existingRequest)
        return reply.status(409).send({ error: 'A request for this email is already pending' })

      const salt = randomBytes(16).toString('hex')
      const doc: FamilyJoinRequestDoc = {
        id: randomUUID(),
        tenant_id: family.tenant_id,
        name: name.trim(),
        email: normalizedEmail,
        password_hash: hashPassword(password, salt),
        salt,
        status: 'pending',
        requested_at: new Date(),
      }
      await requests.insertOne(doc)
      // Not `.fromRequest()` — there's no authContext yet (this route is
      // public), and that helper would fall back to tenant_id 'unknown'
      // even though the real tenant_id is right here from the invite-code
      // lookup above.
      getAuditLogger()?.log({
        tenant_id: family.tenant_id,
        user_id: 'anonymous',
        action: 'family.join_requested',
        resource_type: 'family_join_request',
        resource_id: doc.id,
        metadata: { email: normalizedEmail },
        ip: req.ip,
        user_agent: req.headers['user-agent'] ?? '',
        timestamp: new Date(),
      })

      log.info({ tenantId: family.tenant_id, requestId: doc.id }, 'Family join request submitted')
      // Nothing about the family goes back to the person asking. They hold only a
      // code, and may be someone the family is avoiding; the organizer decides.
      return reply.status(201).send({ status: 'pending' })
    },
  )

  // ── GET /family/access-requests ─────────────────────────────────────────
  fastify.get('/family/access-requests', async (req, reply) => {
    const { tenant_id, user_id } = req.authContext
    const family = await requireOrganizer(tenant_id, user_id)
    if (!family)
      return reply.status(403).send({ error: 'Only the organizer can view join requests' })

    // Expired requests hold a password hash; clear them rather than keep them forever.
    await requests.deleteMany({
      tenant_id,
      status: 'pending',
      requested_at: { $lt: requestCutoff() },
    })
    const pending = await requests
      .find({ tenant_id, status: 'pending', requested_at: { $gte: requestCutoff() } })
      .sort({ requested_at: -1 })
      .toArray()
    return {
      requests: pending.map((r) => ({
        id: r['id'],
        name: r['name'],
        email: r['email'],
        requestedAt: (r['requested_at'] as Date).toISOString(),
      })),
    }
  })

  // ── POST /family/access-requests/:id/approve ────────────────────────────
  fastify.post<{ Params: { id: string } }>(
    '/family/access-requests/:id/approve',
    async (req, reply) => {
      const { tenant_id, user_id } = req.authContext
      const family = await requireOrganizer(tenant_id, user_id)
      if (!family)
        return reply.status(403).send({ error: 'Only the organizer can approve join requests' })

      const request = (await requests.findOne({
        id: req.params.id,
        tenant_id,
        status: 'pending',
      })) as FamilyJoinRequestDoc | null
      if (!request) return reply.status(404).send({ error: 'Join request not found' })
      if (request.requested_at < requestCutoff()) {
        await requests.deleteOne({ id: request.id })
        return reply
          .status(410)
          .send({ error: 'This request expired. Ask them to send a new one.' })
      }

      const users = await getUsersCollection()
      // Re-check at approval time, not just at request time — someone else
      // could have registered this email in the interim.
      const emailTaken = await users.findOne({ email: request.email })
      if (emailTaken) {
        await requests.deleteOne({ id: request.id })
        return reply
          .status(409)
          .send({ error: 'This email was registered elsewhere since the request was made' })
      }

      // PRD-123: if the organizer already had this person on the roster as a
      // pending member (matched by the request's email), activate THAT entry
      // rather than appending a second row for the same human — `id` stays
      // the stable identity member twins/insights already reference and the
      // new user is linked via `user_id`.
      const waiting = family.members.filter((m) => m.status === 'pending')
      const pendingMatch =
        waiting.find((m) => m.email?.trim().toLowerCase() === request.email) ??
        // Name match on a member with no email yet — the organizer added them by
        // name, the joiner supplies the email. The joiner typed that name, so it
        // never claims an organizer's or a child's entry.
        waiting.find(
          (m) =>
            !m.email &&
            m.role !== 'organizer' &&
            !isMinorMember(m) &&
            m.name.trim().toLowerCase() === request.name.trim().toLowerCase(),
        )
      // Checked before the account exists (R08), as the invite route does.
      if (pendingMatch && isMinorMember(pendingMatch))
        return reply.status(400).send({ error: 'Members under 18 cannot have their own sign-in' })

      const verification = emailVerificationEnabled() ? issueEmailVerification() : null
      const newUser: User = {
        id: randomUUID(),
        email: request.email,
        name: request.name,
        tenant_id,
        password_hash: request.password_hash,
        salt: request.salt,
        created_at: new Date(),
        avatar_color: AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)]!,
        roles: ['viewer'],
        status: 'active',
        failed_login_attempts: undefined,
        locked_until: undefined,
        external_id: undefined,
        external_provider: undefined,
        // A per-member invite email proves the mailbox; a join request does not:
        // the organizer shares one invite code and the joiner types any address.
        // So, exactly as signup does, the address stays unverified until the
        // emailed link is used (when verification is on for the platform).
        // LIMIT: this does not stop someone who types another person's address
        // from choosing the password: sign-in does not block on email_verified,
        // and the real owner confirming the link would verify that account. A
        // set-password-by-emailed-link model would close it (owner decision).
        email_verified: !verification,
        email_verification_token: undefined,
        email_verification_expires: verification?.expires,
        ...(verification ? { email_verification_token_hash: verification.hash } : {}),
        password_reset_token: undefined,
        password_reset_expires: undefined,
        updated_at: undefined,
      }
      try {
        await users.insertOne(newUser)
      } catch (err) {
        if (!isDuplicateKey(err)) throw err
        return reply.status(409).send({ error: 'This email already has an account' })
      }

      if (pendingMatch) {
        await groupsFor(tenant_id).updateOne(
          { 'members.id': pendingMatch.id },
          {
            $set: {
              'members.$.status': 'active',
              'members.$.user_id': newUser.id,
              'members.$.email': request.email,
              'members.$.joined_at': new Date().toISOString(),
              updated_at: new Date(),
            },
          },
        )
        await bindBriefSharesToMember(db, tenant_id, pendingMatch.id, newUser.id)
      } else {
        // Deliberately 'adult' — PRD-110 scopes this feature to adults only;
        // there is no path here that could ever land someone at 'child' or
        // 'organizer'. Mirrors the organizer's own entry shape exactly
        // (`id` = the real `users.id`), which is what lets requireOrganizer's
        // single role check work uniformly for both.
        const newMember: FamilyMemberDoc = {
          id: newUser.id,
          name: request.name,
          email: request.email,
          role: 'adult',
          status: 'active',
          joined_at: new Date().toISOString(),
        }
        await groupsFor(tenant_id).updateOne(
          {},
          { $push: { members: newMember }, $set: { updated_at: new Date() } },
        )
      }
      await requests.deleteOne({ id: request.id })

      getAuditLogger()?.fromRequest(
        req,
        'family.join_approved',
        'family_join_request',
        request.id,
        { new_user_id: newUser.id, email: request.email },
      )
      log.info({ tenantId: tenant_id, newUserId: newUser.id }, 'Family join request approved')

      // The joiner has no other signal that it is time to sign in.
      const appUrl = (process.env['LIFEKEEL_URL'] ?? 'http://localhost:3002').replace(/\/$/, '')
      await sendJoinApprovedEmail(
        newUser.email,
        newUser.name,
        family.name,
        `${appUrl}/login`,
        verification?.url,
      )

      return { approved: true, name: newUser.name, email: newUser.email }
    },
  )

  // ── POST /family/access-requests/:id/deny ───────────────────────────────
  fastify.post<{ Params: { id: string } }>(
    '/family/access-requests/:id/deny',
    async (req, reply) => {
      const { tenant_id, user_id } = req.authContext
      const family = await requireOrganizer(tenant_id, user_id)
      if (!family)
        return reply.status(403).send({ error: 'Only the organizer can deny join requests' })

      const declined = await requests.findOne({ id: req.params.id, tenant_id, status: 'pending' })
      const result = await requests.deleteOne({ id: req.params.id, tenant_id, status: 'pending' })
      if (result.deletedCount === 0)
        return reply.status(404).send({ error: 'Join request not found' })
      if (declined?.['email'])
        await blocks.updateOne(
          { tenant_id, email: String(declined['email']).toLowerCase() },
          { $set: { until: new Date(Date.now() + DECLINE_BLOCK_DAYS * 86_400_000) } },
          { upsert: true },
        )

      getAuditLogger()?.fromRequest(
        req,
        'family.join_denied',
        'family_join_request',
        req.params.id,
        {},
      )
      return { denied: true }
    },
  )

  // ── POST /family/invite-code/reset ──────────────────────────────────────
  fastify.post('/family/invite-code/reset', async (req, reply) => {
    const { tenant_id, user_id } = req.authContext
    const family = await requireOrganizer(tenant_id, user_id)
    if (!family)
      return reply.status(403).send({ error: 'Only the organizer can reset the invite code' })

    // invite_code is globally unique across all families (family-group.ts's
    // own index) — retry on the astronomically rare collision rather than
    // fail the whole request over it.
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = generateInviteCode()
      try {
        await groupsFor(tenant_id).updateOne(
          {},
          { $set: { invite_code: code, updated_at: new Date() } },
        )
        getAuditLogger()?.fromRequest(
          req,
          'family.invite_code_reset',
          'family_group',
          family.id,
          {},
        )
        return { inviteCode: code }
      } catch {
        continue
      }
    }
    return reply
      .status(500)
      .send({ error: 'Could not generate a new invite code — please try again' })
  })

  // ── POST /family/members/:id/invite (PRD-123) ───────────────────────────
  // Organizer emails a pending roster member a one-time invite link. This is
  // the reverse of /family/join: instead of a stranger presenting a shared
  // code and the organizer approving, the organizer names the person and the
  // person accepts — and acceptance activates the *existing* roster entry,
  // not a duplicate.
  fastify.post<{ Params: { id: string }; Body: { email?: string; next?: string } }>(
    '/family/members/:id/invite',
    // Organizer-initiated so it doesn't need the tight brute-force limit
    // /family/join gets, but bounded anyway — each send is a real outbound
    // email that could be used to spam an address.
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const { tenant_id, user_id } = req.authContext
      const family = await requireOrganizer(tenant_id, user_id)
      if (!family) return reply.status(403).send({ error: 'Only the organizer can invite members' })

      const member = family.members.find((m) => m.id === req.params.id)
      if (!member) return reply.status(404).send({ error: 'Member not found' })
      // A child's twin is managed by the adults — minors don't get their
      // own credential-bearing login through this flow at all. Checked
      // before status so a pending child reads as "can't have a sign-in"
      // rather than "already active".
      // Role or date of birth (R08): an adult-labelled member who is under 18 is still a minor.
      if (isMinorMember(member))
        return reply.status(400).send({ error: 'Members under 18 cannot have their own sign-in' })
      if (member.status !== 'pending')
        return reply.status(409).send({ error: 'This member is already active' })
      const next = req.body?.next
      if (next !== undefined && (typeof next !== 'string' || !BRIEF_NEXT_RE.test(next)))
        return reply.status(400).send({ error: 'Invalid next page' })

      // Email comes from the roster entry when the organizer set it at
      // member-add time; otherwise it's supplied here and persisted so the
      // roster entry carries it forward.
      const typed = req.body?.email
      const email = (
        (typeof typed === 'string' && typed.trim()) ||
        member.email?.trim() ||
        ''
      ).toLowerCase()
      if (!email || !EMAIL_FORMAT_RE.test(email))
        return reply.status(400).send({ error: 'A valid email is required to send an invite' })

      const users = await getUsersCollection()
      const existingUser = await users.findOne({ email })
      if (existingUser && existingUser.tenant_id !== tenant_id) {
        return reply.status(409).send({ error: 'This email is registered to a different account' })
      }

      const sentToday = await db.collection('family_invite_sends').countDocuments({
        tenant_id,
        created_at: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      })
      if (sentToday >= MAX_INVITES_PER_DAY) {
        return reply
          .status(429)
          .send({ error: 'Daily invitation limit reached for this household. Try again tomorrow.' })
      }

      // One outstanding invite per member: a resend or a new address rotates
      // the token rather than leaving stale claims on the roster entry. A
      // brief-carrying invite to the same address is the exception: each brief
      // shared before they join has its own link, and an earlier one keeps
      // working (up to MAX_LIVE_INVITES_PER_MEMBER). Any of them claims the
      // same entry, accepting one clears the rest, and every waiting share
      // binds on join either way.
      const existing = (await invites
        .find({ tenant_id, member_id: member.id })
        .toArray()) as unknown as FamilyMemberInviteDoc[]
      const keep = new Set(
        next
          ? existing
              .filter((i) => i.email === email && i.expires_at.getTime() > Date.now())
              .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
              .slice(0, MAX_LIVE_INVITES_PER_MEMBER - 1)
              .map((i) => i.id)
          : [],
      )
      const drop = existing.filter((i) => !keep.has(i.id)).map((i) => i.id)
      if (drop.length) await invites.deleteMany({ id: { $in: drop } })
      const token = randomBytes(24).toString('hex')
      // An invite can reach the wrong person (a mistyped address). It says who sent it, so
      // the right person recognises it, and not which family: that is not for a stranger.
      const sender = family.members.find((m) => memberMatchesUser(m, user_id))
      const inviterFirstName = sender?.name.trim().split(/\s+/)[0] || ''
      const invite: FamilyMemberInviteDoc = {
        id: randomUUID(),
        tenant_id,
        member_id: member.id,
        email,
        ...(inviterFirstName ? { invited_by_first_name: inviterFirstName } : {}),
        token: inviteTokenHash(token),
        expires_at: new Date(Date.now() + INVITE_TTL_MS),
        created_at: new Date(),
      }
      await invites.insertOne(invite)
      await db.collection('family_invite_sends').insertOne({ tenant_id, created_at: new Date() })

      if (!member.email) {
        await groupsFor(tenant_id).updateOne(
          { 'members.id': member.id },
          { $set: { 'members.$.email': email, updated_at: new Date() } },
        )
      }

      const appUrl = (process.env['LIFEKEEL_URL'] ?? 'http://localhost:3002').replace(/\/$/, '')
      // A brief shared with this person rides on the invite, so they open one
      // link, set a password, and land on the brief.
      const inviteUrl = `${appUrl}/invite/${token}${next ? `?next=${encodeURIComponent(next)}` : ''}`
      await sendFamilyInviteEmail(email, member.name, inviterFirstName, inviteUrl)

      // Token deliberately absent from audit metadata — it's a live credential.
      getAuditLogger()?.fromRequest(req, 'family.member_invited', 'family_member', member.id, {
        email,
      })
      log.info({ tenantId: tenant_id, memberId: member.id }, 'Family member invite created')

      // invite_url is returned so the organizer can share it manually when
      // no email provider is configured (the email silently no-ops then).
      return reply.status(201).send({
        invited: true,
        emailed: emailConfigured(),
        invite_url: inviteUrl,
      })
    },
  )

  // ── GET /family/invite/:token (PRD-123, public) ─────────────────────────
  // Lets the accept page say who invited them before the recipient commits a
  // password. Reveals only first names — never the family, whether the
  // email is registered, never any financial detail.
  fastify.get<{ Params: { token: string } }>(
    '/family/invite/:token',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const filter = inviteTokenFilter(req.params.token)
      const invite = filter
        ? ((await invites.findOne(filter)) as FamilyMemberInviteDoc | null)
        : null
      if (!invite || invite.expires_at.getTime() < Date.now()) {
        return reply.status(404).send({ error: 'This invite link is invalid or has expired' })
      }
      const family = (await getFamilyGroupsCollection(db).findOne({
        tenant_id: invite.tenant_id,
      })) as FamilyGroupDoc | null
      const member = family?.members.find((m) => m.id === invite.member_id)
      if (!family || !member || member.status !== 'pending') {
        return reply.status(404).send({ error: 'This invite link is invalid or has expired' })
      }
      // Intent 63: resolving the token IS the view — stamp viewed_at so the
      // organizer's roster can move 'Sent' → 'Viewed'. Anonymous timestamp
      // only; nothing else about the opener is recorded. $setOnInsert-style
      // first-view wins: a second open doesn't move the timestamp.
      if (filter && !(invite as { viewed_at?: Date }).viewed_at) {
        // try/catch, not .catch(): a collection shim without updateOne
        // throws synchronously — and a view-stamp failure must never
        // break the accept page either way.
        try {
          await invites.updateOne(filter, { $set: { viewed_at: new Date() } })
        } catch {
          /* view-stamp is best-effort; the resolve still succeeds */
        }
      }
      return {
        member_name: member.name,
        // Who invited them, never which family: whoever holds the link may be the wrong person.
        inviter_name: invite.invited_by_first_name ?? null,
        expires_at: invite.expires_at.toISOString(),
      }
    },
  )

  // ── POST /family/invite/accept (PRD-123, public) ────────────────────────
  // The recipient's one claim on the roster entry: verifies the token, then
  // either creates a login or verifies the password against an existing
  // same-tenant account, and flips the roster entry pending → active with
  // user_id bound. Unlike /family/join this grants access immediately —
  // the trust gate already ran when the organizer issued the invite.
  fastify.post<{ Body: { token?: string; password?: string } }>(
    '/family/invite/accept',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const { token, password } = req.body ?? {}
      const filter = inviteTokenFilter(token)
      if (!filter) return reply.status(400).send({ error: 'Invite token required' })
      if (typeof password !== 'string' || password.length < 8 || password.length > 1024)
        return reply.status(400).send({ error: 'Password must be at least 8 characters' })

      const invite = (await invites.findOne(filter)) as FamilyMemberInviteDoc | null
      if (!invite || invite.expires_at.getTime() < Date.now()) {
        return reply.status(400).send({ error: 'This invite link is invalid or has expired' })
      }
      const family = (await getFamilyGroupsCollection(db).findOne({
        tenant_id: invite.tenant_id,
      })) as FamilyGroupDoc | null
      const member = family?.members.find((m) => m.id === invite.member_id)
      // Already-activated or removed entries reject — a token can't
      // resurrect access after the roster changed.
      if (!family || !member || member.status !== 'pending' || member.user_id) {
        return reply.status(400).send({ error: 'This invite link is invalid or has expired' })
      }
      // Re-checked at acceptance, not only at issue (R08): the member's
      // role or date of birth may have changed since the email went out.
      if (isMinorMember(member)) {
        await invites.deleteOne({ id: invite.id })
        return reply.status(400).send({ error: 'This invite link is invalid or has expired' })
      }

      const users = await getUsersCollection()
      const existingUser = await users.findOne({ email: invite.email })
      let userId: string
      let roles: string[] = ['viewer']
      let needsMfa = false
      if (existingUser) {
        if (existingUser.tenant_id !== invite.tenant_id) {
          return reply
            .status(409)
            .send({ error: 'This email is registered to a different account' })
        }
        // Existing same-tenant account (e.g. previously approved through
        // the join-request flow): the password has to verify against it —
        // the token claims the roster entry, the password proves the
        // account. Wrong password → no link, invite survives for retry.
        const actual = Buffer.from(hashPassword(password, existingUser.salt ?? ''), 'hex')
        const expected = Buffer.from(String(existingUser.password_hash ?? ''), 'hex')
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
          return reply.status(401).send({ error: 'Incorrect password for the existing account' })
        }
        // Said only after the password proved whose account it is.
        if (existingUser.status === 'suspended' || existingUser.status === 'erased')
          return reply.status(403).send({ error: 'User suspended' })
        userId = existingUser.id
        needsMfa = existingUser.mfa_enabled === true
        // A member removed earlier and invited back (R03): the organizer's
        // new invite is what restores access.
        if (existingUser.status === 'removed') {
          await users.updateOne(
            { id: userId },
            { $set: { status: 'active', roles, updated_at: new Date() } },
          )
        } else {
          roles = existingUser.roles ?? roles
        }
      } else {
        const salt = randomBytes(16).toString('hex')
        const newUser: User = {
          id: randomUUID(),
          email: invite.email,
          name: member.name,
          tenant_id: invite.tenant_id,
          password_hash: hashPassword(password, salt),
          salt,
          created_at: new Date(),
          avatar_color: AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)]!,
          roles: ['viewer'],
          status: 'active',
          failed_login_attempts: undefined,
          locked_until: undefined,
          external_id: undefined,
          external_provider: undefined,
          // Invite-accepted account — the emailed token link is the
          // mailbox-ownership proof, same as the join-request path above.
          email_verified: true,
          email_verification_token: undefined,
          email_verification_expires: undefined,
          password_reset_token: undefined,
          password_reset_expires: undefined,
          updated_at: undefined,
        }
        try {
          await users.insertOne(newUser)
        } catch (err) {
          // Two taps on the button: the other request made the account.
          if (!isDuplicateKey(err)) throw err
          return reply.status(409).send({ error: 'This invite is already used. Sign in instead.' })
        }
        userId = newUser.id
      }

      // Activate the EXISTING roster entry in place — `id` stays the stable
      // identity member twins and attributed insights already reference;
      // user_id is the new auth link.
      await groupsFor(invite.tenant_id).updateOne(
        { 'members.id': member.id },
        {
          $set: {
            'members.$.status': 'active',
            'members.$.user_id': userId,
            'members.$.email': invite.email,
            'members.$.joined_at': new Date().toISOString(),
            updated_at: new Date(),
          },
        },
      )
      // Every invite for this entry is spent now, not just the one used.
      await invites.deleteMany({ tenant_id: invite.tenant_id, member_id: member.id })
      await bindBriefSharesToMember(db, invite.tenant_id, member.id, userId)

      getAuditLogger()?.log({
        tenant_id: invite.tenant_id,
        user_id: userId,
        action: 'family.member_invite_accepted',
        resource_type: 'family_member',
        resource_id: member.id,
        metadata: {},
        ip: req.ip,
        user_agent: req.headers['user-agent'] ?? '',
        timestamp: new Date(),
      })
      log.info(
        { tenantId: invite.tenant_id, memberId: member.id, userId },
        'Family member invite accepted',
      )

      // An account with an authenticator app still needs its code: the invite
      // proves the mailbox and the password, not the second factor.
      if (needsMfa && auth) {
        const mfaToken = await auth.sign(
          { sub: userId, tenant_id: invite.tenant_id, roles, mfa_pending: true },
          '5m',
        )
        return { accepted: true, mfa_required: true, mfa_token: mfaToken }
      }

      // Sign them straight in — mirrors signup/login's return shape.
      const sessionToken = auth
        ? await auth.sign({ sub: userId, tenant_id: invite.tenant_id, roles })
        : undefined
      if (sessionToken) setSessionCookie(reply, sessionToken, 7 * 24 * 60 * 60)
      return {
        accepted: true,
        token: sessionToken,
        // Accepting via the emailed link proved mailbox ownership — the
        // client carries it forward instead of prompting to re-verify.
        user: { id: userId, email: invite.email, name: member.name, email_verified: true },
      }
    },
  )
}
