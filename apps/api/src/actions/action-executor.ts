/**
 * Action Executor — runs the recommended actions on an approved insight.
 *
 * Maps free-text action strings to executable connector calls using
 * keyword matching + a structured action registry.
 *
 * Architecture:
 *   1. Parse each action string into an ActionIntent (type + params)
 *   2. Look up the tenant's connected connector for that action type
 *   3. Execute via ConnectorActionExecutor (already wired in platform)
 *   4. Record each execution as an ActionReceipt in MongoDB — idempotently:
 *      a receipt's payload_hash (insight + action content) is unique per
 *      tenant+insight, so re-running execute() for the same insight (e.g.
 *      via POST /insights/:id/retry-execution after a partial failure)
 *      skips any action that already has an 'executed'/'execution_skipped'
 *      receipt and only re-dispatches the ones that previously failed.
 *   5. Return a summary of succeeded / failed actions
 *
 * Supported action types (keyword → intent):
 *   "send * reminder"   → send_email (to the approver, platform mail)
 *   "send * whatsapp"   → send_whatsapp (via Twilio)
 *   "escalate *"        → send_email with escalation flag
 *   "tag customer *"    → crm_tag
 *   Anything else       → log_only (recorded but not executed)
 *
 * Dry-run mode: set dryRun=true to record what would happen without executing.
 *
 * KEEL-002 (2026-09-13): money-moving and public-publishing action types —
 * stripe_refund, stripe_pause, xero_credit_note, post_linkedin,
 * post_twitter — were deleted outright. POST /insights/:id/approve called
 * this executor unconditionally from a generic "Approve" click, with the
 * action type picked by regex keyword-matching an insight's free-text
 * label — meaning approving an insight could trigger a real Stripe refund,
 * cancel a live subscription, or publish publicly to LinkedIn/Twitter with
 * no per-action confirmation naming the exact side effect, amount, or
 * recipient. This is precisely the class of risk SECURITY.md already used
 * to justify deleting the old WorkflowEngine outright; this executor was
 * left wired into a currently-shipped route. See SECURITY.md for the full
 * writeup. send_email/send_whatsapp/crm_tag were kept — communication and
 * CRM-tagging, not money-moving or public-publishing, and not what this
 * finding was about.
 */

import type { Db, Collection } from 'mongodb'
import { decryptEnveloped } from '../crypto/envelope.js'
import type { Insight } from '@lifekeel/engine'
import type { ActionReceipt, ActionReceiptOutcome } from '@lifekeel/workflows'
import { formatMoney, type Currency } from '@lifekeel/platform'
import sgMail from '@sendgrid/mail'
import { randomUUID, createHash } from 'node:crypto'
import { resolveAlertEmail } from '../delivery/alert-email.js'
import { emailConfigured, emailFromAddress } from '../email/transport.js'

export type ActionType = 'send_email' | 'send_whatsapp' | 'crm_tag' | 'log_only'

export interface ActionIntent {
  type: ActionType
  label: string // original action string
  params: Record<string, unknown>
}

export type { ActionReceipt }

export interface ExecutionSummary {
  insight_id: string
  receipts: ActionReceipt[]
  succeeded: number
  failed: number
  skipped: number
  /** Receipts still claimed by another in-flight dispatcher — outcome not yet known. */
  pending: number
}

/**
 * How long a 'pending' dispatch claim can go without an outcome write before
 * it's treated as a crashed dispatch (→ execution_ambiguous). Must exceed
 * the slowest realistic provider call, including SDK-level retries.
 */
const ACTION_CLAIM_STALE_MS = 2 * 60 * 1000

/**
 * Classifies a dispatch failure by retryability, mirroring the distinction
 * ConnectorActionExecutor (@lifekeel/workflows) already models for
 * connector calls: a 4xx or a "not connected"/config error is definite —
 * retrying won't help until the underlying cause is fixed — while a 5xx,
 * timeout, or network error is ambiguous and may be worth retrying as-is.
 */
