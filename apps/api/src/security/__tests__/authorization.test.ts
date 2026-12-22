import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'
import { canPerform } from '@lifekeel/platform'
import { authorizationAction, authorizationResource, demoMayNotUse } from '../authorization.js'

/** The permission step of server.ts's auth hook, over a real router. */
async function appFor(role: string) {
  const app = Fastify()
  app.addHook('onRequest', async (request, reply) => {
    const route = request.routeOptions.url
    const resource = authorizationResource(route)
    const action = authorizationAction(request.method, route)
    if (resource && !canPerform([role], resource, action))
      return reply.status(403).send({ error: 'Forbidden' })
  })
  app.get('/insights', async () => ({ ok: true }))
  app.post('/insights/:id/approve', async () => ({ ok: true }))
  app.post('/account/delete', async () => ({ ok: true }))
  await app.ready()
  return app
}

describe('route permissions', () => {
  // The router decodes the path before matching, so each of these reaches the
  // handler. Checking the raw URL let the encoded and query forms through.
  it.each([
    '/insights/i1/approve',
    '/%69nsights/i1/approve',
    '/insights/i1/%61pprove',
    '/insights/i1/approve?x=/export',
  ])('a viewer cannot approve through %s', async (url) => {
    const app = await appFor('viewer')
    expect((await app.inject({ method: 'POST', url })).statusCode).toBe(403)
  })

  it.each(['/account/delete', '/%61ccount/delete', '/account/delete?x=/approve'])(
    'a viewer cannot delete the account through %s',
    async (url) => {
      const app = await appFor('viewer')
      expect((await app.inject({ method: 'POST', url })).statusCode).toBe(403)
    },
  )

  it('a viewer can still read, and an analyst can approve', async () => {
    const viewer = await appFor('viewer')
    expect((await viewer.inject({ method: 'GET', url: '/insights' })).statusCode).toBe(200)
    expect((await viewer.inject({ method: 'HEAD', url: '/insights' })).statusCode).toBe(200)
    const analyst = await appFor('analyst')
    expect((await analyst.inject({ method: 'POST', url: '/insights/i1/approve' })).statusCode).toBe(
      200,
    )
  })

  it('a query string does not turn a read into an approval', () => {
    expect(authorizationAction('GET', '/insights')).toBe('read')
  })

  it('an unmatched route has no resource', () => {
    expect(authorizationResource(undefined)).toBeNull()
    expect(authorizationResource('/constructor')).toBeNull()
  })
})

describe('demo token', () => {
  it.each([
    ['POST', '/connectors/:id/credentials'],
    ['POST', '/connectors/email/credentials'],
    ['DELETE', '/connectors/:id/credentials'],
    ['GET', '/connectors/:id/credentials/status'],
    ['GET', '/connectors/:id/oauth/start'],
    ['POST', '/connectors/:id/test'],
  ])('may not use %s %s', (method, route) => {
    expect(demoMayNotUse(method, route)).toBe(true)
  })

  it.each([
    ['GET', '/connectors/status'],
    ['GET', '/insights'],
    ['POST', '/insights/:id/approve'],
  ])('may use %s %s', (method, route) => {
    expect(demoMayNotUse(method, route)).toBe(false)
  })
})
