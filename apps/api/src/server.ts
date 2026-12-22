import './env.js'
import { installMailpitTransport } from './dev/mailpit.js'
import { getDb as getStagingDb } from './db.js'
import {
  installStagingMailSink,
  registerStagingMailRoutes,
  resolveStagingSink,
} from './staging/mail-sink.js'
import { registerStagingControlRoutes } from './staging/test-controls.js'
import { installResendTransport } from './email/transport.js'

/**
 * LifeKeel API Server — Fastify
 *
 * A full copy of kairos-ai's apps/api, trimmed to what LifeKeel (apps/web)
 * actually calls plus the marketing surfaces (blog, case studies, growth
 * events) that support self-serve growth. See SECURITY.md for the full
 * list of routes/crons/packages removed and why.
 *
 * Packages wired together:
 *   @lifekeel/engine    — evaluate detectors (family_* only) on incoming events
 *   @lifekeel/pipeline  — connector data ingestion (email/Gmail)
 *   @lifekeel/workflows — connector credential/OAuth plumbing, schema registry
 *   @lifekeel/platform  — JWT auth, money utilities, telemetry
 *
 * Route map (registered further down — search "Modular route handlers"):
 *   /auth/*, /connectors/*, /family*, /documents*, /billing/*, /inbox*,
 *   /insights, /blog/*, /case-studies, /growth/*, /metrics
 *   GET  /health              — server liveness (unauthenticated)
 */

import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import cors from '@fastify/cors'
import rateLimit from '@fastify/rate-limit'
import { Redis } from 'ioredis'
import { isDevOrTest, rootSigningSecret } from './auth/signing-key.js'
import { revokeSessionToken } from './auth/session-revocation.js'
import { authenticateSession } from './auth/session-gate.js'
import { redactUrl, scrubSecrets } from './observability/redact.js'
import { apiDocsEnabled, collectBootGuards } from './security/boot-guard-registry.js'
import { registerTurnstile, turnstileConfig } from './security/turnstile.js'
import { openPrefixes } from './security/public-routes.js'
import {
  authorizationAction,
  authorizationResource,
  demoMayNotUse,
} from './security/authorization.js'
import { registerJsonBodyParser } from './security/json-body.js'
import multipart from '@fastify/multipart'
import helmet from '@fastify/helmet'
import compress from '@fastify/compress'
import sensible from '@fastify/sensible'
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
import { ZodTypeProvider, jsonSchemaTransform } from 'fastify-type-provider-zod'
import { Engine, type Insight, setSchemaRegistry } from '@lifekeel/engine'
import { ConnectorLoader, EventGenerator } from '@lifekeel/pipeline'
import {
  AuthService,
  canPerform,
  extractBearerToken,
  getAllCircuitBreakers,
  validateLicenseKey,
  createLogger,
  initTelemetry,

  LlmResponseCache,
  MongoLlmCacheStore,
  LlmBudgetGuard,
  LocalEmbeddingProvider} from '@lifekeel/platform'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { registerInsightRoutes } from './routes/insights.js'
import {
  recordApiRequest,
  registerMetricsRoutes,
  recordLlmCacheHitMiss,
  buildFeatureHashScorerMetrics,
} from './routes/metrics.js'
import { initAuditLogger } from './audit/audit-log.js'
import { registerAuthUserRoutes } from './routes/auth-users.js'
import { registerAuthOtpRoutes } from './routes/auth-otp.js'
import { ensureOtpIndexes } from './auth/otp.js'
import {
  clearSessionCookie,
  isOriginAllowedForCookieAuth,
  readSessionCookie,
} from './auth/session-cookie.js'
import { registerSocialAuthRoutes } from './routes/auth-social.js'
import {
  ScoreCalibrator,
  IntentClassifier,
  NoveltyTracker,
  ChangePointDetector,
  FeatureHashScorer,
  TenantLevelScorer,
} from '@lifekeel/engine'
import { ApiLlmScorer } from './llm-scorer.js'
import { registerConnectorCredentialRoutes } from './routes/connector-credentials.js'
import { DeliveryRouter } from './delivery/delivery-router.js'
import { createMoveJudge } from './delivery/move-judge.js'
import { localDecisionFromEnv } from './local-model.js'
import { initTaskGateway, taskLlmFor, taskDecideFor } from './ai/task-gateway.js'
import { connectorSchemaRegistry } from '@lifekeel/workflows'
import { queueManager } from './queue/QueueManager.js'
import { startBackgroundWork } from './boot/background-work.js'
import { registerDocumentUploadRoutes } from './routes/documents-uploads.js'
import { ensureQuotaIndexes } from './documents/quota.js'
import { ensureDeletionIndexes } from './documents/deletion.js'
import { ensureVaultPurgeIndexes } from './documents/vault-purge.js'
import { assertDocumentsSchemaFloor } from './documents/storage.js'
import { getScheduledJob, cronTriggerAuthorized } from './jobs/scheduled-crons.js'
import { ensureSpendIndexes } from './spend-ledger.js'
import { ensureTenantKeyIndexes } from './crypto/envelope.js'
import { registerApiVersioning, rewriteVersionedUrl } from './api-versioning.js'
import { registerBillingRoutes } from './routes/billing.js'
import { registerBlogRoutes } from './routes/blog.js'
import { deploymentConfig, logDeploymentMode } from './config/deployment.js'
import {
  addSandboxContext,
  sandboxMiddleware,
  sandboxWriteMiddleware,
} from './middleware/sandbox.js'
import { registerCaseStudyRoutes } from './routes/case-studies.js'
import { registerDocumentRoutes } from './routes/documents.js'
import { registerVaultRoutes } from './routes/vault.js'
import { registerAuditLogRoutes } from './routes/audit-log.js'
import { registerAutomationSettingsRoutes } from './routes/automation-settings.js'
import { registerAccountRoutes } from './routes/account.js'
import { registerFamilyConnectorRoutes } from './routes/family-connectors.js'
import { registerFamilyGroupRoutes } from './routes/family-group.js'
import { registerFamilyJoinRoutes } from './routes/family-join.js'
import { registerReferralRoutes } from './routes/referrals.js'
import { registerGrowthEventRoutes } from './routes/growth-events.js'
import { registerMarketingCardRoutes } from './routes/marketing-card.js'
import { registerEmergencySheetRoutes } from './routes/emergency-sheet.js'
import { registerFamilyFinancialProfileRoutes } from './routes/family-financial-profile.js'
import { registerLifeEventRoutes } from './routes/life-events.js'
import { registerFamilyInboxRoutes } from './routes/family-inbox.js'
import { registerPushRoutes } from './routes/push.js'
import { registerReminderRoutes } from './routes/reminders.js'
import { registerMarketingPostRoutes } from './routes/marketing-posts.js'
import { ensureAutopilotIndexes } from './operator/autopilot.js'
import { ensureRevenueIndexes } from './marketing/revenue.js'
import { ensureMarketingSpendIndexes } from './marketing/spend.js'
import { registerOperatorRoutes } from './routes/operator.js'
import { registerOperatorStripeRoutes } from './routes/operator-stripe.js'
import { getPlatformConfig, registerPublicStatusRoute } from './operator/platform-config.js'
import { registerDetectorEvalRoutes, detectorEvalDir } from './routes/detector-evals.js'
import { registerFamilyFreshnessRoutes } from './routes/family-freshness.js'
import { registerPerceivedProtectionRoutes } from './routes/perceived-protection.js'
import { registerAiDisclosureRoutes } from './routes/ai-disclosure.js'
import { registerTrustRoutes } from './routes/trust.js'
import { registerFamilyChannelRoutes } from './routes/family-channels.js'
import { registerOperatorRetentionRoutes } from './routes/operator-retention.js'
import { registerOperatorDeletionRoutes } from './routes/operator-deletion.js'
import { registerOperatorEngineRoutes } from './routes/operator-engine.js'
import { registerAssistantRoutes } from './routes/assistant.js'
import { registerKeelRoutes } from './keel-agent/routes.js'
import { registerSupportRoutes } from './routes/support.js'
import { registerFamilyReadinessRoutes } from './routes/family-readiness.js'
import { registerFamilyScenarioRoutes } from './routes/family-scenarios.js'
import { registerFamilyBriefRoutes } from './routes/family-briefs.js'
import { registerHouseholdObligationRoutes } from './routes/household-obligations.js'
import { registerClaimPacketRoutes } from './routes/family-claim-packet.js'
import { registerEmployerCoverRoutes } from './routes/family-employer-cover.js'
import { registerFamilyDomainRoutes } from './routes/family-domains.js'
import { registerFamilyFeedRoutes } from './routes/family-feed.js'
import { registerFamilyNotificationRoutes } from './routes/family-notifications.js'
import { registerMemberTwinRoutes } from './routes/member-twin.js'
import { registerFamilyContinuityRoutes } from './routes/family-continuity.js'
import { registerFamilyCashflowRoutes } from './routes/family-cashflow.js'
import { registerFamilyResilienceRoutes } from './routes/family-resilience.js'
import { registerFamilyBusinessesRoutes } from './routes/family-businesses.js'
import { registerFamilyPoliciesRoutes } from './routes/family-policies.js'
import { registerFamilyFiguresRoutes } from './routes/family-figures.js'
import { registerMcpRoutes } from './mcp/resilience-mcp.js'
import { registerFamilyLearningRoutes } from './routes/family-learning.js'
import { learningGate } from './learning/gate.js'
import { registerFamilyAssetRoutes } from './routes/family-assets.js'
import { registerFamilyLegacyRoutes } from './routes/family-legacy.js'
import { registerFamilyReceiptRoutes } from './routes/family-receipts.js'
import { registerFamilyScopeContractRoutes } from './routes/family-scope-contracts.js'
import { ensureScopeContractIndexes } from './family/scope-contracts.js'
import { registerMarketingPlanRoutes } from './routes/marketing-plan.js'
import { registerMarketingBankRoutes } from './routes/marketing-bank.js'
import { registerMarketingStandingRoutes } from './routes/marketing-standing.js'
import { registerMarketingSearchRoutes } from './routes/marketing-search.js'
import { registerMarketingProfileRoutes } from './routes/marketing-profiles.js'
import { registerLeadRoutes } from './routes/leads.js'
import { registerHeartbeatUnsubscribeRoutes } from './routes/heartbeat-unsubscribe.js'
import { registerSendgridWebhookRoutes } from './routes/webhooks-sendgrid.js'
import { registerResendWebhookRoutes } from './routes/webhooks-resend.js'
import { sendOpsAlert } from './operator/ops-alerts.js'
import { registerFamilySignalSchemas } from './family/family-signal-schemas.js'

