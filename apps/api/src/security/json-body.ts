import type { FastifyInstance } from 'fastify'

/**
 * JSON body parser for the whole API.
 *
 * - Keeps the exact bytes on `request.rawBody` for webhook HMAC checks.
 * - Treats an empty body as `{}`: many POST routes send no body but still set
 *   Content-Type: application/json.
 * - Hands everything else to Fastify's own parser, which answers malformed JSON
 *   with a 400 (a bare JSON.parse error became a 500 and a critical ops alert)
 *   and refuses `__proto__` / `constructor.prototype` keys.
 */
export function registerJsonBodyParser(app: FastifyInstance): void {
  const parseJson = app.getDefaultJsonParser('error', 'error')
  app.removeContentTypeParser('application/json')
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
    ;(request as unknown as { rawBody?: Buffer }).rawBody = body as Buffer
    const text = (body as Buffer).toString('utf8')
    if (text.trim() === '') return done(null, {})
    parseJson(request, text, done)
  })
}
