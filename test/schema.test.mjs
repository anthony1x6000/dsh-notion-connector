import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { NotionError } from '../src/notion.ts'
import { describeDatabase, normalizeProperties } from '../src/schema.ts'

/*
 * Agents guessed property shapes from memory: a rich_text column got a select object (`LLM Agent`), and a property name
 * was misspelled. Notion answered with an opaque 400. The connector now reads the database schema, coerces plain values
 * to the native shape, and refuses mismatches with the real property names and types.
 */

const schema = {
  Name: { type: 'title' },
  Status: { type: 'select', options: ['Planned', 'In progress', 'Done'] },
  'LLM Agent': { type: 'rich_text' },
  Priority: { type: 'number' },
  Done: { type: 'checkbox' },
  Tags: { type: 'multi_select', options: ['nukes', 'ui'] },
  Due: { type: 'date' },
}

describe('describeDatabase', () => {
  it('reduces a Notion database object to property names, types and select options', () => {
    const out = describeDatabase({
      id: 'db-1',
      title: [{ plain_text: 'Features' }],
      properties: {
        Name: { id: 'x', type: 'title', title: {} },
        Status: { id: 'y', type: 'select', select: { options: [{ name: 'Planned' }, { name: 'Done' }] } },
      },
    })
    assert.deepEqual(out, {
      id: 'db-1',
      title: 'Features',
      properties: {
        Name: { type: 'title' },
        Status: { type: 'select', options: ['Planned', 'Done'] },
      },
    })
  })
})

describe('normalizeProperties', () => {
  it('passes native property values through untouched', () => {
    const native = { 'LLM Agent': { rich_text: [{ text: { content: 'claude-haiku-5-5' } }] } }
    assert.deepEqual(normalizeProperties(schema, native), native)
  })

  it('coerces a plain string into a title or rich_text property', () => {
    assert.deepEqual(normalizeProperties(schema, { Name: 'Hello', 'LLM Agent': 'claude' }), {
      Name: { title: [{ text: { content: 'Hello' } }] },
      'LLM Agent': { rich_text: [{ text: { content: 'claude' } }] },
    })
  })

  it('coerces a plain string into a select or status name', () => {
    assert.deepEqual(normalizeProperties(schema, { Status: 'In progress' }), {
      Status: { select: { name: 'In progress' } },
    })
  })

  it('coerces a string array into multi_select names', () => {
    assert.deepEqual(normalizeProperties(schema, { Tags: ['nukes'] }), {
      Tags: { multi_select: [{ name: 'nukes' }] },
    })
  })

  it('coerces numbers, booleans and dates', () => {
    assert.deepEqual(normalizeProperties(schema, { Priority: 3, Done: true, Due: '2026-12-08' }), {
      Priority: { number: 3 },
      Done: { checkbox: true },
      Due: { date: { start: '2026-12-08' } },
    })
  })

  it('refuses an unknown property and lists the real ones', () => {
    assert.throws(
      () => normalizeProperties(schema, { Nmae: 'x' }),
      (error) => error instanceof NotionError &&
        /Unknown property "Nmae"/.test(error.message) &&
        /Name \(title\)/.test(error.message) &&
        /LLM Agent \(rich_text\)/.test(error.message),
    )
  })

  it('refuses a select object sent to a rich_text property and names the right shape', () => {
    assert.throws(
      () => normalizeProperties(schema, { 'LLM Agent': { select: { name: 'claude-haiku-5-5' } } }),
      (error) => error instanceof NotionError &&
        /"LLM Agent" is a rich_text property/.test(error.message) &&
        /rich_text/.test(error.message),
    )
  })

  it('refuses a select name that is not an existing option', () => {
    assert.throws(
      () => normalizeProperties(schema, { Status: 'Blocked' }),
      (error) => error instanceof NotionError && /"Blocked" is not an option of Status/.test(error.message) &&
        /Planned/.test(error.message),
    )
  })

  it('refuses a plain value of the wrong JS type for a number property', () => {
    assert.throws(
      () => normalizeProperties(schema, { Priority: 'high' }),
      (error) => error instanceof NotionError && /Priority is a number property/.test(error.message),
    )
  })

  it('leaves properties of types it does not coerce to Notion', () => {
    const relation = { Parent: { relation: [{ id: 'abc' }] } }
    const withRelation = { Parent: { type: 'relation' }, ...schema }
    assert.deepEqual(normalizeProperties(withRelation, relation), relation)
  })
})
