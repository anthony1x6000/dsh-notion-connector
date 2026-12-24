import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { notionBlocks, notionRequest } from '../src/notion.ts'
import { normalizeProperties } from '../src/schema.ts'

const SCHEMA = {
  Notes: { type: 'rich_text' },
  Status: { type: 'select', options: ['Done'] },
  Tags: { type: 'multi_select', options: ['a'] },
}

describe('a value wrapped as the wrong property type', () => {
  it('is converted to the column type', () => {
    const out = normalizeProperties(SCHEMA, {
      Notes: { select: { name: 'sonnet' } },
      Status: { status: { name: 'Done' } },
      Tags: { select: { name: 'a' } },
    })
    assert.deepEqual(out, {
      Notes: { rich_text: [{ text: { content: 'sonnet' } }] },
      Status: { select: { name: 'Done' } },
      Tags: { multi_select: [{ name: 'a' }] },
    })
  })

  it('is still refused when there is no plain value to carry over', () => {
    assert.throws(() => normalizeProperties(SCHEMA, { Notes: { number: 3 } }), /rich_text property, not number/)
  })
})

describe('plain strings in blocks', () => {
  const paragraph = (content) => ({ object: 'block', type: 'paragraph', paragraph: { rich_text: [{ text: { content } }] } })

  it('become a paragraph, or a text run inside rich_text', () => {
    assert.deepEqual(notionBlocks(['Hi', { heading_2: { rich_text: ['Asked'] } }], 'children'), [
      paragraph('Hi'),
      { object: 'block', type: 'heading_2', heading_2: { rich_text: [{ text: { content: 'Asked' } }] } },
    ])
  })
})

describe('a 429', () => {
  const reply = (status) =>
    new Response(JSON.stringify(status === 200 ? { ok: 1 } : { message: 'rate limited' }), {
      status,
      headers: { 'retry-after': '0' },
    })

  async function request(t, statuses) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => reply(statuses.shift() ?? 429))
    const result = await notionRequest('token', 'GET', '/v1/users/me').catch((error) => error)
    return { result, calls: fetch.mock.callCount() }
  }

  it('is retried until it succeeds', async (t) => {
    assert.deepEqual(await request(t, [429, 429, 200]), { result: { ok: 1 }, calls: 3 })
  })

  it('is reported after five attempts', async (t) => {
    const { result, calls } = await request(t, [])
    assert.equal(result.status, 429)
    assert.equal(calls, 5)
  })
})
