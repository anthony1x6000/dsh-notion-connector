/**
 * Database schema reading and property-value normalization. Models guess
 * property shapes; this checks them against the real database before the
 * write, coerces plain values to the native shape, and names the real
 * properties and options when a guess is wrong.
 */

import { NotionError, friendlyNotionError, notionCall, normalizeId, plainText, splitContent } from './notion.ts'

/** One property as the agent needs to see it. */
export type PropertySchema = {
  type: string
  options?: string[]
}

/** Property name → schema, for one database. */
export type DatabaseSchema = Record<string, PropertySchema>

/** Compact a `GET /v1/databases/{id}` response to what an agent writes against. */
export function describeDatabase(db: any) {
  const properties: DatabaseSchema = {}
  for (const [name, raw] of Object.entries(db.properties ?? {})) {
    const prop = raw as any
    const options = prop[prop.type]?.options
    properties[name] = Array.isArray(options)
      ? { type: prop.type, options: options.map((o: any) => o.name) }
      : { type: prop.type }
  }
  return { id: db.id, title: plainText(db.title), properties }
}

/** Property types whose native value is a single keyed object (`{ select: {...} }`). */
const KEYED_TYPES = new Set([
  'title', 'rich_text', 'select', 'status', 'multi_select', 'number', 'checkbox', 'url', 'email', 'phone_number', 'date',
])

/** Types whose native value inside the key is itself a string. */
const STRING_VALUED = { url: true, email: true, phone_number: true }

/** Types an object carrying only a `name` can be read as. */
const NAMED = new Set(['title', 'rich_text', 'select', 'status', 'multi_select'])

/** Property types Notion computes; a write to one is refused by name. */
const READ_ONLY_TYPES = new Set([
  'formula', 'rollup', 'created_time', 'created_by', 'last_edited_time', 'last_edited_by', 'unique_id', 'verification',
])

/** Schema reads are cached briefly so a batch of writes to one database costs one lookup. */
const SCHEMA_TTL_MS = 60_000
const schemaCache = new Map<string, { at: number; schema: DatabaseSchema }>()

/** Record a freshly fetched database schema so subsequent queries/writes reuse it. */
export function rememberDatabaseSchema(databaseId: string, schema: DatabaseSchema): void {
  schemaCache.set(normalizeId(databaseId), { at: Date.now(), schema })
}

/** Read a database's property schema, cached for a minute (`fresh` skips the cache). */
export async function databaseSchema(
  databaseId: string,
  call: typeof notionCall = notionCall,
  fresh = false,
): Promise<DatabaseSchema> {
  const id = normalizeId(databaseId)
  const hit = schemaCache.get(id)
  if (!fresh && hit !== undefined && Date.now() - hit.at < SCHEMA_TTL_MS) return hit.schema
  const schema = describeDatabase(await call('GET', `/v1/databases/${encodeURIComponent(id)}`)).properties
  schemaCache.set(id, { at: Date.now(), schema })
  return schema
}

/** Whether a Notion filter tree contains any `select` or `status` property clause. */
function filterHasSelectOrStatus(filter: unknown): boolean {
  if (filter === null || typeof filter !== 'object') return false
  if (Array.isArray(filter)) return filter.some(filterHasSelectOrStatus)
  const node = filter as Record<string, unknown>
  if (typeof node.property === 'string' && ('select' in node || 'status' in node)) return true
  return (Array.isArray(node.and) && node.and.some(filterHasSelectOrStatus))
    || (Array.isArray(node.or) && node.or.some(filterHasSelectOrStatus))
}

/**
 * Rewrite `select` <-> `status` clauses in a Notion query filter to match the
 * database schema. Handles nested `and`/`or` compound filters without mutating input.
 */
