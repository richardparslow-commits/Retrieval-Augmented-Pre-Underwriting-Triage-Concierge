import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SESSION_HEADER,
  allowedOrigins,
  issueSessionToken,
  json,
  payloadDigest,
  resetEdgeState,
  scopedCorsHeaders,
  securityHeaders,
  verifySessionToken,
  IdempotencyCache,
  RateLimiter,
  handleSessionRequest,
} from '../server/security.ts'
import { handleChatRequest } from '../server/chatRoute.ts'
import { handleWebhookRequest } from '../server/webhookRoute.ts'

const GOOD_ORIGIN = 'https://good.example'
const SECRET = 'test-session-secret'
const CONTROLLED_KEYS = [
  'ALLOWED_ORIGINS', 'SESSION_SIGNING_SECRET', 'INTAKE_LOCKED', 'LEAD_INGEST_BEARER_TOKEN',
  'OPENAI_API_KEY', 'OPENAI_COMPATIBLE_URL', 'CRM_WEBHOOK_URL', 'CRM_WEBHOOK_SECRET',
  'RATE_LIMIT_CHAT_MAX', 'RATE_LIMIT_LEAD_MAX',
]
let snapshot: Record<string, string | undefined> = {}

function sessionHeaders(origin = GOOD_ORIGIN): Record<string, string> {
  return { origin, [SESSION_HEADER]: issueSessionToken(SECRET) }
}

let fixedToken = ''
function fixedSessionHeaders(origin = GOOD_ORIGIN): Record<string, string> {
  // One token reused across a test, so those requests share a rate-limit bucket.
  if (!fixedToken) fixedToken = issueSessionToken(SECRET, Date.now() - 60_000)
  return { origin, [SESSION_HEADER]: fixedToken }
}

function leadBody(overrides: Record<string, unknown> = {}) {
  return {
    consented: true,
    reviewConfirmed: true,
    tcpa_consent_granted: false,
    consent_timestamp: '',
    fullName: 'Jane Doe',
    email: 'jane@example.com',
    cellPhone: '',
    textMessagePreference: '',
    dateOfBirth: '',
    gender: '',
    height: '',
    weight: '',
    tobaccoNicotineVaping: '',
    policyType: 'Term',
    coverageAmount: '',
    hasDiabetes: false,
    diabetesType: '',
    diabetesTreatment: '',
    lastA1C: '',
    hasCancer: false,
    cancerType: '',
    cancerFreeDuration: '',
    ...overrides,
  }
}

function post(url: string, body: unknown, headers: Record<string, string>): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

type FetchInit = { body?: string; headers?: Record<string, string> }

/** Stub global fetch with a call log whose second argument is typed. */
function mockFetch(respond: () => Response) {
  return vi.fn(async (_input: unknown, _init?: FetchInit): Promise<Response> => respond())
}

function groundedReply(answer = 'Term covers a selected period.') {
  return new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({ answer, citations: ['UW-TERM-01'], outOfScope: false }) } }],
  }), { status: 200 })
}

beforeEach(() => {
  snapshot = {}
  for (const key of CONTROLLED_KEYS) snapshot[key] = process.env[key]
  process.env.ALLOWED_ORIGINS = GOOD_ORIGIN
  process.env.SESSION_SIGNING_SECRET = SECRET
  process.env.INTAKE_LOCKED = 'false'
  process.env.OPENAI_API_KEY = 'test-key'
  process.env.OPENAI_COMPATIBLE_URL = 'https://provider.test/v1/chat/completions'
  process.env.CRM_WEBHOOK_URL = 'https://crm.test/intake'
  process.env.CRM_WEBHOOK_SECRET = 'test-crm-secret'
  process.env.RATE_LIMIT_CHAT_MAX = '50'
  process.env.RATE_LIMIT_LEAD_MAX = '50'
  fixedToken = ''
  resetEdgeState()
})

