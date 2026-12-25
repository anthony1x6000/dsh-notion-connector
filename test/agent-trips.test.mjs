import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { jsonArg, notionRequest, readPage, resolveUploadPath } from '../src/notion.ts'
import { normalizeProperties } from '../src/schema.ts'

const SCHEMA = {
  Name: { type: 'title' },
  Image: { type: 'files' },
  Window: { type: 'date' },
  Notes: { type: 'rich_text' },
  Status: { type: 'select', options: ['Done'] },
  Owner: { type: 'people' },
}
const one = (name, value) => normalizeProperties(SCHEMA, { [name]: value })[name]

describe('property values in the shapes agents send', () => {
  const upload = { type: 'file_upload', file_upload: { id: '413c92cf-1f65-811b-8864-ceb71f999bf8' } }

  it('wraps a bare files array, object or upload id', () => {
    assert.deepEqual(one('Image', [upload]), { files: [upload] })
    assert.deepEqual(one('Image', upload), { files: [upload] })
    assert.deepEqual(one('Image', upload.file_upload.id), { files: [upload] })
    assert.deepEqual(one('Image', { files: [upload] }), { files: [upload] })
  })

  it('turns a URL into an external file', () => {
    assert.deepEqual(one('Image', 'https://example.com/a/pic.png'), {
      files: [{ name: 'pic.png', type: 'external', external: { url: 'https://example.com/a/pic.png' } }],
    })
  })

  it('wraps a bare date range', () => {
    assert.deepEqual(one('Window', { start: '2026-12-24', end: '2026-12-25' }), { date: { start: '2026-12-24', end: '2026-12-25' } })
  })

  it('accepts a plain string inside the wrapper and a bare rich_text array', () => {
    assert.deepEqual(one('Notes', { rich_text: 'hi' }), { rich_text: [{ text: { content: 'hi' } }] })
    assert.deepEqual(one('Notes', { select: 'opus' }), { rich_text: [{ text: { content: 'opus' } }] })
    assert.deepEqual(one('Status', { name: 'Done' }), { select: { name: 'Done' } })
    assert.deepEqual(one('Notes', [{ text: { content: 'x' } }]), { rich_text: [{ text: { content: 'x' } }] })
  })

  it('names the property when an object fits no shape', () => {
    assert.throws(() => one('Window', { from: '2026-12-24' }), /"Window" is a date property.*start/)
    assert.throws(() => one('Image', [{ path: '/tmp/a.png' }]), /"Image" is a files property.*notion_upload_file/)
  })
})

describe('malformed JSON text', () => {
  it('repairs closing brackets at the very end', () => {
    const want = [{ type: 'paragraph', paragraph: { rich_text: [{ text: { content: 'a ]} b' } }] } }]
    const good = JSON.stringify(want)
    assert.deepEqual(jsonArg(good.slice(0, -1), 'children', 'array'), want)
    assert.deepEqual(jsonArg(`${good.slice(0, -1)}}]`, 'children', 'array'), want)
    assert.deepEqual(jsonArg(`${good.slice(0, -4)}}}]`, 'children', 'array'), want)
  })

  it('says where any other mistake is', () => {
    assert.throws(() => jsonArg('[{"type":"paragraph" "paragraph":{}}]', 'children', 'array'), /children is not valid JSON at character 2\d.*"paragraph" "para/)
  })

  it('never invents the end of a cut-off string', () => {
    assert.throws(() => jsonArg('[{"type":"parag', 'children', 'array'), /not valid JSON/)
  })
})

describe('a request that never reached Notion', () => {
  const failure = (code, syscall) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code, syscall }) })

  it('is retried even for a write when the connection was never made', async (t) => {
    let n = 0
    t.mock.method(globalThis, 'fetch', async () => {
      if (n++ === 0) throw failure('ENOTFOUND', 'getaddrinfo')
      return new Response('{"ok":1}', { status: 200 })
    })
    assert.deepEqual(await notionRequest('token', 'POST', '/v1/pages', {}), { ok: 1 })
  })

  it('reports the cause and that a write may have landed', async (t) => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => { throw failure('ECONNRESET', 'read') })
    await assert.rejects(notionRequest('token', 'PATCH', '/v1/blocks/x/children', {}), /fetch failed.*ECONNRESET.*may have been applied/s)
    assert.equal(fetch.mock.callCount(), 1)
  })
})

describe('ids', () => {
  const reply = (status, body) => async () => new Response(JSON.stringify(body), { status })

  it('explains a malformed id', async (t) => {
    t.mock.method(globalThis, 'fetch', reply(400, { code: 'validation_error', message: 'path failed validation: path.page_id should be a valid uuid, instead was `"abc"`.' }))
    await assert.rejects(notionRequest('token', 'GET', '/v1/pages/abc'), /32 hex/)
  })

  it('sends a database id read as a page to the database tools', async () => {
    const call = async () => { throw new Error('Provided ID x is a database, not a page. Use the retrieve database API instead') }
    await assert.rejects(readPage('x', false, 0, call), /notion_get_database/)
  })
})

describe('an upload path', () => {
  it('missing under the session directory names it and any worktree copy', () => {
    const root = mkdtempSync(join(tmpdir(), 'notion-upload-'))
    try {
      const copy = join(root, '.worktrees', 'topic', 'shots', 'a.png')
      mkdirSync(join(copy, '..'), { recursive: true })
      writeFileSync(copy, 'x')
      assert.throws(() => resolveUploadPath('shots/a.png', root), (error) => error.message.includes(root) && error.message.includes(copy) && /absolute/.test(error.message))
      assert.equal(resolveUploadPath(copy, root), copy)
      writeFileSync(join(root, 'b.png'), 'x')
      assert.equal(resolveUploadPath('b.png', root), join(root, 'b.png'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
