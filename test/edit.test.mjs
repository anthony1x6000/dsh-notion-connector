import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { NotionError, deleteBlock, updateBlock } from '../src/notion.ts'
import { databaseSchema, updateDatabase, updatePages } from '../src/schema.ts'

/*
 * A card could not gain a database property (no schema edit tool), and wrong early content could only be patched by
 * appending another "Update N" section (no block update or delete tool). Batch page writes were also missing.
 */

/** Fake API client that records every call and answers from `handler`. */
function fakeCall(handler) {
  const calls = []
  const call = async (method, path, body) => {
    calls.push({ method, path, body })
    return handler(method, path, body)
  }
  call.calls = calls
  return call
}

function database(props, title = 'Bugs') {
  return { id: 'db-1', title: [{ plain_text: title }], properties: props }
}

describe('updateDatabase', () => {
  it('adds a number property with PATCH /v1/databases/{id} and returns the compacted schema', async () => {
    const call = fakeCall(() => database({
      Name: { type: 'title', title: {} },
      Difficulty: { type: 'number', number: {} },
    }))
    const res = await updateDatabase({
      databaseId: 'db-schema-add-1',
      properties: { Difficulty: { number: { format: 'number' } } },
    }, call)
    assert.equal(call.calls.length, 1)
    assert.equal(call.calls[0].method, 'PATCH')
    assert.equal(call.calls[0].path, '/v1/databases/db-schema-add-1')
    assert.deepEqual(call.calls[0].body, { properties: { Difficulty: { number: { format: 'number' } } } })
    assert.equal(res.ok, true)
    assert.equal(res.title, 'Bugs')
    assert.deepEqual(res.properties.Difficulty, { type: 'number' })
  })

  it('renames the database when title is given and converts it to rich text', async () => {
    const call = fakeCall(() => database({}, 'Renamed board'))
    const res = await updateDatabase({ databaseId: 'db-schema-title-1', title: 'Renamed board' }, call)
    assert.deepEqual(call.calls[0].body, { title: [{ text: { content: 'Renamed board' } }] })
    assert.equal(res.title, 'Renamed board')
  })

  it('refuses a call with neither properties nor title', async () => {
    const call = fakeCall(() => {
      throw new Error('should not request')
    })
    await assert.rejects(updateDatabase({ databaseId: 'db-schema-empty-1' }, call), NotionError)
    assert.equal(call.calls.length, 0)
  })

  it('refuses an empty properties map', async () => {
    const call = fakeCall(() => {
      throw new Error('should not request')
    })
    await assert.rejects(updateDatabase({ databaseId: 'db-schema-empty-2', properties: {} }, call), NotionError)
    assert.equal(call.calls.length, 0)
  })

  it('invalidates the cached schema so a property added now is visible to the next write', async () => {
    const id = 'db-schema-cache-1'
    const before = { Name: { type: 'title', title: {} } }
    const after = { Name: { type: 'title', title: {} }, Difficulty: { type: 'number', number: {} } }
    let reads = 0
    const call = async (method) => {
      if (method === 'PATCH') return { id, title: [], properties: after }
      reads += 1
      return { id, title: [], properties: reads === 1 ? before : after }
    }
    const first = await databaseSchema(id, call)
    assert.equal(first.Difficulty, undefined)
    await updateDatabase({ databaseId: id, properties: { Difficulty: { number: { format: 'number' } } } }, call)
    const fresh = await databaseSchema(id, call)
    assert.deepEqual(fresh.Difficulty, { type: 'number' })
    assert.equal(reads, 2)
  })
})

describe('updateBlock', () => {
  it('PATCHes /v1/blocks/{id} with the payload only and converts a plain rich_text string', async () => {
    const call = fakeCall(() => ({ id: 'block-1', type: 'paragraph', paragraph: { rich_text: [{ plain_text: 'New text' }] } }))
    const res = await updateBlock('block-edit-1', { paragraph: { rich_text: 'New text' } }, call)
    assert.equal(call.calls.length, 1)
    assert.equal(call.calls[0].method, 'PATCH')
    assert.equal(call.calls[0].path, '/v1/blocks/block-edit-1')
    assert.deepEqual(call.calls[0].body, { paragraph: { rich_text: [{ text: { content: 'New text' } }] } })
    assert.deepEqual(res, { ok: true, id: 'block-1', type: 'paragraph', text: 'New text' })
  })

  it('accepts a full block object, strips its read-only envelope, and converts an image caption string', async () => {
    const call = fakeCall(() => ({ id: 'block-img', type: 'image', image: { caption: [{ plain_text: 'fixed caption' }] } }))
    await updateBlock('block-img', {
      object: 'block',
      id: 'block-img',
      type: 'image',
      has_children: false,
      image: { type: 'file', file: { url: 'https://files/x.png' }, caption: 'fixed caption' },
    }, call)
    assert.deepEqual(call.calls[0].body, {
      image: { type: 'file', file: { url: 'https://files/x.png' }, caption: [{ text: { content: 'fixed caption' } }] },
    })
  })

  it('refuses a block whose type does not match its payload key', async () => {
    const call = fakeCall(() => {
      throw new Error('should not request')
    })
    await assert.rejects(
      updateBlock('block-bad', { type: 'heading_2', paragraph: { rich_text: 'x' } }, call),
      NotionError,
    )
    assert.equal(call.calls.length, 0)
  })

  it('refuses a block with no payload', async () => {
    const call = fakeCall(() => {
      throw new Error('should not request')
    })
    await assert.rejects(updateBlock('block-empty', {}, call), NotionError)
    assert.equal(call.calls.length, 0)
  })
})

