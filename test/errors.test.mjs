import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { NOT_CONFIGURED_MESSAGE, NotionError, appendBlocks, createPage, friendlyNotionError } from '../src/notion.ts'

/*
 * A failed multi-request write looked like a plain failure: the agent retried and duplicated the page. Errors now say what
 * already exists. The unconfigured and not-found messages point the agent at the right next step.
 */

function fakeCall(handler) {
  const call = async (method, path, body) => handler(method, path, body)
  return call
}

describe('friendlyNotionError', () => {
  it('points a 404 at the database tools, since the id may be a database', () => {
    const message = friendlyNotionError(new NotionError('Could not find page', 404))
    assert.match(message, /notion_query_database/)
    assert.match(message, /notion_get_database/)
  })

  it('tells the agent to wait and retry on a 429', () => {
    const message = friendlyNotionError(new NotionError('rate limited', 429))
    assert.match(message, /retry/i)
    assert.match(message, /wait/i)
  })
})

describe('NOT_CONFIGURED_MESSAGE', () => {
  it('tells the agent to ask the user to add the token in Settings, and never to ask for it in chat', () => {
    assert.match(NOT_CONFIGURED_MESSAGE, /Tell the user/)
    assert.match(NOT_CONFIGURED_MESSAGE, /Settings -> Notion/)
    assert.match(NOT_CONFIGURED_MESSAGE, /do not ask them to paste/i)
  })
})

describe('createPage partial failure', () => {
  it('names the created page and says not to create it again when the child append fails', async () => {
    const children = Array.from({ length: 150 }, () => ({ object: 'block', type: 'divider', divider: {} }))
    const call = fakeCall((method) => {
      if (method === 'POST') return { id: 'page-9', url: 'https://notion.so/page-9' }
      throw new NotionError('boom', 500)
    })
    await assert.rejects(createPage({ type: 'page', id: 'parent' }, {}, children, call), (error) => {
      assert.ok(error instanceof NotionError)
      assert.match(error.message, /page-9/)
      assert.match(error.message, /was created/)
      assert.match(error.message, /do not create it again/i)
      return true
    })
  })
})

describe('appendBlocks partial failure', () => {
  it('reports how many blocks landed before the failing batch', async () => {
    const children = Array.from({ length: 150 }, () => ({ object: 'block', type: 'divider', divider: {} }))
    let n = 0
    const call = fakeCall(() => {
      n += 1
      if (n === 2) throw new NotionError('boom', 500)
      return { results: Array.from({ length: 100 }, (_, i) => ({ id: `n${i}` })) }
    })
    await assert.rejects(appendBlocks('page-1', children, undefined, call), (error) => {
      assert.ok(error instanceof NotionError)
      assert.match(error.message, /100 of 150 blocks were appended/)
      assert.match(error.message, /do not append them again/i)
      return true
    })
  })
})