// Inject the connector schema registry so the engine can validate event schema compatibility.
setSchemaRegistry(connectorSchemaRegistry)
// Register family.* signal schemas so persistSignal's validation doesn't
// log "No schema registered" for every financial-profile evaluation.
registerFamilySignalSchemas()

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '../../..')

// ─── Bootstrap ────────────────────────────────────────────────────────────────

await initTelemetry('lifekeel-api')

const log = createLogger({ service: 'api', version: process.env['npm_package_version'] ?? '0.0.0' })

// Mailpit (dev capture) wins over any real provider; Resend takes over
// sgMail.send when RESEND_API_KEY is set, SendGrid stays the default.
// The staging sink (staging only, refuses to start anywhere else) wins over all.
const STAGING_SINK = resolveStagingSink() !== null
if (STAGING_SINK) installStagingMailSink(getStagingDb)
else if (!installMailpitTransport()) installResendTransport()

// These are instantiated before MongoDB connects — they degrade gracefully
// when DB is unavailable (calibrator/thresholds use identity/fallback values)
let scoreCalibrator: ScoreCalibrator | undefined
let intentClassifier: IntentClassifier | undefined
let noveltyTracker: NoveltyTracker | undefined
let changePointDetector: ChangePointDetector | undefined
let featureHashScorer: FeatureHashScorer | undefined
let tenantLevelScorer: TenantLevelScorer | undefined
// Captures persistAndDeliverInsights (defined inside the Mongo-connect try
// block below) so routes registered later, outside that try block, where
// `app` exists, can reuse the same persist+deliver hook.
let insightsDeliveryHook: ((insights: Insight[], tenantId: string) => Promise<void>) | undefined

// Engine is created before DB connects — calibrator is set after DB is ready
// (engine.options is mutable; we assign it before the first evaluate() call)
const engine = new Engine({
  detectorsDir: path.join(ROOT, 'detectors'),
  hotReload: process.env['NODE_ENV'] === 'development',
  strictValidation: process.env['NODE_ENV'] === 'production',
})

const connectorLoader = new ConnectorLoader()
const eventGenerator = new EventGenerator()
// Throws outside dev/test when JWT_SECRET is missing or short (R41).
const auth = new AuthService(rootSigningSecret())
if (process.env['LIFEKEEL_LICENSE_KEY'] && process.env['LIFEKEEL_LICENSE_PUBLIC_KEY']) {
  const license = await validateLicenseKey(
    process.env['LIFEKEEL_LICENSE_KEY'],
    process.env['LIFEKEEL_LICENSE_PUBLIC_KEY'],
  )
  if (license.expired && !license.grace_period) process.env['LIFEKEEL_EDITION'] = 'busl'
}
// LLM access is task-governed (intent 01): every model call resolves a
// policy from definitions/ai-tasks.yaml via taskLlmFor/taskDecideFor.

// MongoDB-backed app database (shares the singleton client from db.ts) —
// "workflowDb" is a legacy name from before the workflow engine was removed;
// it's really just the app's main Db handle, used throughout this file.
import { getMongoClient, closeDb } from './db.js'
let workflowDb!: import('mongodb').Db
let deliveryRouter: DeliveryRouter | undefined

