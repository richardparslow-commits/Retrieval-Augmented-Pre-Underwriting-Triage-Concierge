// Shared API edge defenses for every Concierge route (RATC-001, RATC-004, RATC-008).
//
// Wired into server/chatRoute.ts and server/webhookRoute.ts so both /api/chat and
// /api/lead get the same gate before any validation or outbound network call:
//   * security headers on every response (no-store, nosniff, no-referrer, DENY)
//   * an explicit ALLOWED_ORIGINS allowlist (no wildcard) + scoped CORS preflight
//   * a stateless HMAC-SHA256 session/CSRF token issued by GET /api/session
//   * bounded per-IP + per-session sliding-window rate limits (429 + Retry-After)
//   * an optional LEAD_INGEST_BEARER_TOKEN for server-to-server lead ingest
//   * Idempotency-Key deduplication for lead replays
//   * a fail-closed INTAKE_LOCKED (locked unless INTAKE_LOCKED === 'false')
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

export const SESSION_HEADER = 'X-Concierge-Token'
export const IDEMPOTENCY_HEADER = 'Idempotency-Key'
export const SESSION_MAX_AGE_MS = 10 * 60_000 // a token is valid for 10 minutes
export const SESSION_MAX_WINDOW_MS = 30 * 60_000 // and never longer than 30 minutes

export type Env = Record<string, string | undefined>

export function getEnv(): Env {
  return (globalThis as typeof globalThis & { process?: { env?: Env } }).process?.env ?? {}
}

/** Comma-separated ALLOWED_ORIGINS. A wildcard entry is never accepted. */
export function allowedOrigins(env: Env = getEnv()): string[] {
  return (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0 && origin !== '*')
}

export function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
}

/** RATC-003: fail closed — intake stays locked unless explicitly opened. */
export function intakeLocked(env: Env = getEnv()): boolean {
  return env.INTAKE_LOCKED !== 'false'
}

/** RATC-008: headers attached to every API response, including preflight. */
export function securityHeaders(): Record<string, string> {
  return {
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Pragma': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  }
}

/** CORS is echoed only for an allowlisted Origin, never `*`. */
export function scopedCorsHeaders(origin: string | null, allowed: string[]): Record<string, string> {
  if (!origin || !allowed.includes(origin)) return {}
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Headers': 'Content-Type, X-Concierge-Token, Idempotency-Key, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Max-Age': '600',
    'Vary': 'Origin',
  }
}

export function json(body: unknown, status = 200, cors: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...securityHeaders(), ...cors },
  })
}

