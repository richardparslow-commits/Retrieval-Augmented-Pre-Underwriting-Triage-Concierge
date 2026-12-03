import assert from 'node:assert/strict'
import { test } from 'node:test'
import { handleChatRequest } from '../server/chatRoute.ts'
import { SESSION_HEADER, issueSessionToken, resetEdgeState } from '../server/security.ts'

const ALLOWED_ORIGIN = 'https://app.example.test'
const SESSION_SECRET = 'synthetic-session-secret'

// A fresh issued-at per call keeps every request in its own rate-limit bucket, so
// this suite exercises downstream route behavior instead of the throttle.
let sessionSeed = 0
function sessionToken() {
  return issueSessionToken(SESSION_SECRET, Date.now() + sessionSeed++)
}

function configureEdge(t) {
  const previous = {
    ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
    SESSION_SIGNING_SECRET: process.env.SESSION_SIGNING_SECRET,
    INTAKE_LOCKED: process.env.INTAKE_LOCKED,
  }
  process.env.ALLOWED_ORIGINS = ALLOWED_ORIGIN
  process.env.SESSION_SIGNING_SECRET = SESSION_SECRET
  process.env.INTAKE_LOCKED = 'false'
  resetEdgeState()
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

function submit(content, headers = {}) {
  return handleChatRequest(new Request('https://app.example.test/api/chat', {
    method: 'POST',
    headers: { Origin: ALLOWED_ORIGIN, [SESSION_HEADER]: sessionToken(), ...headers },
    body: JSON.stringify({ messages: [{ role: 'user', content }] }),
  }))
}

test('rejects blank questions and provider replies, and matches complete search terms', async (t) => {
  configureEdge(t)
  const previousKey = process.env.OPENAI_API_KEY
  const previousUrl = process.env.OPENAI_COMPATIBLE_URL
  process.env.OPENAI_API_KEY = 'synthetic'
  process.env.OPENAI_COMPATIBLE_URL = 'https://provider.example.test/chat'
  t.after(() => {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = previousKey
    if (previousUrl === undefined) delete process.env.OPENAI_COMPATIBLE_URL
    else process.env.OPENAI_COMPATIBLE_URL = previousUrl
  })

  let reply = '   '
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: reply } }],
  }))

  assert.equal((await submit('   ')).status, 400)
  assert.equal(fetch.mock.callCount(), 0)
  assert.equal((await submit('How is this determined?')).status, 502)
  const unrelatedPrompt = JSON.parse(fetch.mock.calls[0].arguments[1].body).messages[0].content
  assert.match(unrelatedPrompt, /No matching product reference was found/)

  // RATC-006: the provider must answer with the approved JSON schema.
  reply = JSON.stringify({ answer: 'Synthetic answer', citations: ['UW-TERM-01'], outOfScope: false })
  assert.deepEqual(await (await submit('Term-life insurance?')).json(), {
    reply: 'Synthetic answer',
    citations: ['UW-TERM-01'],
  })
  const termPrompt = JSON.parse(fetch.mock.calls[1].arguments[1].body).messages[0].content
  assert.match(termPrompt, /Term life insurance provides coverage/)
  assert.match(termPrompt, /UW-TERM-01: Term life insurance provides coverage/)
  assert.match(termPrompt, /Structured Output \(Strict Rule\)/)
})

test('rejects an unlisted origin, a missing session token, and an ungrounded reply', async (t) => {
  configureEdge(t)
  process.env.OPENAI_API_KEY = 'synthetic'
  process.env.OPENAI_COMPATIBLE_URL = 'https://provider.example.test/chat'

  let reply = JSON.stringify({ answer: 'Synthetic answer', citations: ['UW-TERM-01'], outOfScope: false })
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: reply } }],
  }))

  // A forged origin and a missing/tampered session token never reach the provider.
  const forged = await submit('Term-life insurance?', { Origin: 'https://attacker.example.test' })
  assert.equal(forged.status, 403)
  const noToken = await submit('Term-life insurance?', { [SESSION_HEADER]: '' })
  assert.equal(noToken.status, 401)
  assert.equal(fetch.mock.callCount(), 0)

  // RATC-008: PHI-bearing replies are never cacheable.
  const ok = await submit('Term-life insurance?')
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('cache-control'), 'no-store, no-cache, must-revalidate')
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(ok.headers.get('x-frame-options'), 'DENY')
  assert.equal(ok.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN)
  assert.equal(ok.headers.get('vary'), 'Origin')

  // RATC-006: a reply citing an unapproved id is replaced by the safe refusal.
  reply = JSON.stringify({ answer: 'An ungrounded synthetic claim', citations: ['UW-NOT-APPROVED'], outOfScope: false })
  const ungrounded = await (await submit('Term-life insurance?')).json()
  assert.ok(!ungrounded.reply.includes('ungrounded synthetic claim'))
  assert.deepEqual(ungrounded.citations, [])
})