function classifyDispatchError(
  err: unknown,
): Extract<ActionReceiptOutcome, 'execution_failed' | 'execution_ambiguous'> {
  // Mail transports carry the provider's HTTP status as a numeric `code`.
  const code = (err as { code?: unknown } | null)?.code
  if (typeof code === 'number' && code >= 100 && code < 600)
    return code >= 500 ? 'execution_ambiguous' : 'execution_failed'
  const message = `${typeof code === 'string' ? code : ''} ${err instanceof Error ? err.message : String(err)}`
  const statusMatch = message.match(/\b([1-5]\d{2})\b/)
  if (statusMatch) return Number(statusMatch[1]) >= 500 ? 'execution_ambiguous' : 'execution_failed'
  if (/timeout|ETIMEDOUT|ECONNRESET|network/i.test(message)) return 'execution_ambiguous'
  return 'execution_failed'
}

// ── Action intent classifier ──────────────────────────────────────────────────
// Simple keyword rules — no LLM needed for this classification.

const ACTION_PATTERNS: Array<{ pattern: RegExp; type: ActionType }> = [
  { pattern: /send.*whatsapp|whatsapp.*message/i, type: 'send_whatsapp' },
  { pattern: /send.*email|email.*remind|personalised.*remind/i, type: 'send_email' },
  { pattern: /escalate|cc.*manager|notify.*team/i, type: 'send_email' },
  { pattern: /tag.*customer|crm.*tag|label.*contact/i, type: 'crm_tag' },
]

function classifyAction(label: string): ActionType {
  for (const { pattern, type } of ACTION_PATTERNS) {
    if (pattern.test(label)) return type
  }
  return 'log_only'
}

// PRD-116: a detector-declared intent is authoritative over keyword
// classification for its label — "Email me a reminder before this renews"
// means send_email because the rule *said so*, not because the regex
// happened to match. Free-text actions with no declared intent still
// classify the old way (advisory strings → log_only).
interface DeclaredIntent {
  type: ActionType
  label: string
  params?: Record<string, unknown>
}

function intentsFor(actions: string[], declared: DeclaredIntent[] | undefined): ActionIntent[] {
  const intents = (declared ?? []).map((i) => ({
    type: i.type,
    label: i.label,
    params: i.params ?? {},
  }))
  const declaredLabels = new Set(intents.map((i) => i.label))
  for (const label of actions) {
    if (!declaredLabels.has(label)) {
      intents.push({ type: classifyAction(label), label, params: {} })
    }
  }
  return intents
}

// ── Action preview ────────────────────────────────────────────────────────────
// The human-facing "what will actually happen" description of each action on an
// insight. GET /insights/:id/action-preview renders this on the approval-gate
// screen before a human approves — it MUST stay the same classification the
// executor itself uses (both call classifyAction), or the gate would be
// describing a different action than the one that runs.

export interface ActionPreview {
  label: string
  type: ActionType
  /** true when approval dispatches to an external provider (email/Twilio/CRM). */
  external: boolean
  /** Plain-language consequence shown on the approval gate. */
  summary: string
}

const ACTION_TYPE_EFFECTS: Record<ActionType, { external: boolean; summary: string }> = {
  send_email: {
    external: true,
    summary: 'Sends a real email to your own account address',
  },
  send_whatsapp: { external: true, summary: 'Sends a real WhatsApp message via Twilio' },
  crm_tag: { external: true, summary: 'Adds a tag to a contact in your connected CRM' },
  log_only: {
    external: false,
    summary: 'Recorded as done — nothing is sent or changed automatically',
  },
}

export function previewActions(labels: string[], declared?: DeclaredIntent[]): ActionPreview[] {
  return intentsFor(labels, declared).map((intent) => {
    const effect = ACTION_TYPE_EFFECTS[intent.type]
    return {
      label: intent.label,
      type: intent.type,
      external: effect.external,
      summary: effect.summary,
    }
  })
}

// ── ActionExecutor ────────────────────────────────────────────────────────────

export class ActionExecutor {
  private col: Collection<ActionReceipt>

