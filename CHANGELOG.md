# Changelog

All notable changes to this project are recorded here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- Compacted `NOTION_GUIDANCE` (saves ~50% prompt tokens on every step across all sessions) and removed pretty-print indentation from tool JSON outputs.
- Cached resolved relation page titles per caller (5-minute TTL) to prevent redundant page reads and 429 bursts.

### Fixed

- `files` properties accept a bare array, one file object, an upload id or a URL; `date` accepts `{start, end}`; wrappers may hold a plain string. A value that fits no shape is refused with the property name instead of a Notion validation error about other properties.
- `children` / `properties` text with a wrong run of closing brackets at its end is repaired; any other JSON mistake is reported with its position and the text around it.
- A network failure names its cause and says whether a write may have been applied. A write is retried when no connection was made.
- `notion_upload_file` names the directory a relative path was looked up in and suggests a copy found in a worktree. Malformed ids and database ids passed to `notion_read_page` say what to do.
- Transient `fetch` errors on idempotent `GET`, `POST /v1/search`, and database queries retry up to 3 attempts with backoff; writes are never retried on transport failure.
- `normalizeId` accepts UUIDs with internal whitespace.
- `title` and `rich_text` database property writes split strings longer than 2000 chars into valid Notion text runs, and `Unknown property` errors suggest `notion_update_database`.
- Wrong-type property wrappers are converted to the column type, plain strings are accepted as blocks and rich_text runs, and 429 responses are retried.

### Added

- `notion_update_database`: edit a database schema at the database level with `PATCH /v1/databases/{id}` — add,
  rename, retype, or remove properties (`null` removes), optionally rename the database, and return the refreshed
  compacted schema. The schema cache is invalidated so the next write sees the new property.
- `notion_update_block`: replace one block's content or media caption in place with `PATCH /v1/blocks/{id}` instead
  of appending another section; the read-only block envelope is stripped and plain `rich_text` / `caption` strings
  are converted.
- `notion_delete_block`: move one block to the trash with `DELETE /v1/blocks/{id}`.
- `notion_update_pages`: set the same properties on many pages in one call, normalizing against each parent database
  schema (read once per database) and reporting updated and failed pages with each error; one failure does not stop
  the rest.
- Agent guidance, settings hint, READMEs, and package description name the new tools, say to fix wrong early content
  with `notion_update_block` / `notion_delete_block` instead of appending another "Update N" section, and say to
  change schema at the database level with `notion_update_database`.
- `notion_upload_file`: upload a local file (image, video, audio, PDF, or any other Notion-supported file) through
  Notion's File Upload API (`POST /v1/file_uploads`, multipart `send`, and `complete` for files over 20 MiB), optionally
  appending it as an `image`, `video`, `audio`, `pdf`, or `file` block to a page or block in the same call, with an
  optional caption. Without `blockId` it returns the `fileUploadId` for use in `notion_create_page` /
  `notion_append_blocks` children or a `files` property. Relative paths resolve against the session working directory.
- Agent guidance, settings hint, and READMEs name `notion_upload_file` and the `file_upload` attach shape.
- A failed attachment after a successful upload reports the `fileUploadId` and says not to upload again.
- Media block captions given as a plain string are converted to rich_text runs by `notionBlocks`.

### Changed

- `notion_read_page` is properties-first: `includeChildren` defaults to false, so a read returns the title and properties
  without the body unless the caller passes `includeChildren: true`. Repeated full-body reads had carried 13.6M tokens over
  10 pages (24 reads).
- The agent announcement states the same rule and forbids re-reading a page already in context.

### Fixed

- Structured arguments (`children`, `properties`, `filter`, `sorts`) are advertised as JSON text in a string, not as
  inline arrays or objects. A model that hand-wrote a long `children` block array inline could leave a JSON typo in the
  tool call's own arguments, which the harness rejects while parsing the call and ends the whole turn before the
  connector runs (seen in session ab9cce6c). The typo now stays inside the string, where `jsonArg` reports it as a normal
  tool error the model can fix. Native objects and arrays are still accepted by `jsonArg`.
- Relations: `notion_read_page` and `notion_query_database` give each related page's title alongside its id, looking up at
  most 25 related pages per call; a page that cannot be read keeps its bare id.
- Reads: `notion_read_page` reads nested children of to_do, column, and toggle-heading blocks; a page over the block cap
  returns `nextAfterBlockId` and continues with `afterBlockId`; a block whose children were cut is flagged
  `childrenTruncated`. File properties, unique ids, and unknown property types read as values, not raw JSON.
- Search and query: `notion_search` pages with `startCursor`; `notion_query_database` returns 100 rows per call by default.
- Writes: a failed child append reports the page or the blocks already written and says not to repeat them; a plain
  `rich_text` string is converted; a run over 2000 characters is split; relation, people, and `start → end` date values
  are converted; formula, rollup, and created or edited properties are refused as read-only; a page-parent title given as a
  string is converted; an option or property refused by a cached schema triggers one fresh schema read.
- Errors: a missing token says to tell the user to add it under Settings and stop; a 404 suggests the database tools; a 429
  says to wait before retrying.
- The agent announcement forbids reading the token file, calling the API directly, asking for the token in chat, and project
  Notion scripts; it states the limits of search, query, read, and expiring file URLs.
- The agent announcement names all seven `notion_*` tools (it omitted `notion_get_database`) and tells the agent to use them
  for every Notion task, not another Notion tool such as a claude.ai connector, and to report a failed `notion_*` call
  instead of falling back. The text moved to `src/guidance.ts`, and `src/index.ts` still re-exports `NOTION_GUIDANCE`.
- `notion_search` titles a database row from its title property whatever that property is named. It used to fall back to
  the page id, so search results showed a UUID as the title.
- `notion_create_page` and `notion_append_blocks` refuse a typed block with no payload (`{"type":"heading_2"}`) with its
  index and the missing key, instead of sending it and getting a Notion 400.
- `children` (create and append) and `sorts` advertise an array of objects, not an untyped value, so models send the shape
  Notion accepts. JSON text is still accepted and parsed.
- `type: 'json'` tool arguments are parsed and shape-checked before the request leaves the plugin. The harness renders that
  parameter type as an annotation-only schema, so a model may send JSON text; forwarding it verbatim made Notion answer
  `Couldn't find editable properties for these identifiers: 0,1,2,...`. A malformed or wrongly shaped value now fails with
  the parameter name instead of `Unexpected token` or a Notion 400.
- `notion_append_blocks` rejects an empty `children` array instead of sending a body Notion cannot accept.
- `scripts/install.mjs` installs into `~/.dsh/profiles/<profile>/node_modules/dsh-notion-connector` (it pointed at
  `~/.dsh/profiles/node_modules/dsh-notion`, a path no profile resolves). Profile defaults to `web`, overridable with
  `node scripts/install.mjs <profile>` or `$DSH_PROFILE`.

## [0.1.2] - 2026-09-29

### Compatibility

- Declared compatibility with **DSH 0.2.0-rc.2**: the official DSH package ranges in `peerDependencies` now accept `^0.2.0-rc.2`. No functional or behavioural change; this only silences the compatibility warning on newer DSH.
