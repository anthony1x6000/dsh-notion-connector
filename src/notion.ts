/**
 * Notion REST client + response trimmers for the dsh-notion plugin.
 *
 * Token storage: ~/.dsh/notion.json (0600), same convention as dsh-ssh's
 * host store. All API calls go through the Node 22+ global fetch — no shell,
 * no curl. Errors are normalized into NotionError with the API status/code so
 * callers can render friendly, actionable Chinese messages.
 */

import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Notion REST base URL. */
export const NOTION_API = 'https://api.notion.com'
/** API version header value (2022-06-28 covers every endpoint used here). */
export const NOTION_VERSION = '2022-06-28'
/** Token/config file path. */
export const CONFIG_PATH = join(homedir(), '.dsh', 'notion.json')

/** Persisted configuration. */
export interface NotionConfig {
  /** Internal Integration Secret (never returned to the client or model). */
  token?: string
  /** Workspace name from /v1/users/me, captured at save time. */
  workspaceName?: string
  /** Workspace icon (emoji or file URL), captured at save time. */
  workspaceIcon?: string
  /**
   * Extra Host header values allowed to reach the credential routes beyond
   * loopback, e.g. a tailnet address the GUI is served on.
   */
  allowedHosts?: string[]
}

/** Read the config file; any read/parse failure yields an empty config. */
export function readConfig(): NotionConfig {
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? (parsed as NotionConfig) : {}
  } catch {
    return {}
  }
}

/** Persist the config file (0600, parent dir created). */
export function writeConfig(config: NotionConfig): void {
  mkdirSync(join(homedir(), '.dsh'), { recursive: true })
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 })
  chmodSync(CONFIG_PATH, 0o600)
}

/** Remove the config file (idempotent). */
export function clearConfig(): void {
  rmSync(CONFIG_PATH, { force: true })
}

/** Normalized Notion API error carrying the HTTP status and API code. */
export class NotionError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message)
    this.name = 'NotionError'
  }
}

/** Shape a JSON tool argument has to end up in. */
export type JsonArgKind = 'object' | 'array'

/**
 * Normalize one structured Notion argument.
 *
 * Tools advertise these arguments as JSON text in a string (see JSON_TEXT_PARAM), but native objects and arrays are
 * still accepted. Notion answers a raw string with "Couldn't find editable properties for these identifiers: 0,1,2,...",
 * and a bare `JSON.parse` failure reaches the model as `Unexpected token`, so both cases are normalized here: parse
 * the text, check the shape, and name the parameter in the error.
 */
export function jsonArg<T = unknown>(value: unknown, name: string, kind: JsonArgKind): T | undefined {
  if (value === undefined || value === null) return undefined

  let parsed: unknown = value
  if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') return undefined
    try {
      parsed = JSON.parse(text)
    } catch {
      const example = kind === 'array'
        ? '[{"type":"paragraph","paragraph":{"rich_text":[{"text":{"content":"Hi"}}]}}]'
        : '{"Name":{"title":[{"text":{"content":"Title"}}]}}'
      throw new NotionError(
        `${name} is not valid JSON. Send the Notion structure as JSON text in a string, for example ${example}.`,
      )
    }
  }

  if (kind === 'array') {
    if (!Array.isArray(parsed)) {
      throw new NotionError(`${name} must be a JSON array of Notion block objects, not ${describeValue(parsed)}.`)
    }
    return parsed as T
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new NotionError(
      `${name} must be a JSON object mapping property names to Notion property values, not ${describeValue(parsed)}.`,
    )
  }
  return parsed as T
}

/**
 * Advertised schema for every structured Notion argument (`children`, `properties`, `filter`, `sorts`).
 *
 * It is a string on purpose, not an inline array or object. A model that hand-writes a long block array inline can
 * leave a JSON typo in the tool call's own arguments; the harness then rejects the call while parsing its arguments
 * and the whole turn fails before the connector sees it. As a string, the same typo stays inside a valid tool
 * argument and `jsonArg` reports it as a normal tool error the model can fix.
 */
export const JSON_TEXT_PARAM = { type: 'string' } as const

/** Envelope keys every block object carries; anything else object-valued is the block's payload. */
const BLOCK_ENVELOPE = new Set(['object', 'type', 'children', 'has_children'])