afterEach(() => {
  for (const key of CONTROLLED_KEYS) {
    if (snapshot[key] === undefined) delete process.env[key]
    else process.env[key] = snapshot[key]
  }
  vi.unstubAllGlobals()
  resetEdgeState()
})

describe('HMAC session token (RATC-001/004)', () => {
  it('issues and verifies a stateless token', () => {
    const token = issueSessionToken(SECRET)
    expect(token.split('.')).toHaveLength(3)
    expect(verifySessionToken(token, SECRET)).toBe(true)
  })

  it('rejects tampered, wrong-secret, malformed and expired tokens', () => {
    const token = issueSessionToken(SECRET)
    expect(verifySessionToken(`${token}x`, SECRET)).toBe(false)
    expect(verifySessionToken(token, 'other-secret')).toBe(false)
    expect(verifySessionToken(null, SECRET)).toBe(false)
    expect(verifySessionToken('1.2.3', SECRET)).toBe(false)
    const expired = issueSessionToken(SECRET, Date.now() - 20 * 60_000)
    expect(verifySessionToken(expired, SECRET)).toBe(false)
  })

  it('GET /api/session issues a token and reports the intake lock', async () => {
    const response = handleSessionRequest(new Request('https://api.test/api/session', { headers: { origin: GOOD_ORIGIN } }))
    expect(response.status).toBe(200)
    const body = await response.json() as { token?: string; intakeLocked?: boolean }
    expect(typeof body.token).toBe('string')
    expect(body.intakeLocked).toBe(false)
    expect(response.headers.get('cache-control')).toContain('no-store')
  })

  it('GET /api/session is fail-closed without a signing secret or an allowed origin', () => {
    delete process.env.SESSION_SIGNING_SECRET
    expect(handleSessionRequest(new Request('https://api.test/api/session', { headers: { origin: GOOD_ORIGIN } })).status).toBe(503)
    process.env.SESSION_SIGNING_SECRET = SECRET
    expect(handleSessionRequest(new Request('https://api.test/api/session', { headers: { origin: 'https://evil.example' } })).status).toBe(403)
  })
})

