import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readBoundedJson } from '../server/readBoundedJson.ts'
import { handleChatRequest } from '../server/chatRoute.ts'
import { handleWebhookRequest } from '../server/webhookRoute.ts'
import { SESSION_HEADER, issueSessionToken } from '../server/security.ts'

test('accepts exact limits and decodes UTF-8 split across chunks', async () => {
  const bytes = new TextEncoder().encode(JSON.stringify('é'))
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, 2))
      controller.enqueue(bytes.slice(2))
      controller.close()
    },
  })
  const request = new Request('https://app.example.test', { method: 'POST', body, duplex: 'half' })
  assert.deepEqual(await readBoundedJson(request, bytes.length), { ok: true, value: 'é' })
})

test('rejects over-limit input early and cancels its stream', async () => {
  let cancelled = false
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(5))
    },
    cancel() {
      cancelled = true
    },
  })
  const request = new Request('https://app.example.test', { method: 'POST', body, duplex: 'half' })
  const result = await readBoundedJson(request, 4)
  assert.equal(result.ok, false)
  assert.equal(result.response.status, 413)
  assert.equal(cancelled, true)
})

test('both routes enforce byte limits and preserve malformed JSON responses', async () => {
  // The byte limit is enforced after the shared edge gate, so the fixtures present
  // an allowlisted Origin, a valid session token, and an open intake lock.
  const previous = {
    ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
    SESSION_SIGNING_SECRET: process.env.SESSION_SIGNING_SECRET,
    INTAKE_LOCKED: process.env.INTAKE_LOCKED,
  }
  process.env.ALLOWED_ORIGINS = 'https://app.example.test'
  process.env.SESSION_SIGNING_SECRET = 'synthetic-session-secret'
  process.env.INTAKE_LOCKED = 'false'
  try {
    for (const [handler, limit] of [[handleChatRequest, 32_768], [handleWebhookRequest, 16_384]]) {
      const submit = (body, seed) => handler(new Request('https://app.example.test', {
        method: 'POST',
        headers: {
          Origin: 'https://app.example.test',
          [SESSION_HEADER]: issueSessionToken('synthetic-session-secret', Date.now() + seed),
        },
        body,
      }))
      assert.equal((await submit(JSON.stringify('é'.repeat(limit / 2)), 0)).status, 413)
      assert.equal((await submit('{', 1)).status, 400)
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})