try {
  const mongoClient = await getMongoClient()
  workflowDb = mongoClient.db(process.env['MONGODB_DB'] ?? 'lifekeel')
  // Load the AI task registry before any model path is wired — production
  // fails closed on unknown task_ids from here on (intent 01).
  initTaskGateway(workflowDb)
  // Self-hosted judge model (infra/local-judge): when configured, no insight text
  // is sent to a cloud LLM and the judge spends no tokens.
  const localModelConfigured = Boolean(process.env['LOCAL_JUDGE_BASE_URL'])
  log.info(
    {
      judge: localModelConfigured
        ? process.env['JUDGE_SHADOW'] === 'true'
          ? 'cloud-with-local-shadow'
          : 'local'
        : 'llm',
    },
    'Move judge backend',
  )
  deliveryRouter = new DeliveryRouter(
    workflowDb,
    createMoveJudge(
      taskLlmFor('insight.delivery_judge.v1'),
      workflowDb,
      taskDecideFor('insight.delivery_judge.v1', localDecisionFromEnv('judge')),
      {
        shadow: process.env['JUDGE_SHADOW'] === 'true',
      },
    ),
  )
  // SERVICE_ROLE splits deployable units off the same image (Stage B7):
  //   api   — HTTP only; no crons, queue consumers, or schedulers, so a bad
  //           API deploy or a wedged cron can't take down the other's half
  //   jobs  — background work only (still listens for Cloud Run health; deploy
  //           with internal ingress)
  //   all   — everything (default: local dev and the current single service)
  // The roles share one process shape intentionally — routes may publish to
  // the queue (queueManager.connect() runs in every role), only consumers
  // and timers are gated.
  const serviceRole = process.env['SERVICE_ROLE'] ?? 'all'
  // Intent 92: timers and queue consumers only run in a long-lived process.
  // The api role registers every job for Cloud Scheduler
  // (/internal/cron/<name>) but starts no timers; jobs/all keep the inline
  // timers for local dev. Queue consumers need a persistent process, so the
  // api role only runs them when explicitly opted in.
  const timersEnabled = serviceRole !== 'api' || process.env['INLINE_CRONS'] === 'on'
  const consumersEnabled = serviceRole !== 'api' || process.env['QUEUE_CONSUMERS'] === 'on'
  if (serviceRole === 'api') {
    log.info({}, 'SERVICE_ROLE=api — jobs registered for Cloud Scheduler, no inline timers')
  }

  // Indexes run in every role: routes also read/write spend_events and
  // tenant_keys. (The cron-lock index lives inside the gate below — only
  // the jobs role fires crons.)
  await ensureSpendIndexes(workflowDb)
  ensureTenantKeyIndexes(workflowDb) // per-tenant DEK store (B4)
  await ensureOtpIndexes(workflowDb) // email OTP chains and send budgets
  await ensureQuotaIndexes(workflowDb) // shared upload reservations (§7.12)
  await ensureDeletionIndexes(workflowDb) // fenced-delete tombstones (§7.7)
  await ensureVaultPurgeIndexes(workflowDb) // pending vault ciphertext deletes (H02)
  // Rollback floor (§7.9): refuse to serve a database holding documents this
  // build cannot read.
  try {
    await assertDocumentsSchemaFloor(workflowDb)
  } catch (err) {
    log.error({ err }, 'FATAL: documents schema floor')
    process.exit(1)
  }

  // Queue connection is role-agnostic: API routes publish jobs and inspect
  // queue health; consumers below are the gated part.
  await queueManager.connect()

  // Every role builds the job registry (boot/background-work.ts): the api
  // role serves them to Cloud Scheduler via /internal/cron/<name>; jobs/all
  // also start the inline timers. The returned hook is the same
  // persist+deliver path routes registered below reuse.
  {
    insightsDeliveryHook = (
      await startBackgroundWork({
        workflowDb,
        engine,
        connectorLoader,
        eventGenerator,
        deliveryRouter,
        timersEnabled,
        consumersEnabled,
        log,
        getScoreCalibrator: () => scoreCalibrator,
      })
    ).persistAndDeliverInsights
  } // end background-work block — jobs register for /internal/cron/* in every role

  // ── Score calibration ─────────────────────────────────────────────────────
  // Loads per-detector temperature params into memory; calibrateSync() is then
  // zero-latency on the hot evaluation path.
  scoreCalibrator = new ScoreCalibrator(workflowDb)
  await scoreCalibrator.warmCache()
  // Wire calibrator into engine now that it's ready
  engine.options.calibrator = scoreCalibrator
  log.info({}, 'Score calibrator ready')

  // ── LLM scorer (D1b) ───────────────────────────────────────────────────────
  // Wires the LLM scorer into the engine, opening the gate that was previously
  // dead code. The scorer itself checks per-tenant opt-in (tenant_settings:
  // llm_scoring_config.enabled=true) before calling the LLM, so the cost is
  // opt-in. Tenants without the setting get rule-only scores (unchanged).
  //
  // P0 cost optimisations wired here:
  //   - LlmResponseCache: caches scores by evidence hash (MongoDB-backed)
  //   - LlmBudgetGuard: enforces per-tenant monthly LLM budget
  //   - callStructured: Zod-validated output with free retries
  //   - Disagreement detector: skips LLM score when it agrees with the rule
  const llmCache = new LlmResponseCache(
    new MongoLlmCacheStore(workflowDb),
    3_600_000, // default 1h TTL
    (tenantId, task, hit) => recordLlmCacheHitMiss(tenantId, task, hit),
  )
  const budgetGuard = new LlmBudgetGuard(workflowDb)
  const llmScorer = new ApiLlmScorer(workflowDb, taskLlmFor('insight.score_enrichment.v1'), {
    cache: llmCache,
    budgetGuard,
    disagreementThreshold: 0.15,
    concurrency: 5,
  })
  engine.options.llmScorer = llmScorer
  log.info(
    {},
    'LLM scorer ready (per-tenant opt-in via tenant_settings:llm_scoring_config, with cache + budget guard)',
  )

  // Adaptive threshold store removed — never wired into engine.options, and
  // its only consumer (the invoice/payment/portfolio signal recompute cron)
  // was trading/accounting-vertical only. No family detector references
  // context.adaptive_thresholds.

  // ── Intent classifier ─────────────────────────────────────────────────────
  // Three-tier (trie → embedding → LLM) classifier loaded at startup.
  // Pre-loads centroids from DB; trie built in memory.
  //
  // P0 cost optimisation: use LocalEmbeddingProvider (ONNX, bge-small-en-v1.5)
  // as the default embedding function for Tier 2. This is free, fast (~5-10ms
  // on CPU), and the accuracy delta for short event text is negligible vs
  // text-embedding-3-small. The LRU embedding cache (default 10K entries, 24h
  // TTL) further reduces cost on repeated event texts. Reserve OpenAI
  // embeddings for long-form RAG (copilot, goal compiler).
  //
  // The llmFn is wired for Tier 3 fallback (ambiguous events only, ~5%).
  let intentEmbedFn: ((text: string) => Promise<number[]>) | undefined
  try {
    const localProvider = new LocalEmbeddingProvider()
    intentEmbedFn = async (text: string) => {
      const [emb] = await localProvider.embed([text])
      return emb ?? []
    }
    log.info({}, 'Intent classifier using local ONNX embeddings (bge-small-en-v1.5)')
  } catch (err) {
    log.warn(
      { err: (err as Error).message },
      'Local embeddings unavailable — Tier 2 disabled, falling back to trie + LLM only',
    )
  }
  // No live classify() callers exist — the Tier-3 LLM fallback therefore
  // gets no fn rather than an ungoverned one (intent 01 tripwire).
  intentClassifier = new IntentClassifier({
    db: workflowDb,
    embedFn: intentEmbedFn,
    embeddingCache: true, // LRU cache (default 10K entries, 24h TTL)
  })
  await intentClassifier.load('system')
  log.info({}, 'Intent classifier ready')

  // ── Lightweight ML layer ──────────────────────────────────────────────────
  noveltyTracker = new NoveltyTracker(workflowDb)
  changePointDetector = new ChangePointDetector(workflowDb)
  // FeatureHashScorer: LRU eviction caps memory at ~200MB (200 models × 1MB).
  // Models are loaded lazily on first score/update — no eager load-all at
  // startup. Evictions and cache hit/miss are exported to Prometheus.
  featureHashScorer = new FeatureHashScorer(
    workflowDb,
    { maxLoadedModels: 200 },
    buildFeatureHashScorerMetrics(),
  )

  // ── Cross-signal tenant-level scorer ──────────────────────────────────────
  // One model per tenant — learns patterns across ALL detectors and signal
  // types for the same entity (e.g. "customer with overdue invoice + cart
  // abandonment = high approval likelihood"). Injects context.tenant_level_score.
  tenantLevelScorer = new TenantLevelScorer(workflowDb, { maxLoadedTenants: 200 })

  // Federated learning service removed — cross-tenant gradient aggregation
  // isn't relevant to a single-vertical family app.

  // Wire into engine — options are mutable, set before first evaluate()
  engine.options.noveltyTracker = noveltyTracker
  engine.options.changePointDetector = changePointDetector
  engine.options.featureHashScorer = featureHashScorer
  engine.options.tenantLevelScorer = tenantLevelScorer
  // Provide recent insights for cross-signal feature building at inference time
  engine.options.recentInsightsProvider = async (tenantId: string, entityKey: string) => {
    const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
    const docs = (await workflowDb
      .collection('insights')
      .find({
        tenant_id: tenantId,
        entity_key: entityKey,
        created_at: { $gte: cutoff },
      })
      .sort({ created_at: -1 })
      .limit(50)
      .toArray()) as unknown as Array<{
      detector_id?: string
      signal_type?: string
      state?: string
      created_at: Date
    }>
    return docs.map((d) => ({
      detector_id: d.detector_id ?? '',
      signal_type: d.signal_type,
      state: d.state,
      created_at: d.created_at,
    }))
  }
  // Default: track amount_minor + customer_id novelty for all invoice/payment events
  engine.options.noveltyFields = {
    'invoice.overdue': ['data.amount_minor', 'data.customer_id'],
    'payment.failed': ['data.amount_minor', 'data.customer_id'],
    'payment.received': ['data.amount_minor'],
    'cart.abandoned': ['data.cart_value_minor', 'data.customer_id'],
    '*': ['data.amount_minor'],
  }
  engine.options.changePointFields = {
    'revenue.daily': ['data.revenue_minor', 'data.order_count'],
    'invoice.overdue': ['data.amount_minor', 'data.days_overdue'],
    '*': ['data.amount_minor'],
  }
  log.info({}, 'Lightweight ML layer ready')

  // Background warm-up — don't await, so server starts immediately
  setImmediate(async () => {
    try {
      const tenantIds = await workflowDb.collection('connector_credentials').distinct('tenant_id')
      // Load novelty sketches for all tenants
      if (noveltyTracker) {
        for (const tid of tenantIds as string[]) {
          await noveltyTracker.load(tid).catch(() => {})
        }
      }
      // Load CUSUM states for all tenants × tracked fields
      if (changePointDetector) {
        const allFields = [...new Set(Object.values(engine.options.changePointFields ?? {}).flat())]
        for (const tid of tenantIds as string[]) {
          await changePointDetector.load(tid, allFields).catch(() => {})
        }
      }
      log.info({ tenants: tenantIds.length }, 'ML caches warmed')
    } catch (err) {
      log.warn({ err }, 'ML cache warm-up failed')
    }
  })

  // ── Audit logger ───────────────────────────────────────────────────────────
  initAuditLogger(workflowDb, deploymentConfig.auditLogEnabled)
  log.info({ enabled: deploymentConfig.auditLogEnabled }, 'Audit logger configured')
} catch (err) {
  log.warn({ err }, 'MongoDB unavailable — workflows/ML features disabled')
}