/** Add security/CORS headers to a Response built elsewhere (e.g. readBoundedJson). */
export function withSecurityHeaders(response: Response, cors: Record<string, string> = {}): Response {
  const headers = new Headers(response.headers)
  for (const [name, value] of Object.entries(securityHeaders())) headers.set(name, value)
  for (const [name, value] of Object.entries(cors)) headers.set(name, value)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

function preflightResponse(origin: string | null, allowed: string[]): Response {
  return new Response(null, { status: 204, headers: { ...securityHeaders(), ...scopedCorsHeaders(origin, allowed) } })
}

function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function hmac(secret: string, message: string): string {
  return createHmac('sha256', secret).update(message).digest('hex')
}

/** Stateless HMAC-SHA256 session/CSRF token: `<issuedAtMs>.<expiresAtMs>.<hmacHex>`. */
export function issueSessionToken(secret: string, nowMs = Date.now()): string {
  const issued = String(nowMs)
  const expires = String(nowMs + SESSION_MAX_AGE_MS)
  return `${issued}.${expires}.${hmac(secret, `${issued}.${expires}`)}`
}

export function verifySessionToken(token: string | null, secret: string, nowMs = Date.now()): boolean {
  if (!token || !secret) return false
  const parts = token.split('.')
  if (parts.length !== 3) return false
  const [issued, expires, signature] = parts
  if (!/^\d+$/.test(issued) || !/^\d+$/.test(expires)) return false
  const issuedMs = Number(issued)
  const expiresMs = Number(expires)
  if (!Number.isSafeInteger(issuedMs) || !Number.isSafeInteger(expiresMs)) return false
  if (issuedMs > nowMs + 5_000 || expiresMs <= nowMs) return false
  if (expiresMs - issuedMs > SESSION_MAX_WINDOW_MS) return false
  return constantTimeEquals(signature, hmac(secret, `${issued}.${expires}`))
}

/**
 * GET /api/session — issues the stateless session token and reports the intake
 * lock, so the widget fails closed before it collects or sends anything.
 */
export function handleSessionRequest(request: Request, env: Env = getEnv()): Response {
  const allowed = allowedOrigins(env)
  const origin = request.headers.get('origin')
  const cors = scopedCorsHeaders(origin, allowed)
  if (!origin || !allowed.includes(origin)) return json({ error: 'Origin not permitted' }, 403, cors)
  if (request.method === 'OPTIONS') return preflightResponse(origin, allowed)
  if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405, cors)
  const limited = enforceRateLimit(request, sessionRateLimiter, {
    scope: 'session',
    max: positiveInt(env.RATE_LIMIT_SESSION_MAX, 60),
    windowMs: positiveInt(env.RATE_LIMIT_SESSION_WINDOW_MS, 60_000),
    cors,
  })
  if (limited) return limited
  const secret = env.SESSION_SIGNING_SECRET
  if (!secret) return json({ error: 'Session service is not configured' }, 503, cors)
  return json({ token: issueSessionToken(secret), intakeLocked: intakeLocked(env) }, 200, cors)
}

/** RATC-001/004: a missing or unlisted Origin is rejected with 403. */
export function checkOrigin(request: Request, env: Env = getEnv()): { cors: Record<string, string>; response?: Response } {
  const allowed = allowedOrigins(env)
  const origin = request.headers.get('origin')
  const cors = scopedCorsHeaders(origin, allowed)
  if (!origin || allowed.length === 0 || !allowed.includes(origin)) {
    return { cors, response: json({ error: 'Origin not permitted' }, 403, cors) }
  }
  return { cors }
}

/** RATC-001/004: require the signed token presented in `X-Concierge-Token`. */
export function checkSession(request: Request, env: Env = getEnv(), cors: Record<string, string> = {}): Response | null {
  const secret = env.SESSION_SIGNING_SECRET
  if (!secret) return json({ error: 'Session service is not configured' }, 503, cors)
  if (!verifySessionToken(request.headers.get(SESSION_HEADER), secret)) {
    return json({ error: 'A valid session token is required' }, 401, cors)
  }
  return null
}

/** Optional inbound service credential for server-to-server lead ingest. */
export function checkIngestBearer(request: Request, env: Env = getEnv(), cors: Record<string, string> = {}): Response | null {
  const expected = env.LEAD_INGEST_BEARER_TOKEN
  if (!expected) return null
  const supplied = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim()
  if (!supplied || !constantTimeEquals(supplied, expected)) {
    return json({ error: 'An ingest credential is required' }, 401, cors)
  }
  return null
}

export function getClientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for')
  if (forwarded) return forwarded.split(',')[0].trim().slice(0, 64) || 'unknown'
  return request.headers.get('cf-connecting-ip')?.slice(0, 64) ?? 'unknown'
}

/** Bounded in-memory sliding-window rate limiter (per IP + per session). */
export class RateLimiter {
  private readonly buckets = new Map<string, { count: number; windowStart: number }>()
  private readonly maxBuckets: number

  constructor(maxBuckets = 100_000) {
    this.maxBuckets = maxBuckets
  }

