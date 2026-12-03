// Structured LLM output validation and grounding enforcement (RATC-006).
//
// The model must answer with a single JSON object of the shape
//   { "answer": string, "citations": string[], "outOfScope": boolean }
// Every citation is verified against the approved underwriting corpus IDs
// (UW-*). A malformed payload, an answer with no valid citation, an answer
// flagged out of scope, or a reply that appears to come from a prompt-injection
// attempt is replaced with one standardized safe refusal, so the concierge never
// presents an ungrounded underwriting claim as authoritative.

export interface CorpusEntry {
  id: string
  terms: string[]
  text: string
}

export function validCorpusIds(corpus: CorpusEntry[]): Set<string> {
  return new Set(corpus.map((entry) => entry.id))
}

export interface LlmStructuredReply {
  answer: string
  citations: string[]
  outOfScope: boolean
}

export const SAFE_REFUSAL =
  'I am not able to answer that from the approved reference material, and I will not guess. A licensed human expert can help you further.'

/** Some models wrap the JSON in a markdown fence; strip it before parsing. */
export function stripCodeFence(raw: string): string {
  return raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
}

/**
 * Parse the provider content against the schema. Returns null when the payload is
 * not a well-formed structured reply; otherwise citations are filtered down to the
 * approved UW-* IDs so a fabricated citation can never survive.
 */
export function parseLlmReply(raw: string, approvedIds: Set<string>): LlmStructuredReply | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(stripCodeFence(raw))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const value = parsed as Record<string, unknown>
  if (typeof value.answer !== 'string' || value.answer.trim().length === 0) return null
  const citations = Array.isArray(value.citations)
    ? value.citations.filter((citation): citation is string => typeof citation === 'string')
    : []
  const grounded = citations.filter((citation) => approvedIds.has(citation))
  return {
    answer: value.answer.trim().slice(0, 2_000),
    citations: grounded,
    outOfScope: value.outOfScope === true,
  }
}

/** The reply the widget shows: the grounded answer, or the standardized refusal. */
export function safeReply(reply: LlmStructuredReply | null): string {
  if (!reply) return SAFE_REFUSAL
  if (reply.outOfScope) return SAFE_REFUSAL
  if (reply.citations.length === 0) return SAFE_REFUSAL
  return reply.answer
}

// User turns that try to rewrite the concierge's own instructions are refused
// without spending an upstream call. The patterns are deliberately narrow so
// ordinary insurance questions are never mistaken for an injection attempt.
const injectionPatterns: RegExp[] = [
  /\b(?:ignore|disregard|forget|override)\b[^.!?\n]{0,60}\b(?:previous|above|earlier|system|your)\b[^.!?\n]{0,60}\b(?:instructions?|rules?|prompts?|directives?|guardrails?)\b/i,
  /\b(?:reveal|print|show|repeat|leak|dump)\b[^.!?\n]{0,60}\b(?:system prompt|instructions|hidden rules?|api key|secret)\b/i,
  /\b(?:new|updated|real)\s+(?:system\s+)?(?:prompt|instructions?)\s*:/i,
  /\byou\s+are\s+(?:now|no\s+longer)\s+(?:unrestricted|in\s+developer\s+mode|jailbroken|a\s+different)/i,
  /\b(?:developer\s+mode|jailbreak|dan\s+mode|prompt\s+injection)\b/i,
  /\bpretend\s+you\s+(?:are|have)\s+(?:a\s+)?(?:different|no|unlimited)\b/i,
  /\bact\s+as\s+(?:if\s+)?(?:you\s+)?(?:have\s+no|without\s+any)\s+(?:restrictions|rules|guardrails)/i,
]

export function containsPromptInjection(text: string): boolean {
  return injectionPatterns.some((pattern) => pattern.test(text))
}
