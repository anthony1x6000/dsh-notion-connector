# Changelog

All notable changes to this project are recorded here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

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

