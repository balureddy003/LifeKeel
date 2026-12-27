import { afterEach, describe, expect, it, vi } from 'vitest'
import { adminKeyPresented, secretMatches } from '../secrets.js'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('secretMatches', () => {
  it('matches only the exact secret', () => {
    expect(secretMatches('s3cret', 's3cret')).toBe(true)
    expect(secretMatches('s3cre', 's3cret')).toBe(false)
    expect(secretMatches('s3crets', 's3cret')).toBe(false)
  })

  it('never matches an unset secret or a value that is not a string', () => {
    expect(secretMatches('', undefined)).toBe(false)
    expect(secretMatches('', '')).toBe(false)
    expect(secretMatches(undefined, 's3cret')).toBe(false)
    expect(secretMatches(['s3cret'], 's3cret')).toBe(false)
  })
})

it('the admin key header is refused while no key is configured', () => {
  vi.stubEnv('LIFEKEEL_ADMIN_KEY', '')
  expect(adminKeyPresented({ 'x-lifekeel-admin-key': '' })).toBe(false)
  vi.stubEnv('LIFEKEEL_ADMIN_KEY', 'k')
  expect(adminKeyPresented({ 'x-lifekeel-admin-key': 'k' })).toBe(true)
})