await engine.load()
await connectorLoader.load(path.join(ROOT, 'connectors'))

// Fail-fast guard: if the engine loaded zero detectors in production, the
// most likely cause is a missing detectors/ directory in the container image
// (e.g. Dockerfile forgot to COPY it). The engine silently swallows ENOENT
// from readdir and boots with zero detectors — which means no insights can
// ever fire for any tenant. Better to crash at startup than run a broken
// service that looks healthy.
if (process.env['NODE_ENV'] === 'production' && engine.detectorCount === 0) {
  log.error(
    { detectorsDir: path.join(ROOT, 'detectors') },
    'FATAL: engine loaded zero detectors — detectors/ directory is missing or empty. Refusing to start.',
  )
  process.exit(1)
}
if (process.env['NODE_ENV'] === 'production' && connectorLoader.count === 0) {
  log.error(
    { connectorsDir: path.join(ROOT, 'connectors') },
    'FATAL: connector loader loaded zero connectors — connectors/ directory is missing or empty. Refusing to start.',
  )
  process.exit(1)
}

// Flags that open a public surface are refused outside dev (§8.4 of
// CLOUDFLARE_INTEGRATION.md): demo tokens, API docs without a recorded
// exception, and /metrics without a scrape token.
{
  const guards = collectBootGuards(process.env, deploymentConfig.mode)
  for (const exception of guards.exceptions)
    log.warn({ exception }, 'Boot guard exception in effect')
  if (guards.violations.length > 0) {
    log.error({ violations: guards.violations }, 'FATAL: boot guard violations. Refusing to start.')
    process.exit(1)
  }
}
const DOCS_ENABLED = apiDocsEnabled(process.env, deploymentConfig.mode)
const OPEN_ROUTE_PREFIXES = openPrefixes({ docsEnabled: DOCS_ENABLED, stagingSink: STAGING_SINK })

