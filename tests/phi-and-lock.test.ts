import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_TURNS, REDACTED, scrubMessages, scrubPhi } from '../server/phiMinimization.ts'
import { SESSION_HEADER, issueSessionToken, resetEdgeState } from '../server/security.ts'
import { handleChatRequest } from '../server/chatRoute.ts'
import { handleWebhookRequest } from '../server/webhookRoute.ts'

const GOOD_ORIGIN = 'https://good.example'
const SECRET = 'test-session-secret'
const CONTROLLED_KEYS = [
  'ALLOWED_ORIGINS', 'SESSION_SIGNING_SECRET', 'INTAKE_LOCKED',
  'OPENAI_API_KEY', 'OPENAI_COMPATIBLE_URL', 'CRM_WEBHOOK_URL', 'CRM_WEBHOOK_SECRET',
  'LLM_MAX_TOKENS',
]
let snapshot: Record<string, string | undefined> = {}

function sessionHeaders(): Record<string, string> {
  return { origin: GOOD_ORIGIN, [SESSION_HEADER]: issueSessionToken(SECRET) }
}

function leadBody(overrides: Record<string, unknown> = {}) {
  return {
    consented: true,
    reviewConfirmed: true,
    tcpa_consent_granted: false,
    consent_timestamp: '',
    fullName: 'Jane Doe',
    email: 'jane@example.com',
    cellPhone: '5125550100',
    textMessagePreference: 'no',
    dateOfBirth: '1990-05-14',
    gender: 'Female',
    height: "5'6",
    weight: '140 lb',
    tobaccoNicotineVaping: 'No',
    policyType: 'Term',
    coverageAmount: '$500,000',
    hasDiabetes: true,
    diabetesType: 'Type 2',
    diabetesTreatment: 'Pills',
    lastA1C: '7.1',
    hasCancer: false,
    cancerType: '',
    cancerFreeDuration: '',
    ...overrides,
  }
}

function post(url: string, body: unknown, headers: Record<string, string>): Request {
  return new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
}

type FetchInit = { body?: string; headers?: Record<string, string> }

/** Stub global fetch with a call log whose second argument is typed. */
function mockFetch(respond: () => Response) {
  return vi.fn(async (_input: unknown, _init?: FetchInit): Promise<Response> => respond())
}

function groundedReply() {
  return new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({ answer: 'Term covers a selected period.', citations: ['UW-TERM-01'], outOfScope: false }) } }],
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

