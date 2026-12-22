import type { Db } from 'mongodb'
import { memberMatchesUser } from './family-permissions.js'

/**
 * Who may see an insight (intent 82 / PRD-234).
 *
 * Most insights belong to the household. A few are private to one adult: a
 * nomination naming an ex-partner carries `feature_snapshot.member_private`
 * and the member it is about. Every read of, and action on, an insight has to
 * apply the same rule, so it lives here rather than in each route.
 */

export interface InsightVisibility {
  $nor: [
    {
      'feature_snapshot.member_private': true
      'feature_snapshot.member_id': { $ne: string }
    },
  ]
}

/** Mongo clause for a viewer. A viewer with no roster entry sees no private insight. */
export function insightVisibilityClause(viewerMemberId: string | null): InsightVisibility {
  return {
    $nor: [
      {
        'feature_snapshot.member_private': true,
        'feature_snapshot.member_id': { $ne: viewerMemberId ?? '' },
      },
    ],
  }
}

/** Clause for surfaces the whole household reads, and for jobs with no viewer. */
export const HOUSEHOLD_VISIBLE_INSIGHTS = insightVisibilityClause(null)

/** Resolves the signed-in user to their roster entry and returns their clause. */
export async function insightVisibilityFor(
  db: Db | undefined,
  tenantId: string,
  userId: string | undefined,
): Promise<InsightVisibility> {
  if (!db || !userId) return HOUSEHOLD_VISIBLE_INSIGHTS
  const family = (await db.collection('family_groups').findOne({ tenant_id: tenantId })) as {
    members?: Array<{ id: string; user_id?: string }>
  } | null
  const member = family?.members?.find((m) => memberMatchesUser(m, userId))
  return insightVisibilityClause(member?.id ?? null)
}

/** The same rule for an insight already in hand (delivery, feed events, moments). */
export function isMemberPrivateInsight(insight: object): boolean {
  const snapshot = (insight as { feature_snapshot?: Record<string, unknown> | null })
    .feature_snapshot
  return snapshot?.['member_private'] === true
}