const trustedProxyHops = Number(
  process.env['TRUST_PROXY_HOPS'] ?? (deploymentConfig.mode === 'dev' ? 0 : 1),
)
const app = Fastify({
  // Request logs carry the path with token-like segments and every query
  // string removed (R22): OAuth codes, invite and action tokens, reset links.
  logger: {
    serializers: {
      req: (req: { method: string; url: string; id: string }) => ({
        method: req.method,
        url: redactUrl(req.url),
        id: req.id,
      }),
    },
  },
  // Client IP for rate limits and login telemetry (R24): trust exactly the
  // proxy hops in front of us (Cloud Run: 1), never arbitrary
  // X-Forwarded-For values a client sends.
  trustProxy:
    trustedProxyHops > 0 ? (_address: string, hop: number) => hop < trustedProxyHops : false,
  rewriteUrl: rewriteVersionedUrl,
  // Signed delivery action tokens (/a/:token) exceed the 100-char default.
  routerOptions: { maxParamLength: 512 },
}).withTypeProvider<ZodTypeProvider>()
const requestStartedAt = new WeakMap<object, number>()
app.addHook('onRequest', async (request, reply) => {
  requestStartedAt.set(request, performance.now())
  reply.header('X-Request-Id', request.id)
})
app.addHook('onResponse', async (request, reply) => {
  const startedAt = requestStartedAt.get(request) ?? performance.now()
  recordApiRequest(
    request.method,
    request.routeOptions.url,
    reply.statusCode,
    (performance.now() - startedAt) / 1000,
  )
})
// In production set CORS_ORIGIN to the app's exact origin(s) — comma-separated
// list allowed (e.g. "https://app.lifekeel.co.uk,https://app.lifekeel.si"),
// matching the split session-cookie.ts applies for its Origin allowlist.
// Wildcard is only used in dev/test; cloud mode enforces the env var.
const corsOrigin =
  deploymentConfig.mode === 'cloud'
    ? (process.env['CORS_ORIGIN']
        ?.split(',')
        .map((o) => o.trim())
        .filter(Boolean) ?? false)
    : true
await app.register(cors, {
  origin: corsOrigin,
  methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
  // Required for the httpOnly session cookie to ride credentialed
  // cross-origin fetches (web app on Firebase → API on Cloud Run).
  credentials: true,
})

// HttpOnly session-cookie support — token lookup falls back to
// `lifekeel_session` when no Bearer header is present (see
// lib/session-cookie.ts and the auth hook below).
await app.register(cookie)

// Security headers (CSP, HSTS, X-Frame-Options, X-Content-Type-Options, etc.)
// In dev mode, relax CSP to allow inline styles/scripts for hot-reload.
await app.register(helmet, {
  contentSecurityPolicy: deploymentConfig.mode === 'dev' ? false : undefined,
  hsts: deploymentConfig.mode === 'dev' ? false : undefined,
})

// Response compression (gzip, deflate, brotli — auto-negotiated)
await app.register(compress)

// Standard error helpers — adds httpErrors (badRequest, notFound, etc.)
// and a global error handler for consistent { error, code, statusCode } responses
await app.register(sensible)
app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
  // 4xx errors (validation, rate limit, @fastify/sensible) are the caller's to
  // fix, so their message goes back. Anything 5xx is ours: log it, alert, and
  // return nothing about the internals.
  if (error.statusCode && error.statusCode < 500) {
    reply.status(error.statusCode).send({
      error: error.message,
      statusCode: error.statusCode,
    })
    return
  }
  // Log unexpected errors and return a generic 500
  request.log.error({ err: error }, 'Unhandled error')
  // Alert on 5xx errors (rate-limited per error fingerprint)
  const route = request.routeOptions.url ?? redactUrl(request.url)
  void sendOpsAlert({
    title: 'API 5xx Error',
    message: `${scrubSecrets(error.message)}\nRoute: ${request.method} ${route}`,
    severity: 'critical',
    fingerprint: `5xx:${request.method}:${route}`,
    tenant_id: request.authContext?.tenant_id,
  })
  const statusCode = error.statusCode ?? 500
  reply.status(statusCode).send({ error: 'Internal server error', statusCode })
})

// OpenAPI/Swagger — auto-generates API docs from Zod schemas.
// Serves at /documentation (Swagger UI) and /documentation/json (raw spec).
// Routes with Zod schemas in their `schema` field are automatically included.
await app.register(swagger, {
  openapi: {
    info: {
      title: 'LifeKeel API',
      description: 'LifeKeel family API — household profile, documents, insights and connectors.',
      version: '0.1.0',
    },
  },
  transform: jsonSchemaTransform,
})
// The interactive route inventory is a local tool, not a public page (API9).
// Outside dev it needs ENABLE_API_DOCS=true plus a recorded API_DOCS_EXCEPTION
// (boot guard above); when off, /documentation is not on the open list either.
if (DOCS_ENABLED) {
  await app.register(swaggerUi, {
    routePrefix: '/documentation',
    uiConfig: { docExpansion: 'list', deepLinking: false },
  })
}

// Rate limiting — keyed by tenant_id when authenticated, IP otherwise.
// Limits are generous in dev (1000/min) and calibrated for production cloud mode.
// Shared counters across instances when Redis is configured (R24); a Redis
// outage degrades to letting requests through rather than failing them.
const rateLimitRedis = process.env['REDIS_URL']
  ? new Redis(process.env['REDIS_URL'], {
      connectTimeout: 2000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    })
  : undefined
rateLimitRedis?.on('error', () => {})
await app.register(rateLimit, {
  global: true,
  max: deploymentConfig.maxWorkflowRunsPerMinute,
  timeWindow: '1 minute',
  // preHandler runs after the auth hook, so authenticated requests are
  // counted per tenant as the key generator intends (R24). Route-level
  // limits on the public auth endpoints stay keyed by IP.
  hook: 'preHandler',
  ...(rateLimitRedis ? { redis: rateLimitRedis, skipOnError: true } : {}),
  keyGenerator: (req) => {
    // Use tenant_id from JWT when available — prevents IP-sharing bypass
    const auth = (req as unknown as { authContext?: { tenant_id: string } }).authContext
    return auth?.tenant_id ?? req.ip
  },
  // The plugin *throws* whatever this builder returns — the built-in
  // default produces an Error with .statusCode, and ours must too: a
  // plain object landed in the global error handler as an unclassified
  // 500 (plus a critical ops alert per request) instead of a 429 (D2).
  errorResponseBuilder: (_req, context) => {
    const err = new Error(
      `Rate limit exceeded — max ${context.max} requests/minute per tenant; retry in ${context.after}`,
    ) as Error & { statusCode?: number; retry_after_ms?: number }
    err.statusCode = context.statusCode
    err.retry_after_ms = context.ttl
    return err
  },
  // Health and auth endpoints are exempt
  allowList: (req) =>
    req.url === '/health' || req.url === '/engine/health' || req.url.startsWith('/documentation'),
})

// Turnstile (CLOUDFLARE_INTEGRATION.md §5): routes opt in with
// config.turnstile. Registered after the rate limiter so its preHandler runs
// second — floods are rejected before any siteverify round trip.
registerTurnstile(app, { config: () => turnstileConfig(process.env, deploymentConfig.mode) })

// Multipart support for file uploads (50 MB limit)
await app.register(multipart, { limits: { fileSize: 50 * 1024 * 1024 } })
registerApiVersioning(app)

registerJsonBodyParser(app)

// ─── Auth middleware ──────────────────────────────────────────────────────────

