import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { NotionError } from '../src/notion.ts'
import { normalizePageProperties, normalizeProperties, normalizeForDatabase } from '../src/schema.ts'

/*
 * Plain values were forwarded unchecked for relation, people, and date ranges, and read-only properties were sent as
 * writes. Page-parent titles were not converted at all. A schema that changed since the last read refused a valid option.
 */

const schema = {
  Name: { type: 'title' },
  Status: { type: 'select', options: ['Planned', 'Done'] },
  Related: { type: 'relation' },
  Owners: { type: 'people' },
  Due: { type: 'date' },
  Formula: { type: 'formula' },
  Created: { type: 'created_time' },
}

describe('normalizeProperties relation, people, and date', () => {
  it('turns a plain page id into a relation entry', () => {
    const out = normalizeProperties(schema, { Related: '40de97e18ebf810bbd24cc66cecd2d44' })
    assert.deepEqual(out.Related, { relation: [{ id: '40de97e1-8ebf-810b-bd24-cc66cecd2d44' }] })
  })

  it('turns an array of page ids into relation entries', () => {
    const out = normalizeProperties(schema, { Related: ['40de97e18ebf810bbd24cc66cecd2d44'] })
    assert.deepEqual(out.Related, { relation: [{ id: '40de97e1-8ebf-810b-bd24-cc66cecd2d44' }] })
  })

  it('turns an array of user ids into people entries', () => {
    const out = normalizeProperties(schema, { Owners: ['user-1'] })
    assert.deepEqual(out.Owners, { people: [{ object: 'user', id: 'user-1' }] })
  })

  it('splits a "start → end" date string into a date range', () => {
    const out = normalizeProperties(schema, { Due: '2026-01-01 → 2026-01-05' })
    assert.deepEqual(out.Due, { date: { start: '2026-01-01', end: '2026-01-05' } })
  })
})

describe('normalizeProperties read-only types', () => {
  it('refuses a write to a formula property, naming it read-only', () => {
    assert.throws(() => normalizeProperties(schema, { Formula: 'x' }), (error) => {
      assert.ok(error instanceof NotionError)
      assert.match(error.message, /Formula.*read-only/)
      return true
    })
  })

  it('refuses a write to a created_time property, naming it read-only', () => {
    assert.throws(() => normalizeProperties(schema, { Created: '2026-01-01' }), /read-only/)
  })
})

describe('normalizePageProperties', () => {
  it('turns a plain string title into a title array for a page parent', () => {
    assert.deepEqual(normalizePageProperties({ title: 'Hello' }), { title: { title: [{ text: { content: 'Hello' } }] } })
  })

  it('leaves a native title untouched', () => {
    const native = { title: { title: [{ text: { content: 'Hi' } }] } }
    assert.deepEqual(normalizePageProperties(native), native)
  })
})

describe('normalizeForDatabase', () => {
  it('refetches the schema once when a select option is refused, then accepts it', async () => {
    let gets = 0
    const call = async (method, path) => {
      gets += 1
      const options = gets === 1 ? [{ name: 'Planned' }] : [{ name: 'Planned' }, { name: 'New' }]
      return { id: 'db-fresh-1', title: [], properties: { Status: { type: 'select', select: { options } } } }
    }
    const out = await normalizeForDatabase('db-fresh-1', { Status: 'New' }, call)
    assert.deepEqual(out, { Status: { select: { name: 'New' } } })
    assert.equal(gets, 2)
  })
})
