import { createHash, timingSafeEqual } from 'node:crypto'

/**
 * Compares a presented secret with the configured one without leaking where
 * they first differ. Both sides are hashed first so lengths always match.
 * An unset or empty expected secret never matches.
 */
export function secretMatches(given: unknown, expected: string | undefined): boolean {
  if (!expected || typeof given !== 'string') return false
  const digest = (value: string) => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(given), digest(expected))
}

/** Header check for the few platform-admin routes keyed by LIFEKEEL_ADMIN_KEY. */
export function adminKeyPresented(headers: Record<string, unknown>): boolean {
  return secretMatches(headers['x-lifekeel-admin-key'], process.env['LIFEKEEL_ADMIN_KEY'])
}
