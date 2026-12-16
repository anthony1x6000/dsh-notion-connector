import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { NotionError, notionBlocks } from '../src/notion.ts'

/*
 * A block object is `{object:'block', type:'heading_2', heading_2:{...}}`. Models hand-write those structures and get
 * the envelope wrong: no `object`, a `type` that does not match its payload key, or a non-object entry. The connector
 * normalizes the missing `object` and refuses the rest by name, instead of forwarding it to Notion for a 400.
 */

const heading = { object: 'block', type: 'heading_2', heading_2: { rich_text: [{ text: { content: 'x' } }] } }

describe('notionBlocks', () => {
  it('passes a well formed block through untouched', () => {
    const out = notionBlocks([heading], 'children')
    assert.deepEqual(out, [heading])
  })

  it('adds object:block when a model leaves it out', () => {
    const out = notionBlocks([{ type: 'bulleted_list_item', bulleted_list_item: { rich_text: [] } }], 'children')
    assert.deepEqual(out, [{ object: 'block', type: 'bulleted_list_item', bulleted_list_item: { rich_text: [] } }])
  })

  it('infers the type when only the payload key is present', () => {
    const out = notionBlocks([{ paragraph: { rich_text: [] } }], 'children')
    assert.deepEqual(out, [{ paragraph: { rich_text: [] }, object: 'block', type: 'paragraph' }])
  })

  it('refuses a type that does not match its payload', () => {
    assert.throws(
      () => notionBlocks([{ object: 'block', type: 'heading_2', paragraph: { rich_text: [] } }], 'children'),
      (error) => {
        assert.ok(error instanceof NotionError)
        assert.match(error.message, /children\[0\]/)
        assert.match(error.message, /heading_2/)
        return true
      },
    )
  })

  it('refuses a block with a payload but no type', () => {
    assert.throws(() => notionBlocks([{ object: 'block', rich_text: [] }], 'children'), NotionError)
  })

  it('refuses a typed block that has no payload, naming the index and the missing key', () => {
    assert.throws(
      () => notionBlocks([heading, { type: 'heading_2' }], 'children'),
      (error) => {
        assert.ok(error instanceof NotionError)
        assert.match(error.message, /children\[1\]/)
        assert.match(error.message, /no "heading_2" payload/)
        return true
      },
    )
  })

  it('refuses a non-object entry and names the index', () => {
    assert.throws(
      () => notionBlocks([heading, 'heading_2'], 'children'),
      (error) => {
        assert.ok(error instanceof NotionError)
        assert.match(error.message, /children\[1\]/)
        return true
      },
    )
  })

  it('refuses an empty block', () => {
    assert.throws(() => notionBlocks([{}], 'children'), NotionError)
  })

  it('turns a plain string rich_text into a rich_text array', () => {
    const out = notionBlocks([{ type: 'paragraph', paragraph: { rich_text: 'hi' } }], 'children')
    assert.deepEqual(out[0].paragraph.rich_text, [{ text: { content: 'hi' } }])
  })

  it('turns a plain string caption on an image block into a rich_text array', () => {
    const out = notionBlocks(
      [{ type: 'image', image: { type: 'file_upload', file_upload: { id: 'fu-1' }, caption: 'shot' } }],
      'children',
    )
    assert.deepEqual(out[0].image.caption, [{ text: { content: 'shot' } }])
  })

  it('splits a text run over Notion\'s 2000-character limit into several runs, losing no text', () => {
    const long = 'a'.repeat(4500)
    const out = notionBlocks([{ type: 'paragraph', paragraph: { rich_text: [{ text: { content: long } }] } }], 'children')
    const runs = out[0].paragraph.rich_text.map((r) => r.text.content)
    assert.ok(runs.every((run) => run.length <= 2000), 'every run is within the limit')
    assert.equal(runs.join(''), long)
  })

  it('splits on code points, so a surrogate pair is never cut in half', () => {
    const long = '😀'.repeat(1500)
    const out = notionBlocks([{ type: 'paragraph', paragraph: { rich_text: [{ text: { content: long } }] } }], 'children')
    const runs = out[0].paragraph.rich_text.map((r) => r.text.content)
    assert.ok(runs.every((run) => run.length <= 2000), 'every run is within the limit')
    assert.equal(runs.join(''), long)
  })
})