  constructor(private readonly db: Db) {
    this.col = db.collection<ActionReceipt>('action_receipts')
    this.col.createIndex({ insight_id: 1 }).catch(() => {})
    this.col.createIndex({ tenant_id: 1, executed_at: -1 }).catch(() => {})
    // Idempotency key — see db.ts's getReceiptsCollection for the canonical
    // creation; duplicated here defensively since ActionExecutor can be
    // constructed with its own injected Db before that path ever runs.
    this.col
      .createIndex({ tenant_id: 1, insight_id: 1, payload_hash: 1 }, { unique: true })
      .catch(() => {})
  }

  async execute(
    insight: Insight,
    tenantId: string,
    opts: { dryRun?: boolean; approvedBy?: string; approvedVia?: string } = {},
  ): Promise<ExecutionSummary> {
    const { dryRun = false } = opts
    const receipts: ActionReceipt[] = []

    for (const intent of intentsFor(
      insight.actions,
      insight.action_intents as DeclaredIntent[] | undefined,
    )) {
      const receipt = await this.runAction({
        insight,
        tenantId,
        intent: { ...intent, params: { ...intent.params, approved_by: opts.approvedBy } },
        dryRun,
        approvedBy: opts.approvedBy,
        approvedVia: opts.approvedVia,
      })
      receipts.push(receipt)
    }

    return {
      insight_id: insight.id,
      receipts,
      succeeded: receipts.filter(
        (r) => r.outcome === 'executed' || r.outcome === 'execution_skipped',
      ).length,
      failed: receipts.filter(
        (r) => r.outcome === 'execution_failed' || r.outcome === 'execution_ambiguous',
      ).length,
      skipped: receipts.filter((r) => r.outcome === 'execution_skipped').length,
      pending: receipts.filter((r) => r.outcome === 'pending').length,
    }
  }

  /** Return all action receipts for an insight (for the approve response + audit). */
  async getReceipts(insightId: string): Promise<ActionReceipt[]> {
    return this.col.find({ insight_id: insightId }).sort({ executed_at: 1 }).toArray()
  }

  // ── Private: execute a single intent ─────────────────────────────────────────

  private async runAction(opts: {
    insight: Insight
    tenantId: string
    intent: ActionIntent
    dryRun: boolean
    approvedBy?: string
    approvedVia?: string
  }): Promise<ActionReceipt> {
    const { insight, tenantId, intent, dryRun } = opts
    const payloadHash = createHash('sha256')
      .update(
        JSON.stringify({
          insight_id: insight.id,
          action_label: intent.label,
          action_type: intent.type,
        }),
      )
      .digest('hex')

    // Claim-before-dispatch: the 'pending' receipt is written BEFORE the
    // provider call, and the unique index on (tenant_id, insight_id,
    // payload_hash) makes the insert an atomic claim — exactly one caller
    // wins. The old order (dispatch, then insert) had a crash window: a
    // process that died after the provider succeeded but before the insert
    // left no record, so the next retry dispatched again. A crash now
    // leaves a 'pending' receipt; once it's older than CLAIM_STALE_MS the
    // next caller marks it 'execution_ambiguous' — outcome unknown, needs
    // reconciliation — rather than blindly re-dispatching.
    const claim: ActionReceipt = {
      id: randomUUID(),
      insight_id: insight.id,
      tenant_id: tenantId,
      action_label: intent.label,
      action_type: intent.type,
      outcome: 'pending',
      executed_at: new Date(),
      claimed_at: new Date(),
      attempts: 1,
      dry_run: dryRun,
      payload_hash: payloadHash,
      approved_by: opts.approvedBy,
      approved_via: opts.approvedVia,
    }

    try {
      await this.col.insertOne(claim)
      return await this.dispatchClaim(claim, intent, insight, dryRun)
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err
    }

    const existing = await this.col.findOne({
      tenant_id: tenantId,
      insight_id: insight.id,
      payload_hash: payloadHash,
    })
    if (!existing) return claim // index raced; another writer owns it — return our claim view

    switch (existing.outcome) {
      case 'executed':
        return existing
      case 'execution_skipped': {
        // A dry-run skip is a simulation record, not a real side effect —
        // it must not suppress a later live execution of the same action
        // (previously a dry_run receipt permanently turned approve+send
        // into a no-op for that insight). A live run supersedes it.
        if (existing.dry_run && !dryRun) {
          const removed = await this.col.deleteOne({
            id: existing.id,
            outcome: 'execution_skipped',
          })
          if (removed.deletedCount === 1) return this.runAction(opts)
        }
        return existing
      }
      case 'pending': {
        const claimedAt = new Date(existing.claimed_at ?? existing.executed_at).getTime()
        if (Date.now() - claimedAt < ACTION_CLAIM_STALE_MS) {
          return existing // another worker is mid-dispatch — defer to it
        }
        // Stale claim: the dispatcher crashed between provider call and
        // outcome write (or before it). Record the ambiguity; never
        // auto-redispatch a side effect whose outcome is unknown.
        const marked = (await this.col.findOneAndUpdate(
          { id: existing.id, outcome: 'pending' },
          {
            $set: {
              outcome: 'execution_ambiguous',
              outcome_reason: 'dispatch claim expired — provider outcome unknown',
            },
          },
          { returnDocument: 'after' },
        )) as ActionReceipt | null
        return marked ?? existing
      }
      default: {
        // execution_failed / execution_ambiguous — this is the retry path.
        // Atomically transition to 'pending' so a second concurrent retry
        // loses the claim instead of double-dispatching.
        const reclaimed = (await this.col.findOneAndUpdate(
          { id: existing.id, outcome: { $in: ['execution_failed', 'execution_ambiguous'] } },
          {
            $set: {
              outcome: 'pending',
              claimed_at: new Date(),
              executed_at: new Date(),
              dry_run: dryRun,
              approved_by: opts.approvedBy,
              approved_via: opts.approvedVia,
            },
            $inc: { attempts: 1 },
            $unset: { outcome_reason: '' },
          },
          { returnDocument: 'after' },
        )) as ActionReceipt | null
        if (!reclaimed) {
          return ((await this.col.findOne({ id: existing.id })) as ActionReceipt | null) ?? existing
        }
        return this.dispatchClaim(reclaimed, intent, insight, dryRun)
      }
    }
  }