/**
 * Normalize an array of Notion block objects before it goes out.
 *
 * A block is `{object:'block', type:'heading_2', heading_2:{...}}`, and models hand-write that envelope: they forget
 * `object`, name a `type` that does not match the payload key, or pass a string where a block belongs. Adding the
 * `object` key and inferring a lone payload key is safe; everything else is refused here with the index, so the failure
 * names the parameter instead of arriving as a Notion 400 about an unknown block type.
 */
export function notionBlocks(children: unknown[], name: string): any[] {
  return children.map((raw, index) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new NotionError(
        `${name}[${index}] must be a block object like {"object":"block","type":"paragraph","paragraph":{...}}.`,
      )
    }

    const block = raw as Record<string, unknown>
    const payloads = Object.keys(block).filter(
      (key) => !BLOCK_ENVELOPE.has(key) && typeof block[key] === 'object' && block[key] !== null && !Array.isArray(block[key]),
    )
    const type = block.type

    if (typeof type === 'string' && type !== '') {
      if (payloads.length > 0 && !payloads.includes(type)) {
        throw new NotionError(
          `${name}[${index}] has type "${type}" but its payload key is "${payloads[0]}". The payload key must match the type, e.g. {"type":"${type}","${type}":{...}}.`,
        )
      }
      if (!Object.hasOwn(block, type)) {
        throw new NotionError(
          `${name}[${index}] has type "${type}" but no "${type}" payload. Add it, e.g. {"type":"${type}","${type}":{...}}.`,
        )
      }
      return finishBlock(block, type)
    }

    if (payloads.length === 1) {
      return finishBlock(block, payloads[0]!)
    }

    throw new NotionError(
      `${name}[${index}] needs a "type" naming the block (or exactly one payload key to infer it), e.g. {"object":"block","type":"paragraph","paragraph":{...}}.`,
    )
  })
}

/** Notion's per-text-run character limit. */
const RICH_TEXT_LIMIT = 2000

/** Split text into pieces of at most RICH_TEXT_LIMIT UTF-16 units, never inside a code point. */
function splitContent(content: string): string[] {
  const chunks: string[] = []
  let current = ''
  for (const ch of content) {
    if (current.length + ch.length > RICH_TEXT_LIMIT) {
      chunks.push(current)
      current = ''
    }
    current += ch
  }
  chunks.push(current)
  return chunks
}

/** A rich_text value as Notion takes it: a plain string becomes one run, and over-long runs are split. */
function normalizeRichText(value: unknown): unknown {
  if (typeof value === 'string') return value === '' ? [] : [{ text: { content: value } }]
  if (!Array.isArray(value)) return value
  return value.flatMap((run) => {
    const content = run?.text?.content
    if (typeof content !== 'string' || content.length <= RICH_TEXT_LIMIT) return [run]
    return splitContent(content).map((piece) => ({ ...run, text: { ...run.text, content: piece } }))
  })
}

/** Attach the object/type envelope and normalize the payload's rich_text. */
function finishBlock(block: Record<string, unknown>, type: string): Record<string, unknown> {
  const out: Record<string, unknown> = { ...block, object: 'block', type }
  const payload = block[type]
  if (payload !== null && typeof payload === 'object' && 'rich_text' in payload) {
    out[type] = { ...payload, rich_text: normalizeRichText((payload as Record<string, unknown>).rich_text) }
  }
  return out
}

/** Human wording for the value `jsonArg` rejected. */
function describeValue(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  if (typeof value === 'object') return 'an object'
  return `a ${typeof value}`
}

/**
 * One raw Notion REST call with an explicit token (used by the settings
 * save flow before the token is persisted).
 */
