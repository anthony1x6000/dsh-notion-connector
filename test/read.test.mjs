import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { queryDatabase, readPage, searchWorkspace, simplifyProperties } from '../src/notion.ts'

/*
 * Agents lost content on reads. Nested children of to_do, column and toggle-heading blocks were dropped without a marker,
 * a page over the block cap could not be continued, search stopped at one page, and a query returned 20 rows by default.
 */

function fakeCall(handler) {
  const calls = []
  const call = async (method, path, body) => {
    calls.push({ method, path, body })
    return handler(method, path, body)
  }
  call.calls = calls
  return call
}

function paragraphs(count) {
  return Array.from({ length: count }, (_, i) => ({ id: `b${i}`, type: 'paragraph', paragraph: rt(`p${i}`) }))
}

function rt(content) {
  return { rich_text: [{ plain_text: content }] }
}

function childrenHandler(count) {
  return (method, path) => {
    if (method !== 'GET') throw new Error(`unexpected ${method} ${path}`)
    if (!path.includes('/children')) return { id: 'page-1', url: 'https://notion.so/page-1', properties: {} }
    const cursor = Number(new URL(path, 'https://x').searchParams.get('start_cursor') ?? 0)
    const end = Math.min(cursor + 100, count)
    const results = paragraphs(count).slice(cursor, end)
    const more = end < count
    return { results, has_more: more, next_cursor: more ? String(end) : null }
  }
}

describe('readPage continuation', () => {
  it('returns nextAfterBlockId naming the last block it included when the cap cuts the page', async () => {
    const read = await readPage('page-1', true, 0, fakeCall(childrenHandler(250)))
    assert.equal(read.page.nextAfterBlockId, 'b199')
  })

  it('continues after afterBlockId, without repeating blocks already read', async () => {
    const read = await readPage('page-1', true, 0, fakeCall(childrenHandler(250)), 'b199')
    assert.equal(read.page.blocks[0].id, 'b200')
    assert.equal(read.page.blocks.length, 50)
    assert.equal(read.page.nextAfterBlockId, undefined)
  })
})

describe('readPage nested blocks', () => {
  function nestedHandler(parentBlock, childBlocks) {
    return (method, path) => {
      if (path.includes(`/blocks/${parentBlock.id}/children`)) return { results: childBlocks, has_more: false }
      if (path.includes('/children')) return { results: [parentBlock], has_more: false }
      return { id: 'page-1', url: 'https://notion.so/page-1', properties: {} }
    }
  }

  it('reads the children of a to_do block', async () => {
    const todo = { id: 't1', type: 'to_do', has_children: true, to_do: { rich_text: [{ plain_text: 'task' }], checked: false } }
    const read = await readPage('page-1', true, 2, fakeCall(nestedHandler(todo, [{ id: 'c1', type: 'paragraph', paragraph: rt('inner') }])))
    assert.equal(read.page.blocks[0].children[0].text, 'inner')
  })

  it('reads the children of a column list, through its columns', async () => {
    const columnList = { id: 'cl1', type: 'column_list', has_children: true, column_list: {} }
    const handler = (method, path) => {
      if (path.includes('/blocks/cl1/children')) return { results: [{ id: 'col1', type: 'column', has_children: true, column: {} }], has_more: false }
      if (path.includes('/blocks/col1/children')) return { results: [{ id: 'c1', type: 'paragraph', paragraph: rt('in column') }], has_more: false }
      if (path.includes('/children')) return { results: [columnList], has_more: false }
      return { id: 'page-1', url: 'https://notion.so/page-1', properties: {} }
    }
    const read = await readPage('page-1', true, 2, fakeCall(handler))
    assert.equal(read.page.blocks[0].children[0].children[0].text, 'in column')
  })

  it('reads the children of a toggle heading', async () => {
    const heading = { id: 'h1', type: 'heading_2', has_children: true, heading_2: { rich_text: [{ plain_text: 'Section' }], is_toggleable: true } }
    const read = await readPage('page-1', true, 2, fakeCall(nestedHandler(heading, [{ id: 'c1', type: 'paragraph', paragraph: rt('under heading') }])))
    assert.equal(read.page.blocks[0].children[0].text, 'under heading')
  })
})

describe('readPage properties-first default', () => {
  it('reads properties only when includeChildren is omitted', async () => {
    const call = fakeCall(() => ({ id: 'page-1', url: 'https://notion.so/page-1', properties: {} }))
    const read = await readPage('page-1', undefined, 0, call)
    assert.equal(read.page.blocks, undefined)
    assert.deepEqual(call.calls.map((c) => c.path), ['/v1/pages/page-1'])
  })

  it('reads the body when includeChildren is true', async () => {
    const read = await readPage('page-1', true, 0, fakeCall(childrenHandler(3)))
    assert.equal(read.page.blocks.length, 3)
  })
})

describe('searchWorkspace', () => {
  it('passes startCursor through and returns nextCursor when there are more results', async () => {
    const call = fakeCall(() => ({ results: [{ id: 'p1', object: 'page', properties: {} }], has_more: true, next_cursor: 'next-1' }))
    const res = await searchWorkspace({ query: 'x', startCursor: 'start-1' }, call)
    assert.equal(call.calls[0].body.start_cursor, 'start-1')
    assert.equal(res.nextCursor, 'next-1')
    assert.equal(res.hasMore, true)
  })

  it('sends no start_cursor on a first search', async () => {
    const call = fakeCall(() => ({ results: [], has_more: false, next_cursor: null }))
    await searchWorkspace({ query: 'x' }, call)
    assert.equal(call.calls[0].body.start_cursor, undefined)
  })
})

describe('queryDatabase', () => {
  it('asks for 100 rows by default, so one call covers most databases', async () => {
    const call = fakeCall(() => ({ results: [], has_more: false }))
    await queryDatabase({ databaseId: 'db-1' }, call)
    assert.equal(call.calls[0].body.page_size, 100)
  })
})

describe('simplifyProperties unsupported types', () => {
  it('reads file properties as name and url pairs', () => {
    const out = simplifyProperties({ Files: { type: 'files', files: [{ name: 'spec.pdf', file: { url: 'https://f/spec' } }] } })
    assert.deepEqual(out.Files, [{ name: 'spec.pdf', url: 'https://f/spec' }])
  })

  it('reads unique_id as prefix-number', () => {
    const out = simplifyProperties({ ID: { type: 'unique_id', unique_id: { prefix: 'TASK', number: 42 } } })
    assert.equal(out.ID, 'TASK-42')
  })

  it('names an unknown property type instead of returning raw JSON', () => {
    const out = simplifyProperties({ Mystery: { type: 'mystery', mystery: {} } })
    assert.match(String(out.Mystery), /unsupported property type: mystery/)
  })
})
