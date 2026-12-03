import { readBoundedJson } from './readBoundedJson.ts'
import {
  IDEMPOTENCY_HEADER,
  checkIngestBearer,
  getEnv,
  guardEdge,
  intakeLocked,
  json,
  leadIdempotency,
  leadRateLimiter,
  payloadDigest,
  positiveInt,
  withSecurityHeaders,
} from './security.ts'

export interface LeadPayload {
  consented: true
  // RATC-003: a lead may only reach the CRM after the applicant has explicitly
  // confirmed that a licensed professional may review the summary.
  reviewConfirmed: true
  tcpa_consent_granted: boolean
  consent_timestamp: string
  fullName: string
  email: string
  cellPhone: string
  textMessagePreference: 'yes' | 'no' | ''
  dateOfBirth: string
  gender: string
  height: string
  weight: string
  tobaccoNicotineVaping: string
  policyType: 'Term' | 'Whole Life' | 'IUL' | ''
  coverageAmount: string
  hasDiabetes: boolean
  diabetesType: string
  diabetesTreatment: string
  lastA1C: string
  hasCancer: boolean
  cancerType: string
  cancerFreeDuration: string
}

function isIsoTimestamp(value: unknown): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return false
  const time = Date.parse(value)
  return !Number.isNaN(time) && time <= Date.now() + 60_000
}

function isLeadPayload(value: unknown): value is LeadPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const payload = value as Partial<LeadPayload>
  const stringFields: (keyof LeadPayload)[] = [
    'fullName', 'email', 'cellPhone', 'textMessagePreference', 'dateOfBirth', 'gender',
    'height', 'weight', 'tobaccoNicotineVaping', 'policyType', 'coverageAmount',
    'diabetesType', 'diabetesTreatment', 'lastA1C', 'cancerType', 'cancerFreeDuration', 'consent_timestamp',
  ]
  const phone = typeof payload.cellPhone === 'string' ? payload.cellPhone.trim() : ''
  const validPhone = /^(?:\+?1)?[\d(). -]+$/.test(phone) &&
    /^1?\d{10}$/.test(phone.replace(/\D/g, ''))

  return payload.consented === true &&
    typeof payload.hasDiabetes === 'boolean' &&
    typeof payload.hasCancer === 'boolean' &&
    stringFields.every((field) => typeof payload[field] === 'string' && payload[field]!.length <= 200) &&
    typeof payload.email === 'string' &&
    (payload.email === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email)) &&
    typeof payload.cellPhone === 'string' &&
    payload.cellPhone.length <= 30 &&
    (phone === '' || validPhone) &&
    (payload.email !== '' || validPhone) &&
    typeof payload.tcpa_consent_granted === 'boolean' &&
    // Never accept asserted TCPA consent for a phone number we don't hold.
    (!payload.tcpa_consent_granted || (validPhone && isIsoTimestamp(payload.consent_timestamp))) &&
    (payload.policyType === '' || payload.policyType === 'Term' || payload.policyType === 'Whole Life' || payload.policyType === 'IUL') &&
    (payload.textMessagePreference === '' || payload.textMessagePreference === 'yes' || payload.textMessagePreference === 'no')
}

export async function handleWebhookRequest(request: Request): Promise<Response> {
  const env = getEnv()
  // RATC-001/004/008: preflight, Origin allowlist, session token and rate limit
  // run before any validation and before the CRM is contacted.
  const { cors, reject } = guardEdge(request, {
    scope: 'lead',
    limiter: leadRateLimiter,
    max: positiveInt(env.RATE_LIMIT_LEAD_MAX, 10),
    windowMs: positiveInt(env.RATE_LIMIT_LEAD_WINDOW_MS, 60_000),
  }, env)
  if (reject) return reject
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, cors)

  // RATC-003: fail closed. Nothing is read, validated, or forwarded while intake
  // is locked, which is the default unless INTAKE_LOCKED is explicitly "false".
  if (intakeLocked(env)) return json({ error: 'Intake is currently closed' }, 403, cors)

  // Optional inbound service credential for server-to-server ingest.
  const bearerReject = checkIngestBearer(request, env, cors)
  if (bearerReject) return bearerReject

  const parsed = await readBoundedJson(request, 16_384)
  if (!parsed.ok) return withSecurityHeaders(parsed.response, cors)
  const payload = parsed.value

  const reviewConfirmed = typeof payload === 'object' && payload !== null && 'reviewConfirmed' in payload && payload.reviewConfirmed === true
  if (!reviewConfirmed) return json({ error: 'Explicit professional-review confirmation is required' }, 403, cors)
  if (!isLeadPayload(payload)) return json({ error: 'Valid consent and contact information are required' }, 400, cors)

  const webhookUrl = env.CRM_WEBHOOK_URL
  const secret = env.CRM_WEBHOOK_SECRET
  if (!webhookUrl || !secret) return json({ error: 'CRM integration is not configured' }, 503, cors)

  let destination: URL
  try {
    destination = new URL(webhookUrl)
  } catch {
    return json({ error: 'CRM integration is not configured' }, 503, cors)
  }
  if (destination.protocol !== 'https:') return json({ error: 'CRM integration must use HTTPS' }, 503, cors)

  // Replay control: the same Idempotency-Key + body is answered from the first
  // result instead of writing to the CRM twice.
  const idempotencyKey = request.headers.get(IDEMPOTENCY_HEADER)
  if (idempotencyKey) {
    const outcome = leadIdempotency.claim(idempotencyKey.slice(0, 128), payloadDigest(payload))
    if (outcome === 'replay') return json({ ok: true, replay: true }, 200, cors)
    if (outcome === 'conflict') return json({ error: 'Idempotency-Key was already used for a different lead' }, 409, cors)
  }

  try {
    const result = await fetch(destination, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: ['Bearer', secret].join(' ') },
      body: JSON.stringify({
        consented: payload.consented,
        fullName: payload.fullName,
        email: payload.email,
        cellPhone: payload.cellPhone,
        tcpa_consent_granted: payload.tcpa_consent_granted,
        consent_timestamp: payload.consent_timestamp,
        textMessagePreference: payload.textMessagePreference,
        dateOfBirth: payload.dateOfBirth,
        gender: payload.gender,
        height: payload.height,
        weight: payload.weight,
        tobaccoNicotineVaping: payload.tobaccoNicotineVaping,
        policyType: payload.policyType,
        coverageAmount: payload.coverageAmount,
        hasDiabetes: payload.hasDiabetes,
        diabetesType: payload.hasDiabetes ? payload.diabetesType : '',
        diabetesTreatment: payload.hasDiabetes ? payload.diabetesTreatment : '',
        lastA1C: payload.hasDiabetes ? payload.lastA1C : '',
        hasCancer: payload.hasCancer,
        cancerType: payload.hasCancer ? payload.cancerType : '',
        cancerFreeDuration: payload.hasCancer ? payload.cancerFreeDuration : '',
        receivedAt: new Date().toISOString(),
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    })
    if (!result.ok) {
      if (idempotencyKey) leadIdempotency.release(idempotencyKey.slice(0, 128))
      return json({ error: 'CRM handoff failed' }, 502, cors)
    }
    return json({ ok: true }, 200, cors)
  } catch {
    if (idempotencyKey) leadIdempotency.release(idempotencyKey.slice(0, 128))
    return json({ error: 'CRM handoff failed' }, 502, cors)
  }
}