describe('deleteBlock', () => {
  it('calls DELETE /v1/blocks/{id} and reports the trashed state', async () => {
    const call = fakeCall(() => ({ id: 'block-del-1', archived: true }))
    const res = await deleteBlock('block-del-1', call)
    assert.equal(call.calls.length, 1)
    assert.equal(call.calls[0].method, 'DELETE')
    assert.equal(call.calls[0].path, '/v1/blocks/block-del-1')
    assert.deepEqual(res, { ok: true, id: 'block-del-1', archived: true })
  })

  it('treats in_trash from newer API responses as archived', async () => {
    const res = await deleteBlock('block-del-2', fakeCall(() => ({ id: 'block-del-2', archived: false, in_trash: true })))
    assert.equal(res.archived, true)
  })
})

describe('updatePages', () => {
  it('sets the same normalized properties on every page and reads the shared schema once', async () => {
    const dbId = 'db-batch-1'
    const call = fakeCall((method, path) => {
      if (method === 'GET' && path === `/v1/databases/${dbId}`) {
        return { id: dbId, properties: { Name: { type: 'title', title: {} }, Difficulty: { type: 'number', number: {} } } }
      }
      if (method === 'GET' && path === '/v1/pages/page-batch-1') {
        return { id: 'page-batch-1', parent: { type: 'database_id', database_id: dbId }, properties: {} }
      }
      if (method === 'GET' && path === '/v1/pages/page-batch-2') {
        return { id: 'page-batch-2', parent: { type: 'database_id', database_id: dbId }, properties: {} }
      }
      if (method === 'PATCH' && path === '/v1/pages/page-batch-1') {
        return { id: 'page-batch-1', url: 'https://notion.so/page-batch-1' }
      }
      if (method === 'PATCH' && path === '/v1/pages/page-batch-2') {
        return { id: 'page-batch-2', url: 'https://notion.so/page-batch-2' }
      }
      throw new Error(`unexpected ${method} ${path}`)
    })
    const res = await updatePages({ pageIds: ['page-batch-1', 'page-batch-2'], properties: { Difficulty: 7 } }, call)
    assert.deepEqual(res, {
      ok: true,
      updated: [
        { id: 'page-batch-1', url: 'https://notion.so/page-batch-1' },
        { id: 'page-batch-2', url: 'https://notion.so/page-batch-2' },
      ],
      failed: [],
      count: 2,
    })
    const patches = call.calls.filter((c) => c.method === 'PATCH')
    assert.deepEqual(patches.map((c) => c.body), [
      { properties: { Difficulty: { number: 7 } } },
      { properties: { Difficulty: { number: 7 } } },
    ])
    assert.equal(call.calls.filter((c) => c.path === `/v1/databases/${dbId}`).length, 1)
  })

  it('normalizes a title for a page-parented page', async () => {
    const call = fakeCall((method, path) => {
      if (method === 'GET' && path === '/v1/pages/page-child-1') {
        return { id: 'page-child-1', parent: { type: 'page_id', page_id: 'parent-1' }, properties: {} }
      }
      if (method === 'PATCH') return { id: 'page-child-1', url: 'https://notion.so/page-child-1' }
      throw new Error(`unexpected ${method} ${path}`)
    })
    const res = await updatePages({ pageIds: ['page-child-1'], properties: { title: 'Renamed' } }, call)
    assert.equal(res.count, 1)
    const patch = call.calls.find((c) => c.method === 'PATCH')
    assert.deepEqual(patch.body, { properties: { title: { title: [{ text: { content: 'Renamed' } }] } } })
  })

  it('continues after one page fails and reports the failed page with its error', async () => {
    const dbId = 'db-batch-2'
    const call = fakeCall((method, path) => {
      if (method === 'GET' && path === `/v1/databases/${dbId}`) {
        return { id: dbId, properties: { Difficulty: { type: 'number', number: {} } } }
      }
      if (method === 'GET' && path === '/v1/pages/page-bad-1') {
        return { id: 'page-bad-1', parent: { type: 'database_id', database_id: dbId }, properties: {} }
      }
      if (method === 'GET' && path === '/v1/pages/page-good-1') {
        return { id: 'page-good-1', parent: { type: 'database_id', database_id: dbId }, properties: {} }
      }
      if (method === 'PATCH' && path === '/v1/pages/page-bad-1') {
        throw new NotionError('validation failed', 400, 'validation_error')
      }
      if (method === 'PATCH' && path === '/v1/pages/page-good-1') {
        return { id: 'page-good-1', url: 'https://notion.so/page-good-1' }
      }
      throw new Error(`unexpected ${method} ${path}`)
    })
    const res = await updatePages({ pageIds: ['page-bad-1', 'page-good-1'], properties: { Difficulty: 7 } }, call)
    assert.equal(res.ok, false)
    assert.equal(res.count, 1)
    assert.deepEqual(res.updated, [{ id: 'page-good-1', url: 'https://notion.so/page-good-1' }])
    assert.equal(res.failed.length, 1)
    assert.equal(res.failed[0].pageId, 'page-bad-1')
    assert.match(res.failed[0].error, /validation failed/)
  })

  it('rejects an empty pageIds array before any API call', async () => {
    const call = fakeCall(() => {
      throw new Error('should not request')
    })
    await assert.rejects(updatePages({ pageIds: [], properties: { Difficulty: 7 } }, call), NotionError)
    assert.equal(call.calls.length, 0)
  })

  it('rejects a non-string page id and an empty properties map before any API call', async () => {
    const call = fakeCall(() => {
      throw new Error('should not request')
    })
    await assert.rejects(updatePages({ pageIds: ['page-ok', 42], properties: { Difficulty: 7 } }, call), NotionError)
    await assert.rejects(updatePages({ pageIds: ['page-ok'], properties: {} }, call), NotionError)
    assert.equal(call.calls.length, 0)
  })
})