describe('PHI minimization before the LLM call (RATC-002)', () => {
  it('redacts contact identifiers, exact dates, SSNs, policy ids and addresses', () => {
    const scrubbed = scrubPhi(
      'My name is Jane Doe, email jane@example.com, phone 512-555-0100, ' +
      'SSN 123-45-6789, DOB 1990-05-14, policy number POL-88231, ' +
      'living at 1200 Barton Springs Rd, Austin.',
    )
    for (const secret of ['Jane Doe', 'jane@example.com', '512-555-0100', '123-45-6789', '1990-05-14', 'POL-88231', '1200 Barton Springs Rd']) {
      expect(scrubbed).not.toContain(secret)
    }
    expect(scrubbed).toContain(REDACTED)
  })

  it('buckets an exact age instead of forwarding it', () => {
    expect(scrubPhi('I am 47 years old')).toContain('age bracket 30s-40s')
    expect(scrubPhi('I am 47 years old')).not.toMatch(/\b47\b/)
  })

  it('keeps the educational meaning of a health question', () => {
    const scrubbed = scrubPhi('Is Type 2 diabetes managed with insulin harder to get approved for?')
    expect(scrubbed).toContain('Type 2 diabetes')
    expect(scrubbed).toContain('insulin')
  })

  it('bounds the outbound context to the latest MAX_TURNS turns', () => {
    const transcript = Array.from({ length: 12 }, (_, index) => ({
      role: 'user' as const,
      content: `turn ${index} mentions jane@example.com and 512-555-0100`,
    }))
    const outbound = scrubMessages(transcript)
    expect(outbound).toHaveLength(MAX_TURNS)
    expect(outbound.at(-1)!.content).toContain('turn 11')
    expect(outbound.at(0)!.content).toContain('turn 6')
    expect(outbound.some((message) => message.content.includes('jane@example.com'))).toBe(false)
  })

  it('never forwards PHI in the outbound LLM request body', async () => {
    const fetchMock = vi.fn(async (_input: unknown, _init?: FetchInit) => groundedReply())
    vi.stubGlobal('fetch', fetchMock)
    const response = await handleChatRequest(post('https://api.test/api/chat', {
      messages: [{
        role: 'user',
        content: 'I am Jane Doe at jane@example.com, 512-555-0100, born 1990-05-14, SSN 123-45-6789, policy POL-88231. What about term cover?',
      }],
    }, sessionHeaders()))
    expect(response.status).toBe(200)
    const body = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body ?? '{}') as {
      messages: { role: string; content: string }[]
      max_tokens: number
    }
    const serialized = JSON.stringify(body.messages)
    for (const secret of ['Jane Doe', 'jane@example.com', '512-555-0100', '1990-05-14', '123-45-6789', 'POL-88231']) {
      expect(serialized).not.toContain(secret)
    }
    expect(body.messages.length).toBeLessThanOrEqual(MAX_TURNS + 1)
    expect(body.max_tokens).toBeGreaterThan(0)
    expect(body.max_tokens).toBeLessThanOrEqual(512)
  })

  it('caps the completion even when a larger value is configured', async () => {
    process.env.LLM_MAX_TOKENS = '100000'
    const fetchMock = mockFetch(groundedReply)
    vi.stubGlobal('fetch', fetchMock)
    await handleChatRequest(post('https://api.test/api/chat', { messages: [{ role: 'user', content: 'What is term life?' }] }, sessionHeaders()))
    const body = JSON.parse((fetchMock.mock.calls[0]?.[1] as { body: string }).body) as { max_tokens: number }
    expect(body.max_tokens).toBe(512)
  })
})

describe('fail-closed intake lock and review gate (RATC-003)', () => {
  it('refuses a lead while intake is locked, and never contacts the CRM', async () => {
    delete process.env.INTAKE_LOCKED
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const response = await handleWebhookRequest(post('https://api.test/api/lead', leadBody(), sessionHeaders()))
    expect(response.status).toBe(403)
    expect(((await response.json()) as { error?: string }).error).toContain('closed')
    expect(fetchMock).not.toHaveBeenCalled()

    process.env.INTAKE_LOCKED = 'true'
    expect((await handleWebhookRequest(post('https://api.test/api/lead', leadBody(), sessionHeaders()))).status).toBe(403)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses a lead without reviewConfirmed: true, even with intake open', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    expect((await handleWebhookRequest(post('https://api.test/api/lead', leadBody({ reviewConfirmed: false }), sessionHeaders()))).status).toBe(403)
    const body = leadBody()
    delete (body as Record<string, unknown>).reviewConfirmed
    expect((await handleWebhookRequest(post('https://api.test/api/lead', body, sessionHeaders()))).status).toBe(403)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('forwards only the approved CRM fields once intake is open and the review is confirmed', async () => {
    const fetchMock = mockFetch(() => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    const response = await handleWebhookRequest(post('https://api.test/api/lead', leadBody(), sessionHeaders()))
    expect(response.status).toBe(200)
    const options = fetchMock.mock.calls[0]?.[1] ?? {}
    const outbound = JSON.parse(options.body ?? '{}') as Record<string, unknown>
    expect(outbound.email).toBe('jane@example.com')
    expect(outbound.diabetesType).toBe('Type 2')
    expect(typeof outbound.receivedAt).toBe('string')
    expect(options.headers?.Authorization).toBe('Bearer test-crm-secret')
    // The review gate belongs to us, not to the CRM: it is never forwarded as data.
    expect(outbound).not.toHaveProperty('reviewConfirmed')
  })
})
