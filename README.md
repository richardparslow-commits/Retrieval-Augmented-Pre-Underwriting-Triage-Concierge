# Retrieval-Augmented-Pre-Underwriting-Triage-Concierge

React/TypeScript chat widget for educational life-insurance guidance and optional, non-binding pre-underwriting information collection.

## Development and build

```sh
npm install
npm run dev
npm run build
```

The Vite build compiles `src/main.tsx` into `dist/widget.js`, a single IIFE JavaScript bundle with all styles injected into the JS via `vite-plugin-css-injected-by-js`. Upload that file to WordPress and add:

```html
<script src="/path-to/widget.js" defer></script>
<div id="ai-chat-root"></div>
```

The script also creates `#ai-chat-root` if the container is omitted, and will not mount twice if executed more than once. The same `ChatWidget` component can be mounted in a React/Next.js app from `src/ChatWidget.tsx`.

## Brand palette

The color palette is defined once in `tailwind.config.js` under `theme.extend.colors.brand`:

| Token | Value | Usage |
| --- | --- | --- |
| `brand.bg` | `#E2E8F0` | Backgrounds |
| `brand.accent` | `#485B61` | Borders and accents |
| `brand.alert` | `#CC0700` | Headings and alerts |
| `brand.primary` | `#414C32` | Primary buttons |

Tailwind v4 loads the config from `src/styles.css` via the `@config` directive, and the widget's stylesheet references these tokens through `theme('colors.brand.*')`.

## Service integration

Mount three routes on the same origin:

| Route | Handler | Purpose |
| --- | --- | --- |
| `GET /api/session` | `handleSessionRequest` from `server/security.ts` (also re-exported by `server/chatRoute.ts`) | Issues the stateless HMAC-SHA256 session/CSRF token and reports the intake lock |
| `POST /api/chat` | `handleChatRequest` from `server/chatRoute.ts` | Retrieves approved reference entries, calls the OpenAI-compatible endpoint, returns `{ "reply": "...", "citations": ["UW-..."] }` |
| `POST /api/lead` | `handleWebhookRequest` from `server/webhookRoute.ts` | Validates the consented summary and forwards a restricted payload over HTTPS to the CRM |

The widget calls `GET /api/session` on mount, keeps the token in module memory only, and
sends it as `X-Concierge-Token` on every `/api/chat` and `/api/lead` request.

### Shared API edge defenses

Both POST routes run the same gate, in this order, before any validation or outbound call:

1. `OPTIONS` preflight is answered only for an allowlisted Origin, echoing that Origin with `Vary: Origin`.
2. `ALLOWED_ORIGINS` (comma-separated exact origins, never `*`) — a missing or unlisted Origin is rejected with `403`.
3. A valid, unexpired `X-Concierge-Token` — otherwise `401` (`503` if `SESSION_SIGNING_SECRET` is not configured).
4. A sliding-window per-IP + per-session rate limit — `429` with `Retry-After`.
5. Body size limits (32,768 bytes for chat, 16,384 for lead), then the consent/contact validators.

Every response — including errors and preflight — carries `Cache-Control: no-store, no-cache, must-revalidate`,
`Pragma: no-cache`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `X-Frame-Options: DENY`.

`/api/lead` additionally accepts an optional `LEAD_INGEST_BEARER_TOKEN` for server-to-server ingest and
deduplicates replays of the same `Idempotency-Key` (a reused key with a different body returns `409`).

### Fail-closed intake lock and review gate

`INTAKE_LOCKED` keeps `/api/lead` closed (`403`, no CRM call) unless it is exactly `"false"`. The widget mirrors
that with `VITE_INTAKE_LOCKED`: while locked it neither requests personal information nor offers the handoff.
A lead also requires `reviewConfirmed: true`, which the widget sets only after the applicant confirms that a
licensed professional may review the summary. See `.env.example` for the full documented key list.

### PHI minimization and grounded answers

Before the conversation is sent to the LLM, `server/phiMinimization.ts` replaces emails, phone numbers, exact
dates, SSNs, policy/member ids, street addresses, exact ages and `"my name is ..."` / `"I am ..."` assertions
with `[REDACTED]`, and only the latest 6 sanitized turns are sent with a capped `max_tokens`. Collected intake
values reach the CRM through `/api/lead` only.

The model must answer `{ "answer": string, "citations": string[], "outOfScope": boolean }`. Citations are
verified against the approved `UW-*` ids in the retrieval corpus; malformed, ungrounded, out-of-scope, or
prompt-injected output is replaced with one standardized safe refusal.

Configure `OPENAI_API_KEY`, `OPENAI_COMPATIBLE_URL`, `OPENAI_MODEL`, `CRM_WEBHOOK_URL`, `CRM_WEBHOOK_SECRET`,
`SESSION_SIGNING_SECRET`, `ALLOWED_ORIGINS`, `INTAKE_LOCKED` and the rate-limit knobs only in the server
environment. Replace or extend the starter retrieval corpus with approved site content. The widget emits
`pre_underwriting_handoff` to the browser `dataLayer` after a successful handoff.

Set `VITE_SCHEDULING_URL` at build time to the licensed professional's scheduling page. In Next.js, import
`src/styles.css` from the app's global stylesheet entry and mount the component. The widget does not provide
binding quotes, legal declarations, or underwriting guarantees; estate and trust questions are redirected to a
human expert.

## Tests and CI

```sh
npm run typecheck              # tsc -b
npm run lint                   # eslint .
npm test                       # Vitest: tests/*.test.ts (edge defenses, PHI, lock, grounding, repo hygiene)
npm run test:routes            # node --test test/*.test.mjs (synthetic route suites)
npm run test:all               # both suites
npm run build                  # dist/widget.js
```

`.github/workflows/ci.yml` installs with `npm ci --ignore-scripts`, fails on `npm audit --audit-level=high`,
then runs typecheck, lint, both test suites and the build; its actions are SHA-pinned and it runs with
`permissions: contents: read`. `.github/workflows/concierge-coverage.yml` builds the widget and generates LCOV
coverage from the `node --test` route suites.

