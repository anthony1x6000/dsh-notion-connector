import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { queryDatabase, readPage } from '../src/notion.ts'

/*
 * A relation came back as bare page ids, so the agent could not tell which page each one was. Reads now look up each
 * related page's title, up to a cap per call so one read cannot flood Notion with requests.
 */

function fakeCall(handler) {
  const call = async (method, path, body) => handler(method, path, body)
  return call
}

function titledPage(id, title) {
  return { id, url: `https://notion.so/${id}`, properties: { Name: { type: 'title', title: [{ plain_text: title }] } } }
}

function pageWithRelation(ids) {
  return {
    id: 'page-1',
    url: 'https://notion.so/page-1',
    properties: { Related: { type: 'relation', relation: ids.map((id) => ({ id })) } },
  }
}

describe('readPage relation titles', () => {
  it('gives each related page its title, alongside its id', async () => {
    const call = fakeCall((method, path) => {
      if (path.includes('/pages/r1')) return titledPage('r1', 'Alpha')
      return pageWithRelation(['r1'])
    })
    const read = await readPage('page-1', false, 0, call)
    assert.deepEqual(read.page.properties.Related, [{ id: 'r1', title: 'Alpha' }])
  })

  it('looks up at most 25 related pages per read, leaving the rest as bare ids', async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `r${i}`)
    const call = fakeCall((method, path) => {
      const match = /\/pages\/(r\d+)/.exec(path)
      if (match) return titledPage(match[1], `T${match[1]}`)
      return pageWithRelation(ids)
    })
    const read = await readPage('page-1', false, 0, call)
    const related = read.page.properties.Related
    assert.equal(related.filter((r) => r.title !== undefined).length, 25)
    assert.deepEqual(related[29], { id: 'r29' })
  })

  it('keeps the bare id when the related page cannot be read', async () => {
    const call = fakeCall((method, path) => {
      if (path.includes('/pages/r')) {
        const error = new Error('not shared')
        error.status = 404
        throw error
      }
      return pageWithRelation(['r9'])
    })
    const read = await readPage('page-1', false, 0, call)
    assert.deepEqual(read.page.properties.Related, [{ id: 'r9' }])
  })
})

describe('queryDatabase relation titles', () => {
  it('titles relations in each row, sharing one lookup budget across the rows', async () => {
    const rows = Array.from({ length: 3 }, (_, n) => ({
      id: `row-${n}`,
      properties: { Related: { type: 'relation', relation: Array.from({ length: 10 }, (_, i) => ({ id: `r${n}-${i}` })) } },
    }))
    const call = fakeCall((method, path) => {
      const match = /\/pages\/(r\d+-\d+)/.exec(path)
      if (match) return titledPage(match[1], `T${match[1]}`)
      return { results: rows, has_more: false }
    })
    const out = await queryDatabase({ databaseId: 'db-1' }, call)
    const titled = out.results.flatMap((row) => row.properties.Related).filter((r) => r.title !== undefined)
    assert.equal(titled.length, 25)
  })
})