app.addHook('onRequest', async (request, reply) => {
  // The inventory and its protection groups live in security/public-routes.ts.
  if (/^\/connectors\/[^/]+\/oauth\/callback/.test(request.url)) return
  if (/^\/auth\/(google|github)\/callback/.test(request.url)) return
  if (/^\/auth\/(google|github)\/exchange/.test(request.url)) return
  // Public routes can also consume the ambient session cookie (dual-mode
  // resend/verification). Apply CSRF checks before their opportunistic auth
  // path, not only in the protected-route branch below.
  if (
    !extractBearerToken(request.headers.authorization) &&
    readSessionCookie(request) &&
    !isOriginAllowedForCookieAuth(request)
  ) {
    return reply.status(403).send({ error: 'Origin not allowed' })
  }
  if (OPEN_ROUTE_PREFIXES.some((p) => request.url.startsWith(p))) {
    // Dual-mode open routes (e.g. /auth/resend-verification) behave
    // differently when a valid Bearer token rides along — authenticate it
    // opportunistically instead of dropping it. A bad/absent token just
    // falls through to the route's public path; only a request that would
    // have been auth-gated anyway should ever see 401 here.
    const bearer = extractBearerToken(request.headers.authorization)
    const opportunistic = bearer ?? readSessionCookie(request)
    if (opportunistic) {
      // The open route may still consume authContext (dual-mode behaviour), so
      // the token must clear the same bar as a protected route (UAT D4: a
      // deleted account's JWT verified fine and was treated as signed in).
      const session = await authenticateSession({
        auth,
        db: workflowDb,
        token: opportunistic,
        devMode: deploymentConfig.mode === 'dev',
      }).catch(() => null)
      if (session?.ok) request.authContext = session.ctx
    }
    return
  }

  // Bearer wins when both are present — an explicit header is always a
  // deliberate credential; the cookie is the ambient browser session.
  const bearer = extractBearerToken(request.headers.authorization)
  const token = bearer ?? readSessionCookie(request)
  if (!token) return reply.status(401).send({ error: 'Missing Bearer token' })

  // SameSite=None cookies ride cross-site requests, so cookie-authed
  // mutations need the Origin allowlist as the CSRF boundary (bearer-auth
  // requests can't be forged cross-origin and skip the check entirely).
  if (!bearer && !isOriginAllowedForCookieAuth(request)) {
    return reply.status(403).send({ error: 'Origin not allowed' })
  }

  // Anything thrown from here on is a server fault and reaches the error
  // handler as a 5xx. Only a refused token is a 401 (see auth/session-gate.ts).
  const session = await authenticateSession({
    auth,
    db: workflowDb,
    token,
    devMode: deploymentConfig.mode === 'dev',
  })
  if (!session.ok) return reply.status(session.status).send({ error: session.error })
  const { ctx, user } = session
  const route = request.routeOptions.url

  // Operator-controlled maintenance mode: everything except the operator
  // console routes gets a 503. Operators must stay able to reach the API or
  // the flag couldn't be turned back off.
  if (workflowDb && !route?.startsWith('/operator/')) {
    const config = await getPlatformConfig(workflowDb)
    if (config.maintenance_mode)
      return reply.status(503).send({ error: 'Maintenance mode — try again shortly' })
  }
  request.authContext = ctx

  // PRD-130: heartbeat for the continuity switch — throttled to one
  // write per hour per user so an active session costs almost nothing
  // but a silent organizer is still detectable. Fire-and-forget: a
  // missed beat skews the inactivity clock by an hour at most, never
  // blocks a request.
  if (workflowDb && ctx.user_id) {
    const lastSeen = user?.['last_seen_at'] as Date | undefined
    if (!lastSeen || Date.now() - lastSeen.getTime() > 60 * 60 * 1000) {
      workflowDb
        .collection('users')
        .updateOne(
          { tenant_id: ctx.tenant_id, id: ctx.user_id },
          { $set: { last_seen_at: new Date() } },
        )
        .catch(() => {})
    }
  }

  if (ctx.demo && demoMayNotUse(request.method, route))
    return reply.status(403).send({ error: 'Demo mode: this operation is not available' })

  // Add sandbox context after auth is verified
  if (workflowDb) {
    await addSandboxContext(request, reply, workflowDb)
    // If sandbox mode is active, intercept GET requests and return simulated data
    const sandboxResult = await sandboxMiddleware(request, reply, workflowDb)
    if (sandboxResult !== undefined) return sandboxResult
  }

  const resource = authorizationResource(route)
  const action = authorizationAction(request.method, route)
  if (resource && !canPerform(ctx.roles, resource, action))
    return reply.status(403).send({ error: `Forbidden: cannot ${action} ${resource}` })
})

// Sandbox writes that need the parsed body (currently just PUT /auth/profile)
// can't be handled in the onRequest hook above — the body isn't parsed yet
// at that point in Fastify's lifecycle, so req.body reads as undefined
// regardless of what the client sent. preHandler runs after body parsing.
app.addHook('preHandler', async (request, reply) => {
  if (!workflowDb || !request.authContext) return
  const result = await sandboxWriteMiddleware(request, reply, workflowDb)
  if (result !== undefined) return result
})

// ─── Routes ───────────────────────────────────────────────────────────────────

/** POST /auth/token — issue a JWT (dev/demo only; secured in prod by env flag) */
app.post<{ Body: { tenant_id: string; user_id?: string } }>(
  '/auth/token',
  async (request, reply) => {
    // Any deploy outside local dev/test, not only NODE_ENV=production (R41):
    // this mints an admin token for any tenant named in the body.
    if (!isDevOrTest() && process.env['ALLOW_DEMO_TOKENS'] !== '1') {
      return reply.status(403).send({ error: 'Demo tokens disabled outside local development' })
    }
    const { tenant_id, user_id = 'studio_user' } = request.body ?? {}
    if (!tenant_id) return reply.status(400).send({ error: 'tenant_id required' })
    const token = await auth.sign({ sub: user_id, tenant_id, roles: ['admin'] })
    return reply.send({ token, tenant_id, expires_in: '7d' })
  },
)

/** POST /auth/logout — clears the httpOnly session cookie and revokes the
 *  presented token server-side, so a copy of it stops working too (R06).
 *  Deliberately on the open-routes list: a logout must succeed even with an
 *  expired/invalid session. */
app.post('/auth/logout', async (request, reply) => {
  const token = extractBearerToken(request.headers.authorization) ?? readSessionCookie(request)
  if (token && workflowDb) {
    try {
      await auth.verify(token)
      await revokeSessionToken(workflowDb, token)
    } catch {
      /* an invalid or expired token needs no revocation */
    }
  }
  clearSessionCookie(reply)
  return reply.send({ ok: true })
})

/** GET /auth/demo-token — quick demo token for acme-corp (Studio settings page)
 *  SECURITY: disabled in production unless ALLOW_DEMO_TOKENS=1 is explicitly set.
 *  The demo token carries a `demo: true` claim that triggers a guard in the
 *  auth middleware (above) blocking access to connector credentials — so even
 *  if acme-corp has real provider connections in the database, a demo visitor
 *  cannot see or use them. */
app.get('/auth/demo-token', async (_request, reply) => {
  if (!isDevOrTest() && process.env['ALLOW_DEMO_TOKENS'] !== '1') {
    return reply.status(403).send({ error: 'Demo tokens disabled outside local development' })
  }
  const token = await auth.sign({
    sub: 'demo_user',
    tenant_id: 'acme-corp',
    roles: ['admin'],
    demo: true,
  })
  return reply.send({
    token,
    tenant_id: 'acme-corp',
    note: 'Demo token — do not use in production',
  })
})

