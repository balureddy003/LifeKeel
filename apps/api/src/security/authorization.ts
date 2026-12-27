import type { ProductAction, ProductResource } from '@lifekeel/platform'

/**
 * Maps a request to the product permission it needs.
 *
 * Both functions take the MATCHED ROUTE TEMPLATE (`request.routeOptions.url`,
 * e.g. '/insights/:id/approve'), never the raw URL. The router decodes
 * percent-escapes before matching, so `/%69nsights/x/approve` reaches the
 * approve handler while its raw text matches no resource, and `?x=/approve`
 * changes what the raw text appears to ask for. The template has neither problem.
 */

const RESOURCES: Record<string, ProductResource> = {
  insights: 'insights',
  goals: 'goals',
  outcomes: 'goals',
  detectors: 'detectors',
  connectors: 'connectors',
  analytics: 'analytics',
  team: 'users',
  settings: 'settings',
  account: 'settings',
  reminders: 'insights',
  export: 'audit',
  'audit-log': 'audit',
}

export function authorizationResource(routeTemplate: string | undefined): ProductResource | null {
  const segment = routeTemplate?.split('/')[1]
  return segment && Object.hasOwn(RESOURCES, segment) ? RESOURCES[segment]! : null
}

export function authorizationAction(
  method: string,
  routeTemplate: string | undefined,
): ProductAction {
  const segments = routeTemplate?.split('/') ?? []
  if (segments.includes('approve') || segments.includes('dismiss')) return 'approve'
  if (segments.includes('assign')) return 'assign'
  if (segments[1] === 'export') return 'export'
  if (method === 'GET' || method === 'HEAD') return 'read'
  if (method === 'POST') return 'create'
  if (method === 'DELETE') return 'delete'
  return 'update'
}

/**
 * The demo token has admin roles so visitors can explore, but it must never
 * reach real provider credentials: storing, testing, connecting or removing one.
 */
export function demoMayNotUse(method: string, routeTemplate: string | undefined): boolean {
  if (routeTemplate?.split('/')[1] !== 'connectors') return false
  if (method !== 'GET' && method !== 'HEAD') return true
  return /\/(credentials|oauth)(\/|$)/.test(routeTemplate)
}
