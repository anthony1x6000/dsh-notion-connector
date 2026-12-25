/**
 * Notion REST client + response trimmers for the dsh-notion plugin.
 *
 * Token storage: ~/.dsh/notion.json (0600), same convention as dsh-ssh's
 * host store. All API calls go through the Node 22+ global fetch — no shell,
 * no curl. Errors are normalized into NotionError with the API status/code so
 * callers can render friendly, actionable Chinese messages.
 */

import { setTimeout } from 'node:timers/promises'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'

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
 * Parse JSON text, correcting only the run of closing brackets that ends it: a long block array is often one bracket
 * short or over there, and the right closers follow from what is still open.
 */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    const body = text.replace(/[\]}\s]+$/, '')
    const open: string[] = []
    let inString = false
    for (let i = 0; i < body.length; i++) {
      const ch = body[i]!
      if (inString) {
        if (ch === '\\') i++
        else if (ch === '"') inString = false
      } else if (ch === '"') inString = true
      else if (ch === '{') open.push('}')
      else if (ch === '[') open.push(']')
      else if ((ch === '}' || ch === ']') && open.pop() !== ch) throw error
    }
    if (inString || body === text) throw error
    try {
      return JSON.parse(body + open.reverse().join(''))
    } catch {
      throw error
    }
  }
}

