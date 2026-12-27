import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'
import { registerJsonBodyParser } from '../json-body.js'

async function post(payload: string) {
  const app = Fastify()
  registerJsonBodyParser(app)
  app.post('/echo', async (request) => ({
    body: request.body,
    raw: (request as unknown as { rawBody: Buffer }).rawBody.toString('utf8'),
  }))
  return app.inject({
    method: 'POST',
    url: '/echo',
    headers: { 'content-type': 'application/json' },
    payload,
  })
}

describe('JSON body parser', () => {
  it('answers malformed JSON with a 400, not a 500', async () => {
    expect((await post('{"a":')).statusCode).toBe(400)
  })

  it('refuses a prototype-poisoning body', async () => {
    expect((await post('{"__proto__":{"admin":true}}')).statusCode).toBe(400)
  })

  it('keeps the exact bytes for webhook signatures', async () => {
    const res = await post('{ "a" : 1 }')
    expect(res.json()).toEqual({ body: { a: 1 }, raw: '{ "a" : 1 }' })
  })

  it('reads a blank body as an empty object', async () => {
    expect((await post('  ')).json().body).toEqual({})
  })
})
