import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { NOTION_GUIDANCE } from '../src/guidance.ts'
import { normalizeId, notionRequest, readPage } from '../src/notion.ts'
import { normalizeProperties } from '../src/schema.ts'

describe('token savings', () => {
  it('keeps NOTION_GUIDANCE compact under 1800 characters', () => {
    assert.ok(NOTION_GUIDANCE.length < 1800, `expected < 1800 chars, got ${NOTION_GUIDANCE.length}`)
  })

  it('renders tool JSON without pretty-print indentation', () => {
    const src = readFileSync(new URL('../src/tools.ts', import.meta.url), 'utf8')
    assert.match(src, /return text\(JSON\.stringify\(value\)\)/)
    assert.doesNotMatch(src, /JSON\.stringify\(value,\s*null,\s*2\)/)
  })
})

describe('normalizeId', () => {
  it('accepts UUIDs with internal whitespace', () => {
    assert.equal(
      normalizeId(' 8ab3e1c2 1234 5678 90ab cdef12345678 '),
      '8ab3e1c2-1234-5678-90ab-cdef12345678',
    )
  })
})

describe('normalizeProperties', () => {
  const schema = { Name: { type: 'title' }, Notes: { type: 'rich_text' } }

  it('splits over-long title and rich_text strings into <=2000-char runs', () => {
    const long = 'a'.repeat(4500)
    const out = normalizeProperties(schema, { Name: long, Notes: long })
    assert.deepEqual(out.Notes.rich_text.map((r) => r.text.content.length), [2000, 2000, 500])
    assert.deepEqual(out.Name.title.map((r) => r.text.content.length), [2000, 2000, 500])
  })

  it('suggests notion_update_database when a property is unknown', () => {
    assert.throws(
      () => normalizeProperties(schema, { Missing: 'x' }),
      /notion_update_database/,
    )
  })
})

describe('relation title caching', () => {
  it('reuses a resolved relation title across reads with the same caller', async () => {
    const calls = []
    const call = async (_method, path) => {
      calls.push(path)
      if (path.includes('/pages/r1')) {
        return { id: 'r1', properties: { Name: { type: 'title', title: [{ plain_text: 'Alpha' }] } } }
      }
      return {
        id: 'p1',
        properties: { Related: { type: 'relation', relation: [{ id: 'r1' }] } },
      }
    }
    const first = await readPage('p1', false, 0, call)
    const second = await readPage('p1', false, 0, call)
    assert.deepEqual(first.page.properties.Related, [{ id: 'r1', title: 'Alpha' }])
    assert.deepEqual(second.page.properties.Related, [{ id: 'r1', title: 'Alpha' }])
    assert.equal(calls.filter((p) => p.includes('/pages/r1')).length, 1)
  })
})

describe('transient network retries', () => {
  it('retries fetch failed on idempotent GET and POST /v1/search', async (t) => {
    let n = 0
    const mockFetch = t.mock.method(globalThis, 'fetch', async () => {
      n += 1
      if (n === 1) throw new TypeError('fetch failed')
      return new Response(JSON.stringify({ ok: 1 }), { status: 200 })
    })
    const res = await notionRequest('token', 'GET', '/v1/users/me')
    assert.deepEqual(res, { ok: 1 })
    assert.equal(mockFetch.mock.callCount(), 2)

    n = 0
    const res2 = await notionRequest('token', 'POST', '/v1/search', {})
    assert.deepEqual(res2, { ok: 1 })
    assert.equal(mockFetch.mock.callCount(), 4)
  })

  it('does not retry fetch failed on non-idempotent POST /v1/pages', async (t) => {
    const mockFetch = t.mock.method(globalThis, 'fetch', async () => {
      throw new TypeError('fetch failed')
    })
    await assert.rejects(notionRequest('token', 'POST', '/v1/pages', {}), /fetch failed/)
    assert.equal(mockFetch.mock.callCount(), 1)
  })
})
