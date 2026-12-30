// OpenAPI 3.1 document generated from the live route registry, so the
// specification always reflects the routes that actually exist.
import { z } from 'zod';
import { REGISTRY } from './lib/route.ts';

const ERROR_SCHEMA = {
  type: 'object',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message', 'requestId'],
      properties: {
        code: { type: 'string', enum: ['VALIDATION_FAILED', 'UNAUTHENTICATED', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'VERSION_CONFLICT', 'IDEMPOTENCY_MISMATCH', 'RATE_LIMITED', 'CSRF_FAILED', 'ORIGIN_REJECTED', 'PAYLOAD_TOO_LARGE', 'UNAVAILABLE', 'INTERNAL'] },
        message: { type: 'string' },
        requestId: { type: 'string' },
        details: {},
      },
    },
  },
};

const toSchema = (s: z.ZodType) => z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' });

export function buildOpenApi() {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of REGISTRY) {
    const p = r.path.replace(/:([A-Za-z]+)/g, '{$1}');
    const params = [...r.path.matchAll(/:([A-Za-z]+)/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    if (r.query) {
      const qs = toSchema(r.query) as { properties?: Record<string, unknown>; required?: string[] };
      for (const [name, schema] of Object.entries(qs.properties ?? {})) {
        params.push({ name, in: 'query', required: (qs.required ?? []).includes(name), schema: schema as { type: string } });
      }
    }
    if (r.idempotent) params.push({ name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string' } });
    const security = r.auth === 'public' ? [] : [{ sessionCookie: [] }, { bearer: [] }];
    const responses: Record<string, unknown> = {};
    for (const [code, desc] of Object.entries(r.responses ?? { 200: 'OK' })) responses[code] = { description: desc };
    responses.default = { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } };
    (paths[p] ??= {})[r.method] = {
      tags: [r.tag],
      summary: r.summary,
      security,
      parameters: params,
      ...(r.body ? { requestBody: { required: true, content: { 'application/json': { schema: toSchema(r.body) } } } } : {}),
      responses,
      'x-auth': r.auth,
      ...(r.permission ? { 'x-permission': r.permission } : {}),
      ...(r.audit ? { 'x-audit-events': r.audit } : {}),
      'x-rate-limit': r.rateLimit === 'auth' ? 'auth (per IP, per minute)' : 'general (per IP, per minute)',
      'x-csrf': r.auth !== 'public' && r.method !== 'get' ? 'X-CSRF-Token required for cookie sessions' : 'not required',
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Arunga Dev Studio API',
      version: '0.1.0',
      description: 'Generated from the running route registry. Only implemented endpoints appear here.',
    },
    servers: [{ url: '/' }],
    paths,
    components: {
      schemas: { Error: ERROR_SCHEMA },
      securitySchemes: {
        sessionCookie: { type: 'apiKey', in: 'cookie', name: 'ads_session' },
        bearer: { type: 'http', scheme: 'bearer', description: 'Native clients (mobile/desktop) only' },
      },
    },
  };
}