/** GET /health — unauthenticated liveness probe */
app.get('/health', async () => ({
  status: 'ok',
  version: process.env['npm_package_version'] ?? '0.1.0',
  detectors: engine.detectorCount,
  connectors: connectorLoader.count,
  signal_types: engine.registeredSignalTypes,
}))
app.get('/health/live', async () => ({ status: 'live' }))
// Public product status — stays reachable during maintenance so the
// frontend can render the outage banner instead of dead pages.
registerPublicStatusRoute(app, () => workflowDb)
// Readiness-side schema checks: the canary only ever calls /health/ready,
// so migration/index state must surface HERE for the deploy gate intent 08
// describes to be real — a deploy whose migrations didn't land reports
// not_ready and never takes traffic. Index verification is cached — a
// canary shouldn't issue indexes() per collection on every hit.
let indexCheckCache: { at: number; missing: string[] } | null = null
async function criticalIndexesMissing(): Promise<string[]> {
  if (indexCheckCache && Date.now() - indexCheckCache.at < 60_000) return indexCheckCache.missing
  const { verifyCriticalIndexes } = await import('./migrate.js')
  // Fail closed: an index check that can't run reports a missing index,
  // not an empty list — a gate that silently opens on error isn't a gate.
  const missing = workflowDb ? await verifyCriticalIndexes(workflowDb) : ['<index check failed>']
  indexCheckCache = { at: Date.now(), missing }
  return missing
}

app.get('/health/ready', async (_request, reply) => {
  let mongodb = 'disconnected'
  try {
    await workflowDb.command({ ping: 1 })
    mongodb = 'connected'
  } catch {
    // reported below
  }
  let migrationVersion: string | null = null
  let pending: string[] = []
  let missingIndexes: string[] = []
  if (mongodb === 'connected') {
    const { migrationHead, pendingMigrations, migrations: expected } = await import('./migrate.js')
    migrationVersion = await migrationHead(workflowDb).catch(() => null)
    // Fail closed: an unreadable ledger reports everything pending rather
    // than nothing.
    pending = await pendingMigrations(workflowDb).catch(() => expected.map((m) => m.id))
    missingIndexes = await criticalIndexesMissing().catch(() => ['<index check failed>'])
  }
  const migrationsPending = mongodb === 'connected' && pending.length > 0
  const ready =
    mongodb === 'connected' &&
    queueManager.isAvailable() &&
    !migrationsPending &&
    missingIndexes.length === 0
  return reply.status(ready ? 200 : 503).send({
    status: ready ? 'ready' : 'not_ready',
    dependencies: {
      mongodb,
      redis: queueManager.isAvailable() ? 'connected' : 'disconnected',
      migration_version: migrationVersion ?? 'unknown',
      migration_pending: migrationsPending,
      ...(missingIndexes.length > 0 ? { missing_indexes: missingIndexes } : {}),
    },
    circuits: Object.fromEntries(
      [...getAllCircuitBreakers()].map(([key, breaker]) => [key, breaker.getState()]),
    ),
    adapter: process.env['LIFEKEEL_STORAGE_ADAPTER'] === 'sqlite' ? 'sqlite' : 'mongodb',
    mode: process.env['LIFEKEEL_STORAGE_ADAPTER'] === 'sqlite' ? 'offline' : 'cloud',
  })
})

/** GET /connectors — list available connectors (pipeline connectors only) */
app.get('/pipeline-connectors', async () => ({
  connectors: connectorLoader.list().map((c) => ({
    id: c.id,
    name: c.name,
    category: c.category,
    signal_types: c.signal_types,
  })),
}))

// Modular route handlers
// Trimmed to what LifeKeel (apps/web) actually calls, plus the marketing
// surfaces (blog, case studies, growth events) that support self-serve
// growth. Everything else kairos-ai's apps/api serves — trading/property/
// social verticals, workflows/goals, SCIM, federated learning, the
// marketplace, teams — isn't reachable from LifeKeel and was removed rather
// than left dead in the route table. See SECURITY.md for the full list of
// what was dropped and why.
await registerInsightRoutes(
  app,
  engine,
  featureHashScorer,
  workflowDb,
  tenantLevelScorer,
  deliveryRouter,
)
await registerAuthUserRoutes(app, auth)
await registerAuthOtpRoutes(app, auth)
if (workflowDb) {
  await registerSocialAuthRoutes(app, auth, workflowDb)
}
if (workflowDb) {
  registerCaseStudyRoutes(app, workflowDb)
  registerConnectorCredentialRoutes(app, workflowDb, connectorLoader, eventGenerator, engine)
  registerBillingRoutes(app, workflowDb)
  registerBlogRoutes(app, workflowDb)
  registerDocumentRoutes(app, workflowDb, engine, insightsDeliveryHook)
  registerDocumentUploadRoutes(app, workflowDb)
  registerVaultRoutes(app, workflowDb, engine, insightsDeliveryHook)
  registerAuditLogRoutes(app, workflowDb)
  registerAutomationSettingsRoutes(app, workflowDb)
  registerAccountRoutes(app, workflowDb)
  registerFamilyConnectorRoutes(app, workflowDb)
  registerFamilyGroupRoutes(app, workflowDb)
  registerFamilyJoinRoutes(app, workflowDb, auth)
  registerReferralRoutes(app, workflowDb)
  registerGrowthEventRoutes(app, workflowDb)
  await registerMarketingCardRoutes(app, workflowDb)
  await registerEmergencySheetRoutes(app, workflowDb)
  registerFamilyInboxRoutes(app, workflowDb, engine, insightsDeliveryHook)
  registerAssistantRoutes(app, workflowDb)
  registerKeelRoutes(app, workflowDb)
  registerSupportRoutes(app, workflowDb)
  registerFamilyReadinessRoutes(app, workflowDb)
  registerFamilyFreshnessRoutes(app, workflowDb)
  registerPerceivedProtectionRoutes(app, workflowDb)
  registerAiDisclosureRoutes(app)
  registerTrustRoutes(app, workflowDb)
  registerFamilyChannelRoutes(app, workflowDb)
  registerFamilyScenarioRoutes(app, workflowDb)
  registerFamilyBriefRoutes(app, workflowDb)
  registerHouseholdObligationRoutes(app, workflowDb)
  registerClaimPacketRoutes(app, workflowDb)
  registerEmployerCoverRoutes(app, workflowDb)
  registerFamilyDomainRoutes(app, workflowDb)
  registerStagingMailRoutes(app, getStagingDb)
  registerStagingControlRoutes(app, getStagingDb)
  registerFamilyFeedRoutes(app, workflowDb)
  registerFamilyNotificationRoutes(app, workflowDb)
  registerMemberTwinRoutes(app, workflowDb)
  registerFamilyContinuityRoutes(app, workflowDb)
  registerFamilyCashflowRoutes(app, workflowDb)
  registerFamilyResilienceRoutes(app, workflowDb)
  registerFamilyBusinessesRoutes(app, workflowDb)
  registerFamilyPoliciesRoutes(app, workflowDb)
  registerFamilyFiguresRoutes(app, workflowDb)
  // Read-only MCP endpoint: off unless LIFEKEEL_MCP_ENABLED=true (intent 96; CLAUDE.md rule 3).
  registerMcpRoutes(app, workflowDb, { enabled: process.env['LIFEKEEL_MCP_ENABLED'] === 'true' })
  // Cross-tenant learning plumbing: off unless the flag AND a recorded privacy review (intent 96, rule 3).
  const learning = learningGate(process.env)
  if (process.env['LIFEKEEL_CROSS_TENANT_LEARNING'] === 'true' && !learning.open)
    app.log.warn(`Cross-tenant learning stays off: ${learning.reason}`)
  registerFamilyLearningRoutes(app, workflowDb, { gate: learning })
  registerFamilyAssetRoutes(app, workflowDb, engine, insightsDeliveryHook)
  registerFamilyLegacyRoutes(app, workflowDb, engine, insightsDeliveryHook)
  registerFamilyReceiptRoutes(app, workflowDb)
  registerFamilyScopeContractRoutes(app, workflowDb)
  await ensureScopeContractIndexes(workflowDb)
  await registerLeadRoutes(app, workflowDb)
  await registerHeartbeatUnsubscribeRoutes(app, workflowDb)
  registerSendgridWebhookRoutes(app, workflowDb)
  registerResendWebhookRoutes(app, workflowDb)
  await registerFamilyFinancialProfileRoutes(app, workflowDb, engine, insightsDeliveryHook)
  registerLifeEventRoutes(app, workflowDb)
  registerPushRoutes(app, workflowDb, deliveryRouter)
  registerReminderRoutes(app, workflowDb)
  registerMarketingPostRoutes(app, workflowDb)
  registerMarketingProfileRoutes(app, workflowDb)
  registerMarketingPlanRoutes(app, workflowDb)
  registerMarketingBankRoutes(app, workflowDb)
  registerMarketingStandingRoutes(app, workflowDb)
  registerMarketingSearchRoutes(app, workflowDb)
  ensureAutopilotIndexes(workflowDb)
  void ensureRevenueIndexes(workflowDb)
  void ensureMarketingSpendIndexes(workflowDb)
  await registerOperatorRoutes(app, workflowDb)
  registerOperatorEngineRoutes(app, workflowDb)
  registerOperatorStripeRoutes(app, workflowDb)
  registerOperatorRetentionRoutes(app, workflowDb)
  registerOperatorDeletionRoutes(app, workflowDb)
  registerDetectorEvalRoutes(app, workflowDb, engine, detectorEvalDir(ROOT))
}
// Prometheus metrics — generic ops/observability, not vertical-specific.
await registerMetricsRoutes(app, engine, scoreCalibrator, workflowDb)