export function coerceFilter(schema: DatabaseSchema | null, filter: unknown): unknown {
  if (schema === null || filter === null || typeof filter !== 'object' || Array.isArray(filter)) return filter
  const node = filter as Record<string, unknown>
  if (Array.isArray(node.and)) return { ...node, and: node.and.map((item) => coerceFilter(schema, item)) }
  if (Array.isArray(node.or)) return { ...node, or: node.or.map((item) => coerceFilter(schema, item)) }
  if (typeof node.property !== 'string') return filter
  const actual = schema[node.property]?.type
  if (actual === 'status' && 'select' in node && !('status' in node)) {
    const { select, ...rest } = node
    return { ...rest, status: select }
  }
  if (actual === 'select' && 'status' in node && !('select' in node)) {
    const { status, ...rest } = node
    return { ...rest, select: status }
  }
  return filter
}

/**
 * Coerce `select` <-> `status` clauses in a query filter using the cached database
 * schema. Skips schema lookup when no such clause is present, and falls back to the
 * original filter if the lookup fails.
 */
export async function normalizeFilterForDatabase(
  databaseId: string,
  filter: unknown,
  call: typeof notionCall = notionCall,
): Promise<unknown> {
  if (!filterHasSelectOrStatus(filter)) return filter
  try {
    return coerceFilter(await databaseSchema(databaseId, call), filter)
  } catch {
    return filter
  }
}

/** Ids from a plain string or an array of strings, or null when the value is not that. */
function plainIds(value: unknown): string[] | null {
  const list = Array.isArray(value) ? value : [value]
  return list.every((v) => typeof v === 'string') ? (list as string[]) : null
}

/** Human list of the real properties, for error messages. */
function listProperties(schema: DatabaseSchema): string {
  return Object.entries(schema).map(([name, prop]) => `${name} (${prop.type})`).join(', ')
}

/** Plain-text rich_text / title value, split at Notion's 2000-char run limit. */
function richText(value: string) {
  return splitContent(value).map((content) => ({ text: { content } }))
}

/** How to write each type whose plain form is not obvious, for error messages. */
const SHAPES: Record<string, string> = {
  date: 'an ISO date string, "start → end", or {"start": "2026-01-31"}',
  files: 'the fileUploadId from notion_upload_file, a URL, or [{"type":"file_upload","file_upload":{"id":"..."}}]',
  relation: 'a page id or an array of page ids',
  people: 'a user id or an array of user ids',
}

