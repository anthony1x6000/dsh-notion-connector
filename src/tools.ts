/**
 * Agent tools for dsh-notion: search, read page, query database, create /
 * update pages, append blocks, upload files. Every tool talks to the same
 * Notion REST API and config store the settings page manages, so a token
 * saved in the GUI is immediately usable by any agent (and vice versa).
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { isAbsolute, resolve } from 'node:path'
import {
  NotionError,
  appendBlocks,
  createPage,
  friendlyNotionError,
  JSON_TEXT_PARAM,
  jsonArg,
  notionBlocks,
  notionCall,
  normalizeId,
  queryDatabase,
  readPage,
  searchWorkspace,
  simplifyProperties,
  uploadLocalFile,
} from './notion.ts'
import { describeDatabase, normalizeForDatabase, normalizePageProperties } from './schema.ts'

/** One text content block (the only render shape these tools emit). */
function text(value: string): ContentBlock[] {
  return [{ type: 'text', text: value }]
}

/** JSON render shared by every tool output. */
function renderJson(_args: unknown, value: unknown): ContentBlock[] {
  return text(JSON.stringify(value, null, 2))
}

/** The workspace search tool. */
export function notionSearchTool() {
  return defineTool({
    name: 'notion_search',
    description: 'Search pages and databases in the configured Notion workspace by title (not full text), shared with the integration. Returns each result id, type, title, URL and last-edited time, up to 50 per call; when hasMore is true, call again with nextCursor as startCursor. ' +
      'Triggers: Notion, search Notion, find in Notion.',
    parameters: {
      query: { type: 'string', description: 'Title keywords; omit to list what the workspace changed most recently' },
      objectType: { type: 'string', enum: ['page', 'database'], description: 'Return only this kind of object' },
      limit: { type: 'integer', description: 'Maximum results per call, default 10, max 50' },
      startCursor: { type: 'string', description: 'nextCursor from the previous result, to read the next page of results' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    timeoutMs: 60_000,
    async execute(args) {
      return searchWorkspace(args)
    },
  })
}

/** The page reader tool. */
export function notionReadPageTool() {
  return defineTool({
    name: 'notion_read_page',
    description: 'Read a Notion page title and properties; pass includeChildren: true to also read the content blocks. pageId accepts a page id (like 8ab3e1c2-xxxx-...) or a full page URL. ' +
      'Reads up to 200 top-level blocks; when truncated is true, call again with afterBlockId set to nextAfterBlockId to read the rest. A block flagged childrenTruncated has more nested content than was read. ' +
      'Triggers: read Notion page, view Notion content.',
    parameters: {
      pageId: { type: 'string', required: true, description: 'Page id or full page URL' },
      includeChildren: {
        type: 'boolean',
        description: 'Also fetch the content blocks (default false). Pass true only when the body text is needed; properties answer most questions.',
      },
      depth: { type: 'integer', description: 'Nested block recursion depth, default 2, max 3' },
      afterBlockId: { type: 'string', description: 'nextAfterBlockId from a truncated read: continue after that block' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    timeoutMs: 60_000,
    async execute(args) {
      const depth = args.depth === undefined ? 2 : Math.min(Math.max(args.depth, 0), 3)
      return readPage(String(args.pageId), args.includeChildren, depth, notionCall, args.afterBlockId)
    },
  })
}

/** The database schema tool: the property names and types a write must use. */
export function notionGetDatabaseTool() {
  return defineTool({
    name: 'notion_get_database',
    description: 'Read a Notion database schema: its property names, types and select/status options. Call it before writing rows, so property names and values match the database.' +
      'Triggers: Notion database schema, database properties.',
    parameters: {
      databaseId: { type: 'string', required: true, description: 'Database id or URL' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    timeoutMs: 60_000,
    async execute(args) {
      const db = await notionCall('GET', `/v1/databases/${normalizeId(args.databaseId)}`)
      return { ok: true, ...describeDatabase(db) }
    },
  })
}

/** The database query tool. */
export function notionQueryDatabaseTool() {
  return defineTool({
    name: 'notion_query_database',
    description: 'Query entries in a Notion database. filter and sorts use the native Notion structures (see https://developers.notion.com/reference/post-database-query). Returns up to 100 entries per call; when hasMore is true the database has more, so call again with nextCursor as startCursor before answering a count or a full list.' +
      'Triggers: query Notion database, database entries.',
    parameters: {
      databaseId: { type: 'string', required: true, description: 'Database id or URL' },
      filter: {
        ...JSON_TEXT_PARAM,
        description: 'JSON text in a string (not an inline object) encoding the native Notion filter, e.g. {"property":"Status","select":{"equals":"In progress"}}',
      },
      sorts: {
        ...JSON_TEXT_PARAM,
        description: 'JSON text in a string (not an inline array) encoding the native Notion sort array, e.g. [{"timestamp":"last_edited_time","direction":"descending"}]',
      },
      pageSize: { type: 'integer', description: 'Entries per call, default 100, max 100' },
      startCursor: { type: 'string', description: 'Paging cursor (nextCursor from the previous result)' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    timeoutMs: 60_000,
    async execute(args) {
      return queryDatabase({
        ...args,
        filter: jsonArg(args.filter, 'filter', 'object'),
        sorts: jsonArg<any[]>(args.sorts, 'sorts', 'array'),
      })
    },
  })
}

/** The page creation tool. */
export function notionCreatePageTool() {
  return defineTool({
    name: 'notion_create_page',
    description: 'Create a page in Notion. For a database parent, call notion_get_database first: property names must match the schema. For a database parent, plain values are converted by property type (string → title/rich_text/select/url/email, number, boolean, string array → multi_select, relation or people ids, "start → end" date range); native values like {"rich_text":[...]} also work. For a page parent, only title is set, and a plain string is converted. Formula, rollup and created/edited properties are read-only. children use the native block structures; a rich_text string is converted, and text over 2000 characters is split into runs.' +
      'Triggers: create Notion page, write to Notion, save to Notion.',
    parameters: {
      parentType: { type: 'string', enum: ['page', 'database'], required: true, description: 'Parent object type' },
      parentId: { type: 'string', required: true, description: 'Parent page or database id / URL' },
      properties: {
        ...JSON_TEXT_PARAM,
        description: 'JSON text in a string (not an inline object) encoding the page properties map, e.g. {"Name": "Title", "Status": "In progress"}',
      },
      children: {
        ...JSON_TEXT_PARAM,
        description: 'JSON text in a string (not an inline array) encoding the content block array of native Notion block objects, e.g. [{"type":"paragraph","paragraph":{"rich_text":[{"text":{"content":"Hi"}}]}}]',
      },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    timeoutMs: 60_000,
    async execute(args) {
      const plain = jsonArg<Record<string, unknown>>(args.properties, 'properties', 'object') ?? {}
      const properties = args.parentType === 'database'
        ? await normalizeForDatabase(args.parentId, plain)
        : normalizePageProperties(plain)
      return createPage(
        { type: args.parentType, id: args.parentId },
        properties,
        notionBlocks(jsonArg<any[]>(args.children, 'children', 'array') ?? [], 'children'),
      )
    },
  })
}

/** The page update tool. */
export function notionUpdatePageTool() {
  return defineTool({
    name: 'notion_update_page',
    description: 'Update a Notion page properties or archive state. properties use the native Notion structure.' +
      'Triggers: update Notion page, change Notion properties.',
    parameters: {
      pageId: { type: 'string', required: true, description: 'Page id / URL' },
      properties: {
        ...JSON_TEXT_PARAM,
        description: 'JSON text in a string (not an inline object) encoding the properties to update (native Notion structure)',
      },
      archived: { type: 'boolean', description: 'true archives the page, false restores it' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    timeoutMs: 60_000,
    async execute(args) {
      const body: any = {}
      const properties = jsonArg<Record<string, unknown>>(args.properties, 'properties', 'object')
      if (properties !== undefined) {
        const page = await notionCall('GET', `/v1/pages/${normalizeId(args.pageId)}`)
        const databaseId = page.parent?.type === 'database_id' ? page.parent.database_id : undefined
        body.properties = databaseId
          ? await normalizeForDatabase(databaseId, properties)
          : normalizePageProperties(properties)
      }
      if (typeof args.archived === 'boolean') body.archived = args.archived
      if (Object.keys(body).length === 0) throw new NotionError('provide properties or archived')
      const res = await notionCall('PATCH', `/v1/pages/${normalizeId(args.pageId)}`, body)
      return { ok: true, id: res.id, url: res.url, archived: res.archived === true }
    },
  })
}

/** The block appender tool. */
export function notionAppendBlocksTool() {
  return defineTool({
    name: 'notion_append_blocks',
    description: 'Append content blocks to a Notion page or block. children is an array of native Notion block objects.' +
      'Triggers: append Notion content, add content to a Notion page.',
    parameters: {
      blockId: { type: 'string', required: true, description: 'Target page/block id or URL' },
      children: {
        ...JSON_TEXT_PARAM,
        required: true,
        description: 'JSON text in a string (not an inline array) encoding the blocks to append as an array of native Notion block objects, e.g. [{"type":"paragraph","paragraph":{"rich_text":[...]}}]',
      },
      after: { type: 'string', description: 'Insert after this block' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    timeoutMs: 60_000,
    async execute(args) {
      const children = notionBlocks(jsonArg<any[]>(args.children, 'children', 'array') ?? [], 'children')
      if (children.length === 0) throw new NotionError('children must contain at least one block.')
      return appendBlocks(args.blockId, children, args.after)
    },
  })
}

/** Resolves the session working directory for a tool call. */
export type CwdResolver = (agent: unknown, signal?: AbortSignal) => Promise<string>

/** The file upload tool: local file -> Notion File Upload API, optional media block attach. */
export function notionUploadFileTool(resolveCwd: CwdResolver) {
  return defineTool({
    name: 'notion_upload_file',
    description: 'Upload a local file (image, video, audio, PDF, or another supported file) to Notion with the File Upload API and optionally append it as a media block to a page or block. filePath is absolute or relative to the session working directory. blockId is the page or block id/URL to append to; omit it to only upload and return fileUploadId for use in notion_create_page or notion_append_blocks children or a files property with {"type":"file_upload","file_upload":{"id":"<fileUploadId>"}}. blockType defaults from the file type (image/video/audio/pdf, else file); pass file to attach any file as a download. An uploaded id expires after 1 hour unless attached. ' +
      'Triggers: upload media to Notion, attach image/video/file to a Notion page.',
    parameters: {
      filePath: { type: 'string', required: true, description: 'Local path to the file to upload, relative to the session working directory or absolute' },
      blockId: { type: 'string', description: 'Page or block id/URL to append the uploaded file block to; omit to only upload and return fileUploadId' },
      caption: { type: 'string', description: 'Optional caption for the appended media block' },
      blockType: {
        type: 'string',
        enum: ['image', 'video', 'audio', 'pdf', 'file'],
        description: 'Block type for the attachment; defaults from the file type',
      },
      filename: { type: 'string', description: 'Filename shown in Notion; defaults to the local file name' },
      contentType: { type: 'string', description: 'MIME type; inferred from the filename when omitted' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    timeoutMs: 300_000,
    async execute(args, exec) {
      const target = args.filePath.trim()
      if (target === '') throw new NotionError('filePath must not be empty.')
      const cwd = await resolveCwd(exec.agent, exec.signal)
      const filePath = isAbsolute(target) ? target : resolve(cwd, target)
      return uploadLocalFile(filePath, {
        filename: args.filename,
        contentType: args.contentType,
        blockId: args.blockId,
        blockType: args.blockType,
        caption: args.caption,
      })
    },
  })
}

/** All eight tools, ready for ctx.tools.register. */
export function notionTools(resolveCwd: CwdResolver = async () => process.cwd()) {
  return [
    notionSearchTool(),
    notionReadPageTool(),
    notionGetDatabaseTool(),
    notionQueryDatabaseTool(),
    notionCreatePageTool(),
    notionUpdatePageTool(),
    notionAppendBlocksTool(),
    notionUploadFileTool(resolveCwd),
  ]
}

/** Re-export the friendly error mapping so routes reuse the same wording. */
export { friendlyNotionError, simplifyProperties }
