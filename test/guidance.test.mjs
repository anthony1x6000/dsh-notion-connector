import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { NOTION_GUIDANCE } from '../src/guidance.ts'

/*
 * Agents kept reaching for another Notion tool (a claude.ai / MCP Notion connector) instead of notion_*, and the guidance
 * never listed notion_get_database. The announcement must name every agent tool and forbid falling back to other Notion tools.
 */

const TOOL_NAMES = [
  'notion_search',
  'notion_read_page',
  'notion_get_database',
  'notion_update_database',
  'notion_query_database',
  'notion_create_page',
  'notion_update_page',
  'notion_update_pages',
  'notion_append_blocks',
  'notion_update_block',
  'notion_delete_block',
  'notion_upload_file',
]

describe('NOTION_GUIDANCE', () => {
  it('names every notion_* agent tool', () => {
    for (const name of TOOL_NAMES) assert.match(NOTION_GUIDANCE, new RegExp(name), `missing ${name}`)
  })

  it('tells the agent to use the notion_* tools for every Notion task', () => {
    assert.match(NOTION_GUIDANCE, /use (these|its|the) (notion_\*|dsh-notion) tools for (every|all) Notion/i)
  })

  it('forbids switching to another Notion tool, such as a claude.ai or MCP Notion connector', () => {
    assert.match(NOTION_GUIDANCE, /do not (use|switch to) any other Notion tool/i)
    assert.match(NOTION_GUIDANCE, /claude\.ai/i)
  })

  it('forbids falling back to another Notion tool after a notion_* call fails', () => {
    assert.match(NOTION_GUIDANCE, /if a notion_\* (call|tool) fails, report the error/i)
  })

  it('forbids reading the token file, calling the API directly, or asking the user to paste the token', () => {
    assert.match(NOTION_GUIDANCE, /never read ~\/\.dsh\/notion\.json/i)
    assert.match(NOTION_GUIDANCE, /call the Notion API directly/i)
    assert.match(NOTION_GUIDANCE, /ask the user to paste the token into chat/i)
  })

  it('warns that search matches titles only and pages with startCursor', () => {
    assert.match(NOTION_GUIDANCE, /matches titles/i)
    assert.match(NOTION_GUIDANCE, /startCursor/)
  })

  it('warns that Notion-hosted file URLs expire', () => {
    assert.match(NOTION_GUIDANCE, /file URLs expire/i)
  })

  it('tells the agent to upload local media with notion_upload_file and attach by file_upload id', () => {
    assert.match(NOTION_GUIDANCE, /notion_upload_file/)
    assert.match(NOTION_GUIDANCE, /file_upload/)
  })

  it('tells the agent to read properties first and leave the body out unless it is needed', () => {
    assert.match(NOTION_GUIDANCE, /properties first/i)
    assert.match(NOTION_GUIDANCE, /includeChildren=false/i)
    assert.match(NOTION_GUIDANCE, /unless (the )?body (is )?needed/i)
  })

  it('forbids re-reading a page that is already in context', () => {
    assert.match(NOTION_GUIDANCE, /no re-read/i)
    assert.match(NOTION_GUIDANCE, /never re-read a page already in context/i)
  })

  it('tells the agent to pass structured arguments as JSON text in a string', () => {
    assert.match(NOTION_GUIDANCE, /children, properties, filter and sorts/i)
    assert.match(NOTION_GUIDANCE, /JSON text in a string/i)
    assert.match(NOTION_GUIDANCE, /not an inline array or object/i)
  })

  it('tells the agent to fix wrong blocks in place and change schema at database level', () => {
    assert.match(NOTION_GUIDANCE, /notion_update_block/)
    assert.match(NOTION_GUIDANCE, /notion_delete_block/)
    assert.match(NOTION_GUIDANCE, /notion_update_database/)
    assert.match(NOTION_GUIDANCE, /do not append another .*Update/i)
    assert.match(NOTION_GUIDANCE, /database level/i)
  })
})
