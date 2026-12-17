/**
 * dsh-notion — host half. Mounts the Notion REST client, the /api/dsh-notion
 * route family (status / save-token / clear-token), the agent tools
 * (notion_search, notion_read_page, notion_get_database, notion_update_database,
 * notion_query_database, notion_create_page, notion_update_page, notion_update_pages,
 * notion_append_blocks, notion_update_block, notion_delete_block, notion_upload_file),
 * and a system-prompt announcement. The browser half
 * (./client) renders the settings page.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import { makeRoutes } from './routes.ts'
import { NOTION_GUIDANCE } from './guidance.ts'
import { notionTools } from './tools.ts'
import type { CwdResolver } from './tools.ts'

export { NOTION_GUIDANCE }

/** Stable cordis plugin name. */
export const name = 'notion'

/** Services required before the Notion surfaces can mount. */
export const inject = ['webServer', 'tools', 'systemPrompt']

/** Order of the announcement section within the tool-guidance band. */
const SECTION_ORDER = 150

/** Minimal shape of the working-directory service used to resolve relative upload paths. */
interface WorkingDirectoryLike {
  ensure(agent: unknown, signal?: AbortSignal): Promise<string>
}

/** Resolve relative file paths against the calling session's working directory. */
function sessionCwdResolver(ctx: Context): CwdResolver {
  return async (agent, signal) => {
    if (agent !== undefined) {
      const service = ctx.get('workingDirectory') as WorkingDirectoryLike | undefined
      if (service !== undefined && typeof service.ensure === 'function') {
        return service.ensure(agent, signal)
      }
    }
    return process.cwd()
  }
}

/** Mount the Notion surfaces. */
export function apply(ctx: Context): void {
  // Agent tools.
  ctx.effect(
    () => {
      const disposers = notionTools(sessionCwdResolver(ctx)).map(tool => ctx.tools.register(tool))
      return () => {
        for (const dispose of disposers) dispose()
      }
    },
    'dsh-notion: tools',
  )

  // Settings routes.
  ctx.effect(
    () => {
      const disposers = makeRoutes().map(route => ctx.webServer.register(route))
      return () => {
        for (const dispose of disposers) dispose()
      }
    },
    'dsh-notion: routes',
  )

  // Announce the plugin to every agent.
  ctx.effect(
    () => ctx.systemPrompt.section({ name: 'plugin:dsh-notion', order: SECTION_ORDER, text: NOTION_GUIDANCE }),
    'dsh-notion: announcement',
  )
}