  allow(key: string, max: number, windowMs: number): { allowed: boolean; retryAfter: number } {
    const now = Date.now()
    if (this.buckets.size >= this.maxBuckets) {
      const oldest = this.buckets.keys().next().value
      if (oldest !== undefined) this.buckets.delete(oldest)
    }
    const entry = this.buckets.get(key)
    if (!entry || now - entry.windowStart >= windowMs) {
      this.buckets.set(key, { count: 1, windowStart: now })
      return { allowed: true, retryAfter: 0 }
    }
    entry.count += 1
    if (entry.count > max) {
      const retryAfter = Math.max(1, Math.ceil((windowMs - (now - entry.windowStart)) / 1000))
      return { allowed: false, retryAfter }
    }
    return { allowed: true, retryAfter: 0 }
  }

  reset(): void {
    this.buckets.clear()
  }
}

export const chatRateLimiter = new RateLimiter()
export const leadRateLimiter = new RateLimiter()
export const sessionRateLimiter = new RateLimiter()

export function enforceRateLimit(
  request: Request,
  limiter: RateLimiter,
  options: { scope: string; max: number; windowMs: number; cors: Record<string, string> },
): Response | null {
  const session = request.headers.get(SESSION_HEADER) ?? 'nosession'
  const key = `${options.scope}:${getClientIp(request)}:${session.slice(0, 96)}`
  const { allowed, retryAfter } = limiter.allow(key, options.max, options.windowMs)
  if (!allowed) {
    const response = json({ error: 'Too many requests' }, 429, options.cors)
    response.headers.set('Retry-After', String(retryAfter))
    return response
  }
  return null
}

export type IdempotencyOutcome = 'new' | 'replay' | 'conflict'

/** Dedupe lead replays: the same key + payload is a replay; the same key with a
 * different payload is a conflict (409) instead of a second CRM write. */
export class IdempotencyCache {
  private readonly entries = new Map<string, { digest: string; expiresAt: number }>()
  private readonly ttlMs: number
  private readonly max: number

  constructor(ttlMs = 5 * 60_000, max = 5_000) {
    this.ttlMs = ttlMs
    this.max = max
  }

  claim(key: string, digest: string): IdempotencyOutcome {
    const now = Date.now()
    if (this.entries.size >= this.max) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    const prior = this.entries.get(key)
    if (prior && prior.expiresAt > now) return prior.digest === digest ? 'replay' : 'conflict'
    this.entries.set(key, { digest, expiresAt: now + this.ttlMs })
    return 'new'
  }

  reset(): void {
    this.entries.clear()
  }

  /** Free a claim so a failed handoff can be retried with the same key. */
  release(key: string): void {
    this.entries.delete(key)
  }
}

export const leadIdempotency = new IdempotencyCache()

/** Test seam: clear the in-memory edge state between suites. */
export function resetEdgeState(): void {
  chatRateLimiter.reset()
  leadRateLimiter.reset()
  sessionRateLimiter.reset()
  leadIdempotency.reset()
}

export function payloadDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex')
}

export interface EdgeGuard {
  cors: Record<string, string>
  reject: Response | null
}

/**
 * The shared gate for POST /api/chat and POST /api/lead: preflight, Origin
 * allowlist, session token, then rate limit — all before validation or any
 * outbound call.
 */
export function guardEdge(
  request: Request,
  options: { scope: string; limiter: RateLimiter; max: number; windowMs: number },
  env: Env = getEnv(),
): EdgeGuard {
  const allowed = allowedOrigins(env)
  const origin = request.headers.get('origin')
  const cors = scopedCorsHeaders(origin, allowed)
  if (request.method === 'OPTIONS') {
    const permitted = Boolean(origin && allowed.includes(origin))
    return { cors, reject: permitted ? preflightResponse(origin, allowed) : json({ error: 'Origin not permitted' }, 403, cors) }
  }
  const originCheck = checkOrigin(request, env)
  if (originCheck.response) return { cors, reject: originCheck.response }
  const sessionReject = checkSession(request, env, cors)
  if (sessionReject) return { cors, reject: sessionReject }
  const rateReject = enforceRateLimit(request, options.limiter, {
    scope: options.scope,
    max: options.max,
    windowMs: options.windowMs,
    cors,
  })
  return { cors, reject: rateReject }
}