  /** Dispatch a claimed action and record the final outcome on its receipt. */
  private async dispatchClaim(
    claim: ActionReceipt,
    intent: ActionIntent,
    insight: Insight,
    dryRun: boolean,
  ): Promise<ActionReceipt> {
    let outcome: ActionReceipt['outcome']
    let reason: string | undefined
    if (dryRun) {
      outcome = 'execution_skipped'
      reason = 'dry_run'
    } else if (intent.type === 'log_only') {
      outcome = 'execution_skipped'
      reason = 'log_only'
    } else {
      try {
        await this.dispatch(intent, insight, claim.tenant_id)
        outcome = 'executed'
      } catch (err) {
        outcome = classifyDispatchError(err)
        reason = String(err)
      }
    }
    const final = (await this.col.findOneAndUpdate(
      { id: claim.id, outcome: 'pending' },
      { $set: { outcome, executed_at: new Date(), ...(reason ? { outcome_reason: reason } : {}) } },
      { returnDocument: 'after' },
    )) as ActionReceipt | null
    return final ?? { ...claim, outcome, ...(reason ? { outcome_reason: reason } : {}) }
  }

  // ── Dispatch to connector ─────────────────────────────────────────────────────

  private async dispatch(intent: ActionIntent, insight: Insight, tenantId: string): Promise<void> {
    switch (intent.type) {
      case 'send_email':
        await this.sendEmail(intent, insight, tenantId)
        break
      case 'send_whatsapp':
        await this.sendWhatsApp(intent, insight, tenantId)
        break
      case 'crm_tag':
        await this.crmTag(intent, insight, tenantId)
        break
      default:
      // log_only — already handled
    }
  }

  // ── Action implementations ────────────────────────────────────────────────────
  // Each fetches the tenant's connector credential and calls the provider API.
  // Credentials are retrieved from connector_credentials collection (AES-256-GCM encrypted).