/** One entry of a files property from an upload id, a URL or a native file object. */
function fileEntry(name: string, value: any): unknown {
  if (typeof value === 'string') {
    if (!/^https?:\/\//.test(value)) return { type: 'file_upload', file_upload: { id: value } }
    const label = value.split(/[?#]/)[0]!.split('/').pop() || value
    return { name: label.slice(0, 100), type: 'external', external: { url: value } }
  }
  if (value?.file_upload || value?.external || value?.file) return value
  throw new NotionError(`"${name}" is a files property: send ${SHAPES.files}.`)
}

/** The text or option name(s) inside a select, status, multi_select, title or rich_text wrapper. */
function unwrap(inner: any): string | string[] | undefined {
  if (typeof inner === 'string') return inner
  if (typeof inner?.name === 'string') return inner.name
  if (!Array.isArray(inner) || inner.length === 0) return undefined
  if (inner.every((v) => typeof v?.name === 'string')) return inner.map((v) => v.name)
  if (inner.every((v) => typeof v?.text?.content === 'string')) return inner.map((v) => v.text.content).join('')
  return undefined
}

/** Coerce one plain value to the native shape for its property type, or refuse it by name. */
function normalizeValue(name: string, prop: PropertySchema, value: unknown): unknown {
  if (value === null || value === undefined) return value

  if (READ_ONLY_TYPES.has(prop.type)) {
    throw new NotionError(`"${name}" is a ${prop.type} property, which Notion computes: it is read-only and cannot be written.`)
  }

  if (typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value as object)
    const foreign = keys.find((key) => KEYED_TYPES.has(key) && key !== prop.type)
    if (foreign !== undefined) {
      const plain = unwrap((value as Record<string, unknown>)[foreign])
      if (plain !== undefined) return normalizeValue(name, prop, plain)
      throw new NotionError(
        `"${name}" is a ${prop.type} property, not ${foreign}. Send {"${prop.type}": ...} or a plain value.`,
      )
    }
    const own = (value as Record<string, unknown>)[prop.type]
    if (own !== undefined) return typeof own === 'string' && !(prop.type in STRING_VALUED) ? normalizeValue(name, prop, own) : value
    if (prop.type === 'date' && 'start' in value) return { date: value }
    if (prop.type === 'files') return { files: [fileEntry(name, value)] }
    const plain = unwrap(value)
    if (plain !== undefined && NAMED.has(prop.type)) return normalizeValue(name, prop, plain)
    if (KEYED_TYPES.has(prop.type) || prop.type in SHAPES) {
      throw new NotionError(`"${name}" is a ${prop.type} property: send ${SHAPES[prop.type] ?? 'a plain value'}, or {"${prop.type}": ...}.`)
    }
    return value
  }

  switch (prop.type) {
    case 'title':
    case 'rich_text':
      if (Array.isArray(value) && value.every((run) => typeof run === 'object' && run !== null)) return { [prop.type]: value }
      if (typeof value !== 'string') throw new NotionError(`"${name}" is a ${prop.type} property: send a string.`)
      return { [prop.type]: richText(value) }
    case 'select':
    case 'status':
      if (typeof value !== 'string') throw new NotionError(`"${name}" is a ${prop.type} property: send an option name.`)
      requireOption(name, prop, value)
      return { [prop.type]: { name: value } }
    case 'multi_select': {
      const names = Array.isArray(value) ? value : [value]
      if (!names.every((v) => typeof v === 'string')) {
        throw new NotionError(`"${name}" is a multi_select property: send an array of option names.`)
      }
      for (const option of names) requireOption(name, prop, option as string)
      return { multi_select: (names as string[]).map((n) => ({ name: n })) }
    }
    case 'number':
      if (typeof value !== 'number') throw new NotionError(`${name} is a number property: send a JSON number.`)
      return { number: value }
    case 'checkbox':
      if (typeof value !== 'boolean') throw new NotionError(`${name} is a checkbox property: send true or false.`)
      return { checkbox: value }
    case 'date': {
      if (typeof value !== 'string') throw new NotionError(`${name} is a date property: send an ISO date string.`)
      const [start, end] = value.split(' → ').map((part) => part.trim())
      return end ? { date: { start, end } } : { date: { start } }
    }
    case 'relation': {
      const ids = plainIds(value)
      if (ids === null) throw new NotionError(`"${name}" is a relation property: send a page id or an array of page ids.`)
      return { relation: ids.map((id) => ({ id: normalizeId(id) })) }
    }
    case 'people': {
      const ids = plainIds(value)
      if (ids === null) throw new NotionError(`"${name}" is a people property: send a user id or an array of user ids.`)
      return { people: ids.map((id) => ({ object: 'user', id })) }
    }
    case 'files':
      return { files: (Array.isArray(value) ? value : [value]).map((entry) => fileEntry(name, entry)) }
    case 'url':
    case 'email':
    case 'phone_number':
      if (typeof value !== 'string') throw new NotionError(`${name} is a ${prop.type} property: send a string.`)
      return { [prop.type]: value }
    default:
      return value
  }
}

/** Refuse a select/status name that the database does not define. */
function requireOption(name: string, prop: PropertySchema, option: string): void {
  if (prop.options === undefined || prop.options.includes(option)) return
  throw new NotionError(
    `"${option}" is not an option of ${name}. Options: ${prop.options.join(', ') || '(none)'}.`,
  )
}

/** A page under a page parent has only a title, and a plain string there becomes a title array. */
export function normalizePageProperties(properties: Record<string, unknown>): Record<string, unknown> {
  const title = properties.title
  if (typeof title !== 'string') return properties
  return { ...properties, title: { title: [{ text: { content: title } }] } }
}

/**
 * Normalize against a database schema. An option or property refused by the cached schema may be new, so the schema is
 * read again once before the write is refused.
 */
export async function normalizeForDatabase(
  databaseId: string,
  properties: Record<string, unknown>,
  call: typeof notionCall = notionCall,
): Promise<Record<string, unknown>> {
  try {
    return normalizeProperties(await databaseSchema(databaseId, call), properties)
  } catch (error) {
    if (!(error instanceof NotionError) || !/is not an option of|Unknown property/.test(error.message)) throw error
    return normalizeProperties(await databaseSchema(databaseId, call, true), properties)
  }
}

/**
 * Check and normalize one page's property map against its database schema.
 * A null schema (the parent is not a database) passes the map through.
 */
export function normalizeProperties(schema: DatabaseSchema | null, properties: Record<string, unknown>): Record<string, unknown> {
  if (schema === null) return properties
  const out: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(properties)) {
    const prop = schema[name]
    if (prop === undefined) {
      throw new NotionError(
        `Unknown property "${name}". Available properties: ${listProperties(schema)}. Add it at the database level with notion_update_database.`,
      )
    }
    out[name] = normalizeValue(name, prop, value)
  }
  return out
}

/**
 * Edit a database schema at the database level: add, rename, retype, or remove (with `null`) properties, and
 * optionally rename the database. Existing options are kept unless the property is sent again.
 */
export async function updateDatabase(args: any, call: typeof notionCall = notionCall): Promise<any> {
  const databaseId = normalizeId(args?.databaseId ?? '')
  if (databaseId === '') throw new NotionError('databaseId is required.')
  const properties = args?.properties
  if (properties !== undefined && properties !== null) {
    if (typeof properties !== 'object' || Array.isArray(properties)) {
      throw new NotionError('properties must be a JSON object mapping property names to Notion schema settings.')
    }
    if (Object.keys(properties).length === 0) throw new NotionError('properties must not be empty.')
  }
  const titleGiven = typeof args?.title === 'string' && args.title.trim() !== ''
  if (!titleGiven && (properties === undefined || properties === null)) {
    throw new NotionError('provide properties or title.')
  }
  const body: Record<string, unknown> = {}
  if (properties !== undefined && properties !== null) body.properties = properties
  if (titleGiven) body.title = [{ text: { content: args.title } }]
  const res = await call('PATCH', `/v1/databases/${encodeURIComponent(databaseId)}`, body)
  schemaCache.delete(databaseId)
  return { ok: true, ...describeDatabase(res) }
}

/** Set the same properties on many pages, one schema lookup per database, reporting each page's outcome. */
export async function updatePages(args: any, call: typeof notionCall = notionCall): Promise<any> {
  const pageIds = args?.pageIds
  if (!Array.isArray(pageIds) || pageIds.length === 0) {
    throw new NotionError('pageIds must be a non-empty array of page ids or URLs.')
  }
  if (!pageIds.every((id: unknown) => typeof id === 'string' && id.trim() !== '')) {
    throw new NotionError('pageIds must contain only non-empty page ids or URLs.')
  }
  const properties = args?.properties
  if (properties === null || typeof properties !== 'object' || Array.isArray(properties) || Object.keys(properties).length === 0) {
    throw new NotionError('properties must be a non-empty JSON object mapping property names to values.')
  }
  const updated: { id: unknown; url: unknown }[] = []
  const failed: { pageId: string; error: string }[] = []
  for (const pageId of pageIds as string[]) {
    try {
      const id = normalizeId(pageId)
      const page = await call('GET', `/v1/pages/${encodeURIComponent(id)}`)
      const databaseId = page.parent?.type === 'database_id' ? page.parent.database_id : undefined
      const normalized = databaseId
        ? await normalizeForDatabase(databaseId, properties, call)
        : normalizePageProperties(properties)
      const res = await call('PATCH', `/v1/pages/${encodeURIComponent(id)}`, { properties: normalized })
      updated.push({ id: res.id, url: res.url ?? null })
    } catch (error) {
      failed.push({ pageId, error: friendlyNotionError(error) })
    }
  }
  return { ok: failed.length === 0, updated, failed, count: updated.length }
}