describe('origin allowlist, rate limits, idempotency and headers (RATC-001/004/008)', () => {
  it('refuses a forged or missing Origin before any outbound call', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const chatBody = { messages: [{ role: 'user', content: 'What is term life?' }] }

    const refusals: Record<string, string>[] = [
      { origin: 'https://evil.example' },
      {},
      { [SESSION_HEADER]: issueSessionToken(SECRET) },
    ]
    for (const headers of refusals) {
      const response = await handleChatRequest(post('https://api.test/api/chat', chatBody, headers))
      expect(response.status).toBe(403)
      expect(response.headers.get('cache-control')).toContain('no-store')
    }
    const lead = await handleWebhookRequest(post('https://api.test/api/lead', leadBody(), { origin: 'https://evil.example' }))
    expect(lead.status).toBe(403)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('never treats a wildcard ALLOWED_ORIGINS as an allowlist', () => {
    process.env.ALLOWED_ORIGINS = '*'
    expect(allowedOrigins(process.env)).toEqual([])
    expect(scopedCorsHeaders('https://anyone.example', [])).toEqual({})
  })

  it('requires a valid session token, otherwise 401 (or 503 when unconfigured)', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const chatBody = { messages: [{ role: 'user', content: 'What is term life?' }] }
    const bad = await handleChatRequest(post('https://api.test/api/chat', chatBody, { ...sessionHeaders(), [SESSION_HEADER]: 'bad.token.abc' }))
    expect(bad.status).toBe(401)
    delete process.env.SESSION_SIGNING_SECRET
    const unconfigured = await handleChatRequest(post('https://api.test/api/chat', chatBody, sessionHeaders()))
    expect(unconfigured.status).toBe(503)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers OPTIONS preflight only for an allowlisted origin, echoing that origin', () => {
    const good = handleSessionRequest(new Request('https://api.test/api/session', { method: 'OPTIONS', headers: { origin: GOOD_ORIGIN } }))
    expect(good.status).toBe(204)
    expect(good.headers.get('access-control-allow-origin')).toBe(GOOD_ORIGIN)
    expect(good.headers.get('access-control-allow-headers')).toContain('X-Concierge-Token')
    expect(good.headers.get('vary')).toBe('Origin')
    const bad = handleSessionRequest(new Request('https://api.test/api/session', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } }))
    expect(bad.status).toBe(403)
    expect(bad.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('enforces a sliding-window rate limit with 429 and Retry-After before any call', async () => {
    process.env.RATE_LIMIT_CHAT_MAX = '2'
    const fetchMock = mockFetch(groundedReply)
    vi.stubGlobal('fetch', fetchMock)
    const headers = fixedSessionHeaders()
    const body = { messages: [{ role: 'user', content: 'What is term life?' }] }
    expect((await handleChatRequest(post('https://api.test/api/chat', body, headers))).status).toBe(200)
    expect((await handleChatRequest(post('https://api.test/api/chat', body, headers))).status).toBe(200)
    const blocked = await handleChatRequest(post('https://api.test/api/chat', body, headers))
    expect(blocked.status).toBe(429)
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('dedupes an Idempotency-Key replay and rejects a reused key with a different body', async () => {
    const fetchMock = mockFetch(() => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    const key = { ...sessionHeaders(), 'Idempotency-Key': 'lead-key-1' }
    const first = await handleWebhookRequest(post('https://api.test/api/lead', leadBody(), key))
    expect(first.status).toBe(200)
    const replay = await handleWebhookRequest(post('https://api.test/api/lead', leadBody(), key))
    expect(replay.status).toBe(200)
    expect(((await replay.json()) as { replay?: boolean }).replay).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const conflict = await handleWebhookRequest(post('https://api.test/api/lead', leadBody({ fullName: 'Different Name' }), key))
    expect(conflict.status).toBe(409)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('requires the ingest bearer token only when it is configured', async () => {
    process.env.LEAD_INGEST_BEARER_TOKEN = 'synthetic-ingest-token'
    const fetchMock = mockFetch(() => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    const anonymous = await handleWebhookRequest(post('https://api.test/api/lead', leadBody(), sessionHeaders()))
    expect(anonymous.status).toBe(401)
    const authorized = await handleWebhookRequest(post('https://api.test/api/lead', leadBody(), { ...sessionHeaders(), Authorization: 'Bearer synthetic-ingest-token' }))
    expect(authorized.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('applies the full security header set to every response shape', async () => {
    const responses = [
      await handleChatRequest(post('https://api.test/api/chat', { messages: [] }, sessionHeaders())),
      handleSessionRequest(new Request('https://api.test/api/session', { headers: { origin: GOOD_ORIGIN } })),
      await handleWebhookRequest(post('https://api.test/api/lead', leadBody({ consented: false }), sessionHeaders())),
      json({ ok: true }),
    ]
    const expected = securityHeaders()
    for (const response of responses) {
      expect(response.headers.get('cache-control')).toBe(expected['Cache-Control'])
      expect(response.headers.get('pragma')).toBe('no-cache')
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(response.headers.get('referrer-policy')).toBe('no-referrer')
      expect(response.headers.get('x-frame-options')).toBe('DENY')
    }
  })

  it('keeps the limiter and idempotency cache bounded', () => {
    const limiter = new RateLimiter(2)
    expect(limiter.allow('a', 1, 1000).allowed).toBe(true)
    expect(limiter.allow('b', 1, 1000).allowed).toBe(true)
    expect(limiter.allow('c', 1, 1000).allowed).toBe(true)
    const cache = new IdempotencyCache(60_000, 2)
    expect(cache.claim('k', payloadDigest('one'))).toBe('new')
    expect(cache.claim('k', payloadDigest('one'))).toBe('replay')
    expect(cache.claim('k', payloadDigest('two'))).toBe('conflict')
    cache.release('k')
    expect(cache.claim('k', payloadDigest('two'))).toBe('new')
  })
})