  /**
   * Always a self-send: the person who approved gets the email. Goes through
   * the platform mail transport. Families cannot connect their own SendGrid
   * account, so a tenant credential would never exist.
   */
  private async sendEmail(intent: ActionIntent, insight: Insight, tenantId: string): Promise<void> {
    if (!emailConfigured()) throw new Error('Email is not configured')
    const to = await this.approverEmail(tenantId, intent.params['approved_by'])
    if (!to) throw new Error('No email address on file for the person who approved this')

    const apiKey = process.env['SENDGRID_API_KEY']
    if (apiKey) sgMail.setApiKey(apiKey)
    const impact = this.impactLine(insight)
    await sgMail.send({
      to,
      from: { email: emailFromAddress() ?? 'insights@lifekeel.co.uk', name: 'LifeKeel' },
      subject: `Your reminder: ${intent.label}`,
      text: [insight.reasoning, `You approved: ${intent.label}`, impact]
        .filter(Boolean)
        .join('\n\n'),
    })
  }

  private impactLine(insight: Insight): string | null {
    const low = insight.estimated_impact_low
    const high = insight.estimated_impact_high
    if (typeof low !== 'number' || typeof high !== 'number' || high <= 0) return null
    const currency = ((insight as { currency?: string }).currency ?? 'GBP') as Currency
    return `Estimated size of the gap: ${formatMoney(Math.round(low), currency)} to ${formatMoney(Math.round(high), currency)}`
  }

  private async sendWhatsApp(
    intent: ActionIntent,
    insight: Insight,
    tenantId: string,
  ): Promise<void> {
    const creds = await this.getCredential(tenantId, 'twilio')
    if (!creds?.account_sid || !creds?.auth_token) throw new Error('Twilio not connected')

    const sid = await decryptEnveloped(this.db, creds.account_sid as string)
    const token = await decryptEnveloped(this.db, creds.auth_token as string)
    const toPhone = creds.whatsapp_to as string | undefined
    if (!sid || !token || !toPhone) throw new Error('Twilio WhatsApp config incomplete')

    const body = new URLSearchParams({
      From: `whatsapp:${creds.whatsapp_from as string}`,
      To: `whatsapp:${toPhone}`,
      Body: `${intent.label}: ${insight.reasoning.slice(0, 200)}`,
    })
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}` },
      body,
    })
    if (!res.ok) throw new Error(`Twilio ${res.status}: ${await res.text()}`)
  }

  private async crmTag(_intent: ActionIntent, insight: Insight, tenantId: string): Promise<void> {
    const creds = await this.getCredential(tenantId, 'hubspot')
    if (!creds?.api_key) throw new Error('HubSpot not connected')
    const apiKey = await decryptEnveloped(this.db, creds.api_key as string)
    const contactId = insight.confidence_breakdown.evidence_refs[0]
    if (!apiKey || !contactId) throw new Error('No HubSpot contact ID in evidence_refs')
    const res = await fetch(`https://api.hubapi.com/crm/v3/objects/contacts/${contactId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        properties: {
          lifekeel_insight: insight.hypothesis,
          lifekeel_insight_at: new Date().toISOString(),
        },
      }),
    })
    if (!res.ok) throw new Error(`HubSpot ${res.status}: ${await res.text()}`)
  }

  // ── Helpers ───────────────────────────────────────────────────────────────────

  private async getCredential(
    tenantId: string,
    connectorId: string,
  ): Promise<Record<string, unknown> | null> {
    return this.db
      .collection('connector_credentials')
      .findOne({ tenant_id: tenantId, connector_id: connectorId }) as Promise<Record<
      string,
      unknown
    > | null>
  }

  /**
   * The approver's own account address, or the household alert address when the
   * approver has none. Never an internal LifeKeel mailbox: this is family text.
   */
  private async approverEmail(tenantId: string, approvedBy: unknown): Promise<string | null> {
    if (typeof approvedBy === 'string' && approvedBy) {
      const user = (await this.db
        .collection('users')
        .findOne({ tenant_id: tenantId, id: approvedBy }, { projection: { email: 1 } })) as {
        email?: string
      } | null
      if (user?.email) return user.email
    }
    return resolveAlertEmail(this.db, tenantId)
  }
}
