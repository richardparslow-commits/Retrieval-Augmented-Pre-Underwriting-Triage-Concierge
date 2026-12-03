// PHI minimization before any third-party LLM call (RATC-002).
//
// Deterministic scrubbers strip the identifiers the concierge does not need in
// order to answer an educational question — emails, phone numbers, exact dates
// (DOB or any calendar date), SSNs, policy/member IDs, street addresses and
// explicit "my name is ..." / "I am ..." assertions — and replace them with
// [REDACTED]. The outbound transcript is then bounded to the latest MAX_TURNS
// sanitized turns, so a full historical conversation (and every previously
// disclosed PHI value) is never re-transmitted to the provider on each turn.
// Collected intake values reach the CRM only through server/webhookRoute.ts.

export const REDACTED = '[REDACTED]'
export const MAX_TURNS = 6

export function scrubEmail(text: string): string {
  return text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, REDACTED)
}

export function scrubPhone(text: string): string {
  return text
    .replace(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/g, REDACTED)
    .replace(/\b\d{3}[\s.-]\d{4}\b/g, REDACTED)
}

export function scrubSsn(text: string): string {
  return text.replace(/\b\d{3}-\d{2}-\d{4}\b/g, REDACTED)
}

/** Exact dates of birth and any other calendar date are not needed by the LLM. */
export function scrubDates(text: string): string {
  return text
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, REDACTED)
    .replace(/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g, REDACTED)
    .replace(/\b\d{1,2}\s+(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{4}\b/gi, REDACTED)
}

/** Policy, member, claim and application identifiers. */
export function scrubAccountIds(text: string): string {
  return text
    .replace(/\b(?:policy|member|claim|application|client|account|group|contract)(?:\s*(?:number|no|#|id))?\s*[:#-]?\s*[A-Za-z0-9-]{4,}\b/gi, REDACTED)
}

export function scrubAddress(text: string): string {
  return text.replace(
    /\b\d{1,6}\s+(?:[A-Z][A-Za-z0-9.'-]*\s+){1,4}(?:[Ss]t(?:reet)?|[Aa]ve(?:nue)?|[Rr]d|[Rr]oad|[Bb]lvd|[Ll]n|[Ll]ane|[Dd]r|[Dd]rive|[Cc]t|[Cc]ourt|[Tt]errace?|[Ww]ay|[Pp]kwy|[Pp]arkway|[Hh]wy|[Hh]ighway)\b[^,.!?\n;]*/g,
    REDACTED,
  )
}

/** Long digit runs (member IDs, card numbers, application numbers). */
export function scrubLongDigits(text: string): string {
  return text.replace(/\b\d{5,}\b/g, REDACTED)
}

/** Redact explicit identity assertions: "my name is X", "I am X", "call me X".
 * The asserted value must look like a proper noun, so "I am not sure" is left intact. */
export function scrubIdentityAssertions(text: string): string {
  return text.replace(
    /\b(?:[Mm]y [Nn]ame is|[Mm]y [Nn]ame'?s|[Nn]ame is|[Cc]all me|[Ii] am|[Ii]['’]m)\s+[A-Z][A-Za-z'-]+(?:\s+[A-Z][A-Za-z'-]+){0,2}/g,
    REDACTED,
  )
}

function ageBand(digits: string): string {
  const years = Number(digits)
  return years < 30 ? 'under-30' : years < 50 ? '30s-40s' : years < 65 ? '50s-60s' : '65-plus'
}

/** Age is bucketed rather than disclosed exactly. */
export function bucketAge(text: string): string {
  return text
    .replace(/\b(?:age|aged)\s+(\d{2,3})\b/gi, (_all, digits: string) => `age bracket ${ageBand(digits)}`)
    .replace(/\b(\d{2,3})[\s-]+years?[\s-]+old\b/gi, (_all, digits: string) => `age bracket ${ageBand(digits)}`)
}

/** Deterministically minimize one turn of free text before it leaves the server. */
export function scrubPhi(text: string): string {
  return bucketAge(
    scrubLongDigits(
      scrubAccountIds(
        scrubAddress(
          scrubDates(
            scrubSsn(
              scrubPhone(
                scrubIdentityAssertions(
                  scrubEmail(text),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  )
}

export interface ScrubMessage {
  role: 'user' | 'assistant'
  content: string
}

/** Sanitize a bounded window (the latest MAX_TURNS) of conversation turns. */
export function scrubMessages(messages: ScrubMessage[]): ScrubMessage[] {
  return messages
    .slice(-MAX_TURNS)
    .map((message) => ({ role: message.role, content: scrubPhi(message.content) }))
}
