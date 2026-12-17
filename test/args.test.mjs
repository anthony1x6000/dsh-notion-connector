import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { JSON_TEXT_PARAM, NotionError, jsonArg } from '../src/notion.ts'

/*
 * Structured Notion arguments (children, properties, filter, sorts) are advertised as JSON text in a string. A model
 * writing a long block array inline can leave a JSON typo in the tool call's own arguments, which fails the whole turn
 * before the connector runs; as a string, the same typo reaches jsonArg and comes back as a fixable tool error.
 * Notion also answers a raw string with "Couldn't find editable properties for these identifiers: 0,1,2,...", so the
 * connector parses and shape-checks every structured argument before the request goes out.
 */

describe('jsonArg object', () => {
  it('passes a native object through untouched', () => {
    const value = { Name: { title: [{ text: { content: 'x' } }] } }
    assert.equal(jsonArg(value, 'properties', 'object'), value)
  })

  it('parses JSON text into an object', () => {
    assert.deepEqual(jsonArg('{"Name":{"title":[]}}', 'properties', 'object'), { Name: { title: [] } })
  })

  it('treats blank text as omitted', () => {
    assert.equal(jsonArg('   ', 'properties', 'object'), undefined)
  })

  it('treats undefined and null as omitted', () => {
    assert.equal(jsonArg(undefined, 'properties', 'object'), undefined)
    assert.equal(jsonArg(null, 'properties', 'object'), undefined)
  })

  it('rejects text that is not JSON and names the parameter', () => {
    assert.throws(
      () => jsonArg('{Name: nope}', 'properties', 'object'),
      (error) => {
        assert.ok(error instanceof NotionError)
        assert.match(error.message, /properties/)
        assert.match(error.message, /JSON/)
        return true
      },
    )
  })

  it('rejects an array where Notion wants a property map', () => {
    const value = [{ Name: {} }]
    assert.throws(
      () => jsonArg(value, 'properties', 'object'),
      (error) => error instanceof NotionError && /properties.*object/i.test(error.message),
    )
  })

  it('rejects a scalar', () => {
    assert.throws(
      () => jsonArg('42', 'properties', 'object'),
      (error) => error instanceof NotionError && /properties.*object/i.test(error.message),
    )
  })
})

describe('JSON_TEXT_PARAM', () => {
  it('advertises a string, so the model never writes the Notion structure inline in the tool call', () => {
    assert.equal(JSON_TEXT_PARAM.type, 'string')
    assert.equal('oneOf' in JSON_TEXT_PARAM, false)
  })

  it('has no inline array or object alternative that could produce invalid tool-call JSON', () => {
    assert.equal('oneOf' in JSON_TEXT_PARAM, false)
    assert.equal('type' in JSON_TEXT_PARAM && JSON_TEXT_PARAM.type === 'array', false)
  })
})

describe('jsonArg array', () => {
  it('parses a JSON array of blocks', () => {
    const blocks = [{ object: 'block', type: 'paragraph', paragraph: { rich_text: [] } }]
    assert.deepEqual(jsonArg(JSON.stringify(blocks), 'children', 'array'), blocks)
  })

  it('passes a native array through', () => {
    const blocks = [{ object: 'block', type: 'divider', divider: {} }]
    assert.equal(jsonArg(blocks, 'children', 'array'), blocks)
  })

  it('rejects an object where Notion wants an array', () => {
    const single = { object: 'block', type: 'divider', divider: {} }
    assert.throws(
      () => jsonArg(single, 'children', 'array'),
      (error) => error instanceof NotionError && /children.*array/i.test(error.message),
    )
  })

  it('names the parameter when the text is not JSON', () => {
    assert.throws(
      () => jsonArg('[{,}]', 'children', 'array'),
      (error) => error instanceof NotionError && /children/.test(error.message),
    )
  })

  it('reports a block typo inside children JSON text as a NotionError, so the turn can continue', () => {
    const text = '[{"object", "type": "bulleted_list_item"}]'
    assert.throws(
      () => jsonArg(text, 'children', 'array'),
      (error) => error instanceof NotionError && /children/.test(error.message) && /JSON/.test(error.message),
    )
  })

  it('names the parameter for a wrongly shaped array without assuming block objects', () => {
    assert.throws(
      () => jsonArg('{}', 'pageIds', 'array'),
      (error) => error instanceof NotionError && /pageIds must be a JSON array, not an object/i.test(error.message),
    )
  })
})
