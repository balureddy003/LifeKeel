/**
 * Push devices belong to a person, not just a household. Alerts go to every
 * registered device in the tenant, so when someone's access ends (they leave,
 * are removed, suspended or erased) their devices must stop receiving them.
 */
import type { Db } from 'mongodb'

export const PUSH_DEVICE_COLLECTIONS = ['web_push_subscriptions', 'mobile_push_tokens'] as const

/**
 * Drop the devices these people registered. Rows saved before devices carried
 * an owner can't be told apart, so they go too: the app registers its device
 * again the next time a current member opens it, whereas a former member's
 * phone would otherwise keep showing the family's alerts.
 */
export async function removePushDevicesFor(
  db: Db,
  tenantId: string,
  userIds: string[],
): Promise<number> {
  const removed = await Promise.all(
    PUSH_DEVICE_COLLECTIONS.map((name) =>
      db.collection(name).deleteMany({
        tenant_id: tenantId,
        $or: [{ user_id: { $in: userIds } }, { user_id: { $exists: false } }],
      }),
    ),
  )
  return removed.reduce((sum, r) => sum + r.deletedCount, 0)
}
