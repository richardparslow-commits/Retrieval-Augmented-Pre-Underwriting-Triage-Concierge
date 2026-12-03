import { type UnderwritingState } from './types'

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

const SESSION_HEADER = 'X-Concierge-Token'

export interface ConciergeSession {
  token: string
  /** RATC-003: the server reports its fail-closed intake lock here. */
  intakeLocked: boolean
}

// The session token is kept in module memory only — never localStorage,
// sessionStorage, or a cookie the page can read — because it authorizes the
// submission of collected pre-underwriting information.
let conciergeSession: ConciergeSession | null = null

export function currentConciergeSession(): ConciergeSession | null {
  return conciergeSession
}

export function clearConciergeSession(): void {
  conciergeSession = null
}

/** GET /api/session — obtain the signed HMAC session token and intake lock state. */
export async function loadConciergeSession(): Promise<ConciergeSession> {
  if (conciergeSession) return conciergeSession
  const response = await fetch('/api/session', { method: 'GET', credentials: 'include', redirect: 'error' })
  if (!response.ok) throw new Error('Chat service is unavailable')
  const data: unknown = await response.json()
  const session = data as { token?: unknown; intakeLocked?: unknown }
  if (typeof session.token === 'string') {
    conciergeSession = { token: session.token, intakeLocked: session.intakeLocked !== false }
    return conciergeSession
  }
  throw new Error('Chat service returned an unexpected response')
}

/** Thrown when the server refuses a handoff because intake is locked or the
 * review confirmation is missing — the widget reports it instead of retrying. */
export class IntakeClosedError extends Error {
  constructor() {
    super('Intake is closed')
    this.name = 'IntakeClosedError'
  }
}

export function isAccuracyBoundary(text: string): boolean {
  return /\b(estate planning|estate plan|trusts?|last will(?: and testament)?|will and testament|(?:my|a|the) will|inheritance strategy)\b/i.test(text)
}

export function isBindingQuoteRequest(text: string): boolean {
  return /\b(exact|guaranteed|binding|final)\b.*\b(quote|premium|rate|price)\b|\b(quote|premium|rate|price)\b.*\b(exact|guaranteed|binding|final)\b/i.test(text)
}

export async function getConciergeReply(messages: ChatMessage[]): Promise<string> {
  const { token } = await loadConciergeSession()
  const response = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [SESSION_HEADER]: token },
    credentials: 'include',
    body: JSON.stringify({ messages }),
  })
  if (!response.ok) throw new Error('Chat service is unavailable')
  const data: unknown = await response.json()
  if (
    typeof data === 'object' &&
    data !== null &&
    'reply' in data &&
    typeof data.reply === 'string'
  ) return data.reply
  throw new Error('Chat service returned an unexpected response')
}

export function buildLeadPayload(state: UnderwritingState): UnderwritingState {
  // Never assert TCPA consent for a phone number we don't hold.
  return state.cellPhone
    ? state
    : { ...state, tcpa_consent_granted: false, consent_timestamp: '' }
}

function createIdempotencyKey(): string {
  const uuid = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : ''
  return uuid || `lead-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export async function sendLeadToProfessional(state: UnderwritingState): Promise<void> {
  const { token } = await loadConciergeSession()
  const response = await fetch('/api/lead', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [SESSION_HEADER]: token,
      'Idempotency-Key': createIdempotencyKey(),
    },
    credentials: 'include',
    body: JSON.stringify(buildLeadPayload(state)),
  })
  // 403 = intake locked or the review confirmation is missing; 503 = the CRM is
  // not configured. Both are terminal for this widget, not a retryable failure.
  if (response.status === 403 || response.status === 503) throw new IntakeClosedError()
  if (!response.ok) throw new Error('Handoff failed')
}