/** Where a JSON.parse failure is, with the text around it. */
function jsonErrorPlace(text: string, error: unknown): string {
  const at = Number(/position (\d+)/.exec(String(error))?.[1] ?? Number.NaN)
  if (Number.isNaN(at)) return ': the text ends too early'
  return ` at character ${at + 1}, near ${text.slice(Math.max(0, at - 40), at + 20)}`
}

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
      parsed = parseJson(text)
    } catch (error) {
      const example = kind === 'array'
        ? '[{"type":"paragraph","paragraph":{"rich_text":[{"text":{"content":"Hi"}}]}}]'
        : '{"Name":{"title":[{"text":{"content":"Title"}}]}}'
      throw new NotionError(
        `${name} is not valid JSON${jsonErrorPlace(text, error)}. Fix that spot and send it again as JSON text in a string, for example ${example}.`,
      )
    }
  }

  if (kind === 'array') {
    if (!Array.isArray(parsed)) {
      throw new NotionError(`${name} must be a JSON array, not ${describeValue(parsed)}.`)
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
    if (typeof raw === 'string') return finishBlock({ paragraph: { rich_text: raw } }, 'paragraph')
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
export function splitContent(content: string): string[] {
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
  return value.flatMap((item) => {
    const run = typeof item === 'string' ? { text: { content: item } } : item
    const content = run?.text?.content
    if (typeof content !== 'string' || content.length <= RICH_TEXT_LIMIT) return [run]
    return splitContent(content).map((piece) => ({ ...run, text: { ...run.text, content: piece } }))
  })
}

/** Attach the object/type envelope and normalize the payload's rich_text. */
function finishBlock(block: Record<string, unknown>, type: string): Record<string, unknown> {
  const out: Record<string, unknown> = { ...block, object: 'block', type }
  const payload = block[type]
  if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
    const normalized: Record<string, unknown> = { ...payload }
    if ('rich_text' in normalized) normalized.rich_text = normalizeRichText(normalized.rich_text)
    if ('caption' in normalized) normalized.caption = normalizeRichText(normalized.caption)
    out[type] = normalized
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

const RATE_LIMIT_ATTEMPTS = 5
const NETWORK_RETRY_ATTEMPTS = 3

/** Only retry transport failures for reads/queries so writes cannot duplicate. */
function isIdempotentRequest(method: string, path: string): boolean {
  if (method === 'GET' || method === 'HEAD') return true
  return method === 'POST' && (path === '/v1/search' || /^\/v1\/databases\/[^/]+\/query$/.test(path))
}

const NEVER_CONNECTED = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
])

/** Whether a fetch failed before it had a connection, so Notion cannot have seen the request. */
function neverConnected(error: unknown): boolean {
  const cause = (error as any)?.cause
  const causes: any[] = Array.isArray(cause?.errors) && cause.errors.length > 0 ? cause.errors : [cause]
  return causes.every((c) => NEVER_CONNECTED.has(c?.code) || c?.syscall === 'connect')
}

/** A transport failure in words: its cause, and whether a write may have landed. */
function networkError(error: unknown, method: string, path: string): NotionError {
  const cause = (error as any)?.cause
  const code = cause?.code ?? cause?.errors?.[0]?.code ?? cause?.message
  const outcome = isIdempotentRequest(method, path) || neverConnected(error)
    ? 'Nothing was changed; try again later, and tell the user if it keeps failing.'
    : 'The write may have been applied: read the target before sending it again.'
  return new NotionError(`Could not reach Notion: ${error instanceof Error ? error.message : String(error)}${code ? ` (${code})` : ''}. ${outcome}`)
}

/** Wait what Notion asks for, else back off exponentially with jitter. A 429 was not applied, so writes retry too. */
function backoff(retryAfter: string | null, attempt: number, signal?: AbortSignal): Promise<void> {
  const seconds = retryAfter === null ? 2 ** (attempt - 1) * (0.5 + Math.random()) : Number(retryAfter)
  return setTimeout(Math.min(seconds || 0, 30) * 1000, undefined, { signal })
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
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Notion-Version': NOTION_VERSION,
  }
  let payload: FormData | string | undefined
  if (body instanceof FormData) {
    // fetch sets the multipart boundary itself; an explicit Content-Type would drop it.
    payload = body
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  let response: Response
  let networkAttempt = 0
  for (let attempt = 1; ; attempt++) {
    try {
      response = await fetch(NOTION_API + path, { method, signal, headers, body: payload })
    } catch (error) {
      networkAttempt += 1
      if (signal?.aborted) throw error
      const safe = isIdempotentRequest(method, path) || neverConnected(error)
      if (!safe || networkAttempt >= NETWORK_RETRY_ATTEMPTS) throw networkError(error, method, path)
      await backoff(null, networkAttempt, signal)
      attempt -= 1
      continue
    }
    if (response.status !== 429 || attempt === RATE_LIMIT_ATTEMPTS) break
    await backoff(response.headers.get('retry-after'), attempt, signal)
  }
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
    let message = data !== null && typeof data.message === 'string' ? data.message : `HTTP ${response.status}`
    if (/should be a valid uuid/.test(message)) {
      message += ' A Notion id has 32 hex characters: copy the whole id from notion_search or the page URL.'
    }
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
  const match = /([0-9a-fA-F]{32})$/.exec(s.replace(/[\s-]+/g, ''))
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

/** Cache resolved relation titles per caller to avoid repeated GETs and 429s. */
const RELATION_TITLE_TTL_MS = 5 * 60_000
const RELATION_TITLE_CACHE_MAX = 500
const relationTitleCaches = new WeakMap<NotionCaller, Map<string, { at: number; title: string }>>()

function titleCacheFor(call: NotionCaller): Map<string, { at: number; title: string }> {
  let cache = relationTitleCaches.get(call)
  if (cache === undefined) {
    cache = new Map()
    relationTitleCaches.set(call, cache)
  }
  return cache
}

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
  const cache = titleCacheFor(call)
  const now = Date.now()
  for (const [key, raw] of Object.entries(props ?? {})) {
    const prop = raw as any
    if (prop?.type !== 'relation') continue
    const entries: Record<string, unknown>[] = []
    for (const rel of prop.relation ?? []) {
      const entry: Record<string, unknown> = { id: rel.id }
      const id = normalizeId(rel.id)
      const hit = cache.get(id)
      if (hit !== undefined && now - hit.at < RELATION_TITLE_TTL_MS) {
        entry.title = hit.title
      } else if (budget.left > 0) {
        budget.left -= 1
        try {
          const title = titleOf(await call('GET', `/v1/pages/${encodeURIComponent(id)}`))
          if (cache.size >= RELATION_TITLE_CACHE_MAX) {
            const oldest = cache.keys().next().value
            if (oldest !== undefined) cache.delete(oldest)
          }
          cache.set(id, { at: now, title })
          entry.title = title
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
  const page = await call('GET', `/v1/pages/${encodeURIComponent(pageId)}`).catch((error) => {
    if (!/is a database, not a page/.test(String(error?.message))) throw error
    throw new NotionError(`${pageId} is a database, not a page. Call notion_get_database for its properties or notion_query_database for its rows.`)
  })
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

/**
 * Update one existing block in place. Notion takes only the type-keyed payload, so the read-only block envelope
 * (`object`, `id`, `type`, `children`, `has_children`) is stripped before the PATCH.
 */
export async function updateBlock(
  blockId: string,
  block: Record<string, unknown>,
  call: NotionCaller = notionCall,
): Promise<any> {
  const normalized = notionBlocks([block], 'block')[0] as Record<string, unknown>
  const type = normalized.type as string
  const body = { [type]: normalized[type] }
  const res = await call('PATCH', `/v1/blocks/${encodeURIComponent(normalizeId(blockId))}`, body)
  return { ok: true, id: res.id, type: res.type, text: blockText(res) }
}

/** Move one block to the Notion trash. */
export async function deleteBlock(blockId: string, call: NotionCaller = notionCall): Promise<any> {
  const res = await call('DELETE', `/v1/blocks/${encodeURIComponent(normalizeId(blockId))}`)
  return { ok: true, id: res.id, archived: res.archived === true || res.in_trash === true }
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

/** Media block types a Notion file upload can be attached as. */
export type MediaBlockType = 'image' | 'video' | 'audio' | 'pdf' | 'file'

/** Notion's single-part File Upload limit (files above it need multi-part mode). */
export const SINGLE_PART_MAX_BYTES = 20 * 1024 * 1024

/** Chunk size for multi-part uploads; Notion wants 5-20 MB parts, the last one may be smaller. */
export const MULTIPART_PART_BYTES = 10 * 1024 * 1024

/** File extensions accepted by Notion's File Upload API, mapped to their MIME types. */
const CONTENT_TYPES: Record<string, string> = {
  // Audio
  aac: 'audio/aac', adts: 'audio/aac', mid: 'audio/midi', midi: 'audio/midi', mp3: 'audio/mpeg', mpga: 'audio/mpeg',
  m4a: 'audio/mp4', m4b: 'audio/mp4', mp4: 'video/mp4', oga: 'audio/ogg', ogg: 'audio/ogg', opus: 'audio/opus',
  wav: 'audio/wav', wma: 'audio/x-ms-wma', weba: 'audio/webm', flac: 'audio/x-flac',
  // Documents
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', json: 'application/json', js: 'application/javascript',
  ts: 'application/typescript', tsx: 'application/typescript', py: 'text/x-python', doc: 'application/msword',
  dot: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  dotx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.template', xls: 'application/vnd.ms-excel',
  xlt: 'application/vnd.ms-excel', xla: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xltx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.template', ppt: 'application/vnd.ms-powerpoint',
  pot: 'application/vnd.ms-powerpoint', pps: 'application/vnd.ms-powerpoint', ppa: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  potx: 'application/vnd.openxmlformats-officedocument.presentationml.template', rtf: 'application/rtf',
  md: 'text/markdown', markdown: 'text/markdown', html: 'text/html', htm: 'text/html',
  epub: 'application/epub+zip', xml: 'text/xml', css: 'text/css', odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet', odp: 'application/vnd.oasis.opendocument.presentation',
  ics: 'text/calendar', yaml: 'text/yaml', yml: 'text/yaml', tsv: 'text/tab-separated-values', zip: 'application/zip',
  gz: 'application/gzip', gzip: 'application/gzip', tar: 'application/x-tar', '7z': 'application/x-7z-compressed',
  bz2: 'application/x-bzip2', rar: 'application/vnd.rar',
  // Image
  gif: 'image/gif', heic: 'image/heic', jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png',
  svg: 'image/svg+xml', tif: 'image/tiff', tiff: 'image/tiff', webp: 'image/webp', ico: 'image/vnd.microsoft.icon',
  bmp: 'image/bmp', avif: 'image/avif', apng: 'image/apng',
  // Video
  amv: 'video/x-amv', asf: 'video/x-ms-asf', wmv: 'video/x-ms-asf', avi: 'video/x-msvideo', f4v: 'video/x-f4v',
  flv: 'video/x-flv', m4v: 'video/mp4', webm: 'video/webm',
  mov: 'video/quicktime', qt: 'video/quicktime', mpeg: 'video/mpeg', ogv: 'video/ogg', '3gp': 'video/3gpp',
  '3g2': 'video/3gpp2',
  // CAD and 3D
  dwg: 'image/vnd.dwg', dxf: 'image/vnd.dxf', dwf: 'model/vnd.dwf',
  rvt: 'application/vnd.autodesk.revit', rfa: 'application/vnd.autodesk.revit', fbx: 'application/vnd.autodesk.fbx',
  '3dm': 'application/vnd.mcneel.3dm', step: 'model/step', stp: 'model/step', iges: 'model/iges', igs: 'model/iges',
  stl: 'model/stl', obj: 'model/obj', '3mf': 'model/3mf', gltf: 'model/gltf+json', glb: 'model/gltf-binary',
  dae: 'model/vnd.collada+xml', usdz: 'model/vnd.usdz+zip',
}

/** MIME type for an upload: explicit value, else by filename extension, else Notion's generic fallback. */
export function contentTypeFor(filename: string, explicit?: string): string {
  const override = explicit?.trim()
  if (override !== undefined && override !== '') return override
  const base = filename.split(/[\\/]/).pop() ?? filename
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return 'application/octet-stream'
  return CONTENT_TYPES[base.slice(dot + 1).toLowerCase()] ?? 'application/octet-stream'
}

const MEDIA_BLOCK_TYPES = new Set<MediaBlockType>(['image', 'video', 'audio', 'pdf', 'file'])

/** Block type for an uploaded file: explicit override, else from the MIME type. */
export function mediaBlockTypeFor(contentType: string, filename: string, override?: string): MediaBlockType {
  if (override !== undefined && override !== '') {
    if (!MEDIA_BLOCK_TYPES.has(override as MediaBlockType)) {
      throw new NotionError(`blockType must be one of image, video, audio, pdf, file, not "${override}".`)
    }
    return override as MediaBlockType
  }
  const type = contentType.toLowerCase() === 'application/octet-stream'
    ? contentTypeFor(filename).toLowerCase()
    : contentType.toLowerCase()
  const extension = filename.toLowerCase().split('.').pop() ?? ''
  if (type.startsWith('image/')) return 'image'
  if (type.startsWith('video/') || extension === 'mkv' || extension === 'gifv') return 'video'
  if (type.startsWith('audio/')) return 'audio'
  if (type === 'application/pdf' || filename.toLowerCase().endsWith('.pdf')) return 'pdf'
  return 'file'
}

/** Options shared by byte and file-path uploads. */
export interface UploadOptions {
  /** Name shown in Notion; defaults to the local file's basename. */
  filename?: string
  /** MIME type; inferred from the filename when omitted. */
  contentType?: string
  /** Page or block id/URL to append the uploaded file block to; upload only when omitted. */
  blockId?: string
  /** Override the inferred media block type. */
  blockType?: string
  /** Caption for the appended media block. */
  caption?: string
  /** Internal thresholds, mainly for tests. */
  limits?: { singlePartMaxBytes?: number; partSizeBytes?: number }
}

/** Input to upload already-read bytes. */
export interface UploadBytesInput extends UploadOptions {
  data: Uint8Array
  filename: string
}

/** Successful upload result, with attachment details or null when no target was given. */
export type UploadResult = {
  ok: true
  fileUploadId: string
  filename: string
  contentType: string
  size: number
  status: string
  attached: { blockId: string | null; blockType: MediaBlockType; targetId: string } | null
}

/** Build the multipart body Notion expects for one file or file part. */
function uploadForm(filename: string, contentType: string, bytes: Uint8Array, partNumber?: number): FormData {
  const form = new FormData()
  // Cast: BlobPart's typed-array generic predates the generic Uint8Array signature used in TS 5.7.
  form.append('file', new Blob([bytes as unknown as BlobPart], { type: contentType }), filename)
  if (partNumber !== undefined) form.append('part_number', String(partNumber))
  return form
}

/** Upload bytes through Notion's File Upload API, optionally appending the file to a page or block. */
export async function uploadBytes(input: UploadBytesInput, call: NotionCaller = notionCall): Promise<UploadResult> {
  const filename = input.filename.trim()
  if (filename === '') throw new NotionError('filename must not be empty.')
  const contentType = contentTypeFor(filename, input.contentType)
  const data = input.data
  if (data.byteLength === 0) throw new NotionError(`Cannot upload ${filename}: the file is empty.`)
  const singlePartMax = input.limits?.singlePartMaxBytes ?? SINGLE_PART_MAX_BYTES
  const partSize = input.limits?.partSizeBytes ?? MULTIPART_PART_BYTES
  if (partSize <= 0) throw new NotionError('partSizeBytes must be positive.')
  const attachTargetId = input.blockId !== undefined && input.blockId.trim() !== ''
    ? normalizeId(input.blockId)
    : undefined
  if (attachTargetId !== undefined) {
    let target: any
    try {
      target = await call('GET', `/v1/blocks/${encodeURIComponent(attachTargetId)}`)
    } catch {
      target = undefined
    }
    if (target?.archived === true || target?.in_trash === true) {
      throw new NotionError(
        `Cannot attach ${filename} to ${attachTargetId}: target block is archived or in the trash. Restore it or choose an active block/page before uploading.`,
      )
    }
  }
  const multiPart = data.byteLength > singlePartMax
  const partCount = multiPart ? Math.ceil(data.byteLength / partSize) : 0

  const created = await call('POST', '/v1/file_uploads', multiPart
    ? { mode: 'multi_part', filename, content_type: contentType, number_of_parts: partCount }
    : { mode: 'single_part', filename, content_type: contentType })
  const id = created?.id
  if (typeof id !== 'string' || id === '') throw new NotionError('Notion did not return a file upload id.')
  const uploadPath = `/v1/file_uploads/${encodeURIComponent(id)}`

  let final: any
  if (!multiPart) {
    final = await call('POST', `${uploadPath}/send`, uploadForm(filename, contentType, data))
  } else {
    for (let i = 0; i < partCount; i += 1) {
      const start = i * partSize
      const chunk = data.subarray(start, Math.min(start + partSize, data.byteLength))
      final = await call('POST', `${uploadPath}/send`, uploadForm(filename, contentType, chunk, i + 1))
    }
    final = await call('POST', `${uploadPath}/complete`, {})
  }
  const status = typeof final?.status === 'string' ? final.status : 'uploaded'
  if (status !== 'uploaded') {
    throw new NotionError(`Notion file upload ${id} did not finish: status is "${status}".`)
  }

  const result: UploadResult = {
    ok: true,
    fileUploadId: id,
    filename: typeof final?.filename === 'string' && final.filename !== '' ? final.filename : filename,
    contentType: typeof final?.content_type === 'string' && final.content_type !== '' ? final.content_type : contentType,
    size: data.byteLength,
    status,
    attached: null,
  }

  if (input.blockId !== undefined && input.blockId.trim() !== '') {
    const targetId = normalizeId(input.blockId)
    const blockType = mediaBlockTypeFor(contentType, filename, input.blockType)
    const payload: Record<string, unknown> = { type: 'file_upload', file_upload: { id } }
    if (input.caption !== undefined && input.caption !== '') {
      payload.caption = [{ type: 'text', text: { content: input.caption } }]
    }
    const block = { object: 'block', type: blockType, [blockType]: payload }
    try {
      const appended = await appendBlocks(input.blockId, [block], undefined, call)
      const blockId = Array.isArray(appended.inserted) && typeof appended.inserted[0] === 'string'
        ? appended.inserted[0] as string
        : null
      result.attached = { blockId, blockType, targetId }
    } catch (error) {
      throw new NotionError(
        `Uploaded ${filename} as fileUploadId ${id}, but attaching it to ${targetId} failed: ${friendlyNotionError(error)}. Do not upload the file again; retry the attachment with notion_append_blocks using a ${blockType} block with {"type":"file_upload","file_upload":{"id":"${id}"}}.`,
      )
    }
  }
  return result
}

/** Absolute path of a file to upload; a missing relative one names the directory it was looked up in. */
export function resolveUploadPath(target: string, cwd: string): string {
  const path = isAbsolute(target) ? target : resolve(cwd, target)
  if (isAbsolute(target) || existsSync(path)) return path
  const worktrees = join(cwd, '.worktrees')
  const copies = existsSync(worktrees)
    ? readdirSync(worktrees).map((name) => resolve(worktrees, name, target)).filter((copy) => existsSync(copy))
    : []
  throw new NotionError(
    `Upload file not found: ${target} was looked up in the session directory ${cwd}, which does not follow cd. Send an absolute path${copies.length > 0 ? `, for example ${copies.slice(0, 3).join(' or ')}` : ''}.`,
  )
}

/** Read a local file and upload it through Notion's File Upload API. */
export async function uploadLocalFile(
  filePath: string,
  options: UploadOptions = {},
  call: NotionCaller = notionCall,
): Promise<UploadResult> {
  let info
  try {
    info = await stat(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new NotionError(`Upload file not found: ${filePath}`)
    }
    throw new NotionError(`Cannot read upload file ${filePath}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (info.isDirectory()) throw new NotionError(`Upload path is a directory, not a file: ${filePath}`)
  if (!info.isFile()) throw new NotionError(`Upload path is not a regular file: ${filePath}`)
  let data: Buffer
  try {
    data = await readFile(filePath)
  } catch (error) {
    throw new NotionError(`Cannot read upload file ${filePath}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const filename = options.filename?.trim() || basename(filePath)
  return uploadBytes({ ...options, data, filename }, call)
}