export async function notionRequest(
  token: string,
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<any> {
  const response = await fetch(NOTION_API + path, {
    method,
    signal,
    headers: {
      Authorization: `Bearer ${token}`,
      'Notion-Version': NOTION_VERSION,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let data: any = null
  if (text !== '') {
    try {
      data = JSON.parse(text)
    } catch {
      data = { raw: text }
    }
  }
  if (!response.ok) {
    const message = data !== null && typeof data.message === 'string' ? data.message : `HTTP ${response.status}`
    const code = data !== null && typeof data.code === 'string' ? data.code : undefined
    throw new NotionError(message, response.status, code)
  }
  return data
}

/** Returned when no Integration Token is saved: the user adds it, the agent never asks for it in chat. */
export const NOT_CONFIGURED_MESSAGE =
  'Notion is not configured: no Integration Token is saved. Tell the user to add one under Settings -> Notion (create one at https://www.notion.so/my-integrations), then stop; do not ask them to paste it into the chat.'

/** Read the stored token and call the API; friendly error when unconfigured. */
export async function notionCall(
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<any> {
  const token = (readConfig().token ?? '').trim()
  if (token === '') throw new NotionError(NOT_CONFIGURED_MESSAGE)
  return notionRequest(token, method, path, body, signal)
}

/** Map an error to a friendly, actionable message. */
export function friendlyNotionError(error: unknown): string {
  if (error instanceof NotionError) {
    const message = error.message || 'unknown error'
    switch (error.status) {
      case 401:
        return `Notion token is invalid or was revoked (401): ${message}`
      case 404:
        return `Notion resource not found (404): ${message}. Check that the page or database is shared with this integration and that the id is correct. If the id is a database, use notion_query_database or notion_get_database instead of notion_read_page.`
      case 400:
        return `Notion rejected the request parameters (400 ${error.code ?? ''}): ${message}`
      case 409:
        return `Notion conflict (409): ${message}`
      case 429:
        return `Notion rate limit reached (429): ${message}. Wait a few seconds before retrying; Notion allows about 3 requests per second.`
      default:
        return `Notion API error [${error.status ?? '?'}]: ${message}`
    }
  }
  return error instanceof Error ? error.message : String(error)
}

/** Notion caps children per write request at 100. */
export const MAX_CHILDREN = 100

/** How many blocks a page read returns before it stops. */
export const BLOCK_CAP = 200

/** Runs one Notion REST call; injectable so tests never touch the network. */
export type NotionCaller = (method: string, path: string, body?: unknown) => Promise<any>

/**
 * Accept a page id, a dashed UUID, or a full page URL; normalize to dashed UUID
 * form. Notion page URLs end with the bare id after a title slug, so the
 * trailing 32-hex run identifies the page.
 */
export function normalizeId(raw: string): string {
  let s = String(raw ?? '').trim()
  if (s.includes('/')) {
    s = (s.split('/').pop() ?? '').split('?')[0].split('#')[0]
  }
  const match = /([0-9a-fA-F]{32})$/.exec(s.replace(/-/g, ''))
  if (match === null) return s
  const id = match[1]!
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`
}

/** Join a rich_text array into plain text. */
export function plainText(rich: unknown): string {
  if (!Array.isArray(rich)) return ''
  let out = ''
  for (const r of rich) {
    if (r !== null && typeof r === 'object' && typeof (r as any).plain_text === 'string') {
      out += (r as any).plain_text
    }
  }
  return out
}

/** Simplify one property value to a scalar the model can read. */
export function propValue(p: any): unknown {
  if (p === null || p === undefined) return null
  switch (p.type) {
    case 'title': return plainText(p.title)
    case 'rich_text': return plainText(p.rich_text)
    case 'number': return p.number
    case 'select': return p.select ? p.select.name : null
    case 'status': return p.status ? p.status.name : null
    case 'multi_select': return (p.multi_select ?? []).map((s: any) => s.name)
    case 'date': return p.date ? (p.date.start + (p.date.end ? ` → ${p.date.end}` : '')) : null
    case 'checkbox': return p.checkbox
    case 'url': return p.url
    case 'email': return p.email
    case 'phone_number': return p.phone_number
    case 'people': return (p.people ?? []).map((u: any) => u.name ?? u.id)
    case 'relation': return (p.relation ?? []).map((r: any) => r.id)
    case 'formula': return p.formula ? p.formula[p.formula.type] : null
    case 'rollup': return p.rollup
      ? (p.rollup.type === 'number' ? p.rollup.number : (p.rollup.array ?? []).map(propValue))
      : null
    case 'created_by': return p.created_by ? p.created_by.name : null
    case 'last_edited_by': return p.last_edited_by ? p.last_edited_by.name : null
    case 'created_time': return p.created_time
    case 'last_edited_time': return p.last_edited_time
    case 'files': return (p.files ?? []).map((f: any) => ({ name: f.name, url: f.file?.url ?? f.external?.url ?? null }))
    case 'unique_id': return p.unique_id ? `${p.unique_id.prefix ? `${p.unique_id.prefix}-` : ''}${p.unique_id.number}` : null
    case 'verification': return p.verification ? p.verification.state : null
    default: return `unsupported property type: ${p.type}`
  }
}

/** Render a page/database property map as plain key → simplified value. */
export function simplifyProperties(props: any): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (props !== null && typeof props === 'object') {
    for (const key of Object.keys(props)) out[key] = propValue(props[key])
  }
  return out
}

/** Related-page lookups one read or query may make, so a single call cannot flood Notion. */
export const RELATION_LOOKUP_CAP = 25

/** Title of a page object, from its title property whatever it is named. */
function titleOf(page: any): string {
  const titleProp = Object.values(page?.properties ?? {}).find((p: any) => p?.type === 'title')
  return titleProp ? plainText((titleProp as any).title) : ''
}

/**
 * Simplified properties, with each relation entry carrying its related page's title while `budget` lasts. A lookup that
 * fails keeps the bare id.
 */
export async function resolveProperties(
  props: any,
  call: NotionCaller = notionCall,
  budget = { left: RELATION_LOOKUP_CAP },
): Promise<Record<string, unknown>> {
  const out = simplifyProperties(props)
  for (const [key, raw] of Object.entries(props ?? {})) {
    const prop = raw as any
    if (prop?.type !== 'relation') continue
    const entries: Record<string, unknown>[] = []
    for (const rel of prop.relation ?? []) {
      const entry: Record<string, unknown> = { id: rel.id }
      if (budget.left > 0) {
        budget.left -= 1
        try {
          entry.title = titleOf(await call('GET', `/v1/pages/${encodeURIComponent(normalizeId(rel.id))}`))
        } catch {
          // keep the bare id
        }
      }
      entries.push(entry)
    }
    out[key] = entries
  }
  return out
}

/** Compact one /v1/search result. */
export function trimSearchResult(r: any): Record<string, unknown> {
  let title = ''
  if (r.object === 'database') title = plainText(r.title)
  else {
    const titleProp = Object.values(r.properties ?? {}).find((p: any) => p?.type === 'title')
    title = titleProp ? plainText((titleProp as any).title) : ''
  }
  return {
    id: r.id,
    type: r.object,
    title: title || r.id,
    url: r.url ?? null,
    edited: r.last_edited_time ?? null,
    databaseId: (r.parent && r.parent.database_id) ?? null,
  }
}

/** Extract the plain text of one block. */
export function blockText(b: any): string {
  const t = b.type
  if (t === 'child_page') return b.child_page ? b.child_page.title : ''
  if (t === 'child_database') return b.child_database ? b.child_database.title : ''
  if (t === 'divider') return '---'
  if (t === 'table_row') return (b.table_row.cells ?? []).map((c: any) => plainText(c)).join(' | ')
  if (t === 'equation') return b.equation ? b.equation.expression : ''
  if (t === 'synced_block') return ''
  const inner = b[t]
  if (inner !== null && inner !== undefined && Array.isArray(inner.rich_text)) return plainText(inner.rich_text)
  if (inner !== null && inner !== undefined && typeof inner.url === 'string') {
    const caption = plainText(inner.caption ?? [])
    return inner.url + (caption.length > 0 ? ` ${caption}` : '')
  }
  return ''
}

/** Block types whose children are worth recursing into. */
const NESTED_TYPES: Record<string, true> = {
  toggle: true,
  bulleted_list_item: true,
  numbered_list_item: true,
  to_do: true,
  quote: true,
  callout: true,
  paragraph: true,
  heading_1: true,
  heading_2: true,
  heading_3: true,
  column_list: true,
  column: true,
  synced_block: true,
  template: true,
  table: true,
}

/** hrefs inside a block's rich text; plain text drops them. */
export function blockLinks(b: any): string[] {
  const inner = b[b.type]
  const rich = Array.isArray(inner?.rich_text) ? inner.rich_text : []
  return rich.map((r: any) => r?.href).filter((href: unknown): href is string => typeof href === 'string')
}

/** Walk every page of one block's children, calling `visit` per block until it returns false. */
async function eachChild(blockId: string, call: NotionCaller, visit: (block: any) => Promise<boolean>): Promise<void> {
  let cursor: string | null = null
  for (;;) {
    let path = `/v1/blocks/${encodeURIComponent(normalizeId(blockId))}/children?page_size=100`
    if (cursor !== null) path += `&start_cursor=${encodeURIComponent(cursor)}`
    const res = await call('GET', path)
    for (const b of res.results ?? []) {
      if (!(await visit(b))) return
    }
    if (res.has_more !== true || typeof res.next_cursor !== 'string') return
    cursor = res.next_cursor
  }
}

/** One block as the agent reads it, with its nested children read up to `budget` blocks. */
async function blockItem(
  b: any,
  depth: number,
  budget: number,
  call: NotionCaller,
): Promise<{ item: any; childrenCut: boolean }> {
  const item: any = { id: b.id, type: b.type, text: blockText(b) }
  const links = blockLinks(b)
  if (links.length > 0) item.links = links
  let childrenCut = false
  if (depth > 0 && b.has_children === true && NESTED_TYPES[b.type] === true) {
    if (budget <= 0) {
      item.childrenTruncated = true
      childrenCut = true
    } else {
      try {
        const kids = await fetchBlocksRecursive(b.id, depth - 1, budget, call)
        if (kids.items.length > 0) item.children = kids.items
        if (kids.truncated) {
          item.childrenTruncated = true
          childrenCut = true
        }
      } catch (error) {
        item.childrenError = friendlyNotionError(error)
      }
    }
  }
  return { item, childrenCut }
}

/** Fetch a block's children recursively (paginated, bounded by `cap`). */
export async function fetchBlocksRecursive(
  blockId: string,
  depth: number,
  cap: number,
  call: NotionCaller = notionCall,
): Promise<{ items: any[]; truncated: boolean }> {
  const out: any[] = []
  let truncated = false
  await eachChild(blockId, call, async (b) => {
    if (out.length >= cap) {
      truncated = true
      return false
    }
    const { item, childrenCut } = await blockItem(b, depth, cap - out.length - 1, call)
    out.push(item)
    if (childrenCut) truncated = true
    return true
  })
  return { items: out, truncated }
}

/** Top-level blocks of a page, up to `cap`; `afterBlockId` resumes after a block from an earlier read. */
async function readTopLevel(
  pageId: string,
  depth: number,
  cap: number,
  call: NotionCaller,
  afterBlockId?: string,
): Promise<{ items: any[]; truncated: boolean; nextAfterBlockId?: string }> {
  const out: any[] = []
  let skipping = afterBlockId !== undefined
  let cut: { truncated: boolean; nextAfterBlockId?: string } = { truncated: false }
  await eachChild(pageId, call, async (b) => {
    if (skipping) {
      if (b.id === afterBlockId) skipping = false
      return true
    }
    const last = out.length > 0 ? out[out.length - 1].id : undefined
    if (out.length >= cap) {
      cut = { truncated: true, nextAfterBlockId: last }
      return false
    }
    const { item, childrenCut } = await blockItem(b, depth, cap - out.length - 1, call)
    if (childrenCut && out.length > 0) {
      cut = { truncated: true, nextAfterBlockId: last }
      return false
    }
    out.push(item)
    if (childrenCut) {
      cut = { truncated: true, nextAfterBlockId: item.id }
      return false
    }
    return true
  })
  if (afterBlockId !== undefined && skipping) {
    throw new NotionError(`afterBlockId ${afterBlockId} is not a top-level block of this page. Use the nextAfterBlockId from the previous read.`)
  }
  return { items: out, ...cut }
}

/**
 * Read one page: metadata + simplified properties + the content blocks only when `includeChildren` is true.
 *
 * Properties are the cheap half and answer most questions, so the body is off unless a caller asks for it.
 */
export async function readPage(
  pageIdRaw: string,
  includeChildren = false,
  depth: number,
  call: NotionCaller = notionCall,
  afterBlockId?: string,
): Promise<any> {
  const pageId = normalizeId(pageIdRaw)
  const page = await call('GET', `/v1/pages/${encodeURIComponent(pageId)}`)
  // A page-parented page names its title property "title"; a database row can
  // name it anything, so find the property by type instead of by key.
  const titleProp = Object.values(page.properties ?? {}).find((p: any) => p?.type === 'title')
  const result: any = {
    id: page.id,
    url: page.url ?? null,
    title: titleProp ? plainText((titleProp as any).title) : '',
    properties: await resolveProperties(page.properties, call),
  }
  if (includeChildren) {
    const { items, truncated, nextAfterBlockId } = await readTopLevel(pageId, depth, BLOCK_CAP, call, afterBlockId)
    result.blocks = items
    if (truncated) {
      result.truncated = true
      if (nextAfterBlockId !== undefined) result.nextAfterBlockId = nextAfterBlockId
    }
  }
  return { ok: true, page: result }
}

/** Create a page, appending any children beyond the API limit afterwards. */
export async function createPage(
  parent: { type: string; id: string },
  properties: unknown,
  children: any[],
  call: NotionCaller = notionCall,
): Promise<any> {
  const body: any = {
    parent: parent.type === 'database'
      ? { database_id: normalizeId(parent.id) }
      : { page_id: normalizeId(parent.id) },
    properties: properties ?? {},
  }
  const head = children.slice(0, MAX_CHILDREN)
  if (head.length > 0) body.children = head
  const res = await call('POST', '/v1/pages', body)
  const rest = children.slice(MAX_CHILDREN)
  if (rest.length > 0) {
    try {
      await appendBlocks(res.id, rest, undefined, call)
    } catch (error) {
      throw new NotionError(
        `The page was created (id ${res.id}, ${res.url}), but adding its content failed: ${friendlyNotionError(error)}. Do not create it again; append the remaining content to that page instead.`,
      )
    }
  }
  return { ok: true, id: res.id, url: res.url }
}

/** Append blocks in API-sized batches; order is preserved across batches. */
export async function appendBlocks(
  blockId: string,
  children: any[],
  after: string | undefined,
  call: NotionCaller = notionCall,
): Promise<any> {
  const inserted: string[] = []
  for (let i = 0; i < children.length; i += MAX_CHILDREN) {
    const batch = children.slice(i, i + MAX_CHILDREN)
    const body: any = { children: batch }
    // `after` only positions the first batch; later batches continue at the end.
    if (i === 0 && after !== undefined) body.after = normalizeId(after)
    let res: any
    try {
      res = await call('PATCH', `/v1/blocks/${encodeURIComponent(normalizeId(blockId))}/children`, body)
    } catch (error) {
      if (inserted.length === 0) throw error
      throw new NotionError(
        `${inserted.length} of ${children.length} blocks were appended to ${normalizeId(blockId)} before this error: ${friendlyNotionError(error)}. Do not append them again; read the page to see what is there, then append only the rest.`,
      )
    }
    // With `after`, Notion echoes the trailing sibling after the created blocks.
    for (const b of (res.results ?? []).slice(0, batch.length)) inserted.push(b.id)
  }
  return { ok: true, inserted }
}

/** Search pages and databases by title, one page of results at a time. */
export async function searchWorkspace(args: any, call: NotionCaller = notionCall): Promise<any> {
  const body: any = { page_size: Math.min(Math.max(args.limit ?? 10, 1), 50) }
  if (args.query !== undefined && args.query !== '') body.query = args.query
  if (args.objectType !== undefined) body.filter = { value: args.objectType, property: 'object' }
  if (args.startCursor !== undefined) body.start_cursor = args.startCursor
  const res = await call('POST', '/v1/search', body)
  const hasMore = res.has_more === true && typeof res.next_cursor === 'string'
  return {
    ok: true,
    count: (res.results ?? []).length,
    hasMore,
    nextCursor: hasMore ? res.next_cursor : null,
    results: (res.results ?? []).map(trimSearchResult),
  }
}

/** Query a database with an optional native filter/sorts, paginated (100 rows per page by default). */
export async function queryDatabase(args: any, call: NotionCaller = notionCall): Promise<any> {
  const body: any = { page_size: Math.min(Math.max(args.pageSize ?? 100, 1), 100) }
  if (args.filter !== undefined) body.filter = args.filter
  if (args.sorts !== undefined) body.sorts = args.sorts
  if (args.startCursor !== undefined) body.start_cursor = args.startCursor
  const res = await call(
    'POST',
    `/v1/databases/${encodeURIComponent(normalizeId(args.databaseId))}/query`,
    body,
  )
  const budget = { left: RELATION_LOOKUP_CAP }
  const results: Record<string, unknown>[] = []
  for (const r of res.results ?? []) {
    results.push({ id: r.id, url: r.url ?? null, properties: await resolveProperties(r.properties, call, budget) })
  }
  return {
    ok: true,
    count: results.length,
    hasMore: res.has_more === true,
    nextCursor: res.has_more === true ? res.next_cursor : null,
    results,
  }
}