// ── Cloud Scheduler cron trigger (intent 92) ────────────────────────────────
// POST /internal/cron/<name> runs a job registered at boot. The route sits on
// the open list (the global auth hook would 401 the opaque bearer otherwise)
// and checks CRON_TRIGGER_TOKEN itself, constant-time — same shape as
// /metrics + METRICS_SCRAPE_TOKEN. When the token is unset the route 404s:
// there is no unauthenticated way to fire a cron.
app.post('/internal/cron/:name', async (request, reply) => {
  const expected = process.env['CRON_TRIGGER_TOKEN']
  if (!expected) return reply.code(404).send({ error: 'Not found' })
  if (!cronTriggerAuthorized(request.headers.authorization, expected)) {
    return reply.code(401).send({ error: 'Unauthorized' })
  }
  const name = (request.params as { name: string }).name
  const job = getScheduledJob(name)
  if (!job) return reply.code(404).send({ error: 'Unknown cron job' })
  try {
    await job()
    return { ok: true, job: name }
  } catch (err) {
    log.error({ err, job: name }, 'Scheduled cron invocation failed')
    return reply.code(500).send({ error: 'Cron job failed' })
  }
})

// ─── Start ───────────────────────────────────────────────────────────────────

logDeploymentMode()
log.info({ mode: deploymentConfig.mode }, 'Queue mode')

// Run pending database migrations before accepting traffic. In production
// deployment modes a failed migration fails the boot — "starting anyway"
// is how a half-migrated schema took traffic undetected (intent 08). Dev
// keeps the warn-and-continue behavior.
try {
  const { runMigrations } = await import('./migrate.js')
  const result = await runMigrations(workflowDb)
  if (result.failed.length > 0) {
    const msg = `Migrations failed: ${result.failed.join(', ')}`
    if (deploymentConfig.mode !== 'dev') throw new Error(msg)
    log.error({ failed: result.failed }, 'Database migration failed — starting anyway (dev)')
  }
  // Keep seeded blog posts in step with their source (PRD-210). Never blocks boot.
  try {
    const { syncSeededContent } = await import('./content-sync.js')
    const synced = await syncSeededContent(workflowDb)
    log.info({ ...synced }, 'Seeded blog content synced')
  } catch (err) {
    log.error({ err }, 'Seeded blog content sync failed — continuing')
  }
} catch (err) {
  if (deploymentConfig.mode !== 'dev') throw err
  log.error({ err }, 'Database migration failed — starting anyway (dev)')
}

const port = parseInt(process.env['PORT'] ?? '3001', 10)
await app.listen({ port, host: '0.0.0.0' })
log.info({ port }, 'LifeKeel API started')

// ─── Graceful shutdown ────────────────────────────────────────────────────────

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    log.info({ signal }, 'Shutting down')
    // Stop accepting requests and let the ones in flight finish first. They
    // still need the database, the queue and Redis. Bounded, so one stuck
    // request cannot use up Cloud Run's 10 seconds and cost us the flush below.
    await Promise.race([
      app.close().catch((err) => log.error({ err }, 'HTTP close failed during shutdown')),
      new Promise((resolve) => setTimeout(resolve, 5_000)),
    ])
    // Then flush in-memory ML buffers, which write to the database, and only
    // after that close the connections.
    await Promise.allSettled([
      noveltyTracker?.flushAll(),
      featureHashScorer?.flushAll(),
      queueManager.shutdown(),
      engine.shutdown(),
    ])
    await Promise.allSettled([closeDb(), rateLimitRedis?.quit()])
    process.exit(0)
  })
}

// ─── Unhandled error handlers ─────────────────────────────────────────────────
// Prevent silent crashes — log structured errors for observability and alerting

process.on('unhandledRejection', (reason) => {
  log.error({ reason }, 'Unhandled promise rejection')
})

process.on('uncaughtException', (error) => {
  log.error({ err: error }, 'Uncaught exception — exiting')
  process.exit(1)
})

// ─── Type augmentation ────────────────────────────────────────────────────────

declare module 'fastify' {
  interface FastifyRequest {
    authContext: {
      tenant_id: string
      user_id: string
      roles: string[]
      demo?: boolean
      /** JWT issue time (seconds) — operator step-up compares against it. */
      iat?: number
    }
  }
}
