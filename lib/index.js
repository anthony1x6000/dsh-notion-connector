// src/notion.ts
import { setTimeout } from "node:timers/promises";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
var NOTION_API = "https://api.notion.com";
var NOTION_VERSION = "2022-06-28";
var CONFIG_PATH = join(homedir(), ".dsh", "notion.json");
function readConfig() {
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    return parsed !== null && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}
function writeConfig(config) {
  mkdirSync(join(homedir(), ".dsh"), { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 384 });
  chmodSync(CONFIG_PATH, 384);
}
var NotionError = class extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
    this.name = "NotionError";
  }
};
function parseJson(text2) {
  try {
    return JSON.parse(text2);
  } catch (error) {
    const body = text2.replace(/[\]}\s]+$/, "");
    const open = [];
    let inString = false;
    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      if (inString) {
        if (ch === "\\") i++;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === "{") open.push("}");
      else if (ch === "[") open.push("]");
      else if ((ch === "}" || ch === "]") && open.pop() !== ch) throw error;
    }
    if (inString || body === text2) throw error;
    try {
      return JSON.parse(body + open.reverse().join(""));
    } catch {
      throw error;
    }
  }
}
function jsonErrorPlace(text2, error) {
  const at = Number(/position (\d+)/.exec(String(error))?.[1] ?? Number.NaN);
  if (Number.isNaN(at)) return ": the text ends too early";
  return ` at character ${at + 1}, near ${text2.slice(Math.max(0, at - 40), at + 20)}`;
}
function jsonArg(value, name2, kind) {
  if (value === void 0 || value === null) return void 0;
  let parsed = value;
  if (typeof value === "string") {
    const text2 = value.trim();
    if (text2 === "") return void 0;
    try {
      parsed = parseJson(text2);
    } catch (error) {
      const example = kind === "array" ? '[{"type":"paragraph","paragraph":{"rich_text":[{"text":{"content":"Hi"}}]}}]' : '{"Name":{"title":[{"text":{"content":"Title"}}]}}';
      throw new NotionError(
        `${name2} is not valid JSON${jsonErrorPlace(text2, error)}. Fix that spot and send it again as JSON text in a string, for example ${example}.`
      );
    }
  }
  if (kind === "array") {
    if (!Array.isArray(parsed)) {
      throw new NotionError(`${name2} must be a JSON array, not ${describeValue(parsed)}.`);
    }
    return parsed;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new NotionError(
      `${name2} must be a JSON object mapping property names to Notion property values, not ${describeValue(parsed)}.`
    );
  }
  return parsed;
}
var JSON_TEXT_PARAM = { type: "string" };
var BLOCK_ENVELOPE = /* @__PURE__ */ new Set(["object", "type", "children", "has_children"]);
function notionBlocks(children, name2) {
  return children.map((raw, index) => {
    if (typeof raw === "string") return finishBlock({ paragraph: { rich_text: raw } }, "paragraph");
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new NotionError(
        `${name2}[${index}] must be a block object like {"object":"block","type":"paragraph","paragraph":{...}}.`
      );
    }
    const block = raw;
    const payloads = Object.keys(block).filter(
      (key) => !BLOCK_ENVELOPE.has(key) && typeof block[key] === "object" && block[key] !== null && !Array.isArray(block[key])
    );
    const type = block.type;
    if (typeof type === "string" && type !== "") {
      if (payloads.length > 0 && !payloads.includes(type)) {
        throw new NotionError(
          `${name2}[${index}] has type "${type}" but its payload key is "${payloads[0]}". The payload key must match the type, e.g. {"type":"${type}","${type}":{...}}.`
        );
      }
      if (!Object.hasOwn(block, type)) {
        throw new NotionError(
          `${name2}[${index}] has type "${type}" but no "${type}" payload. Add it, e.g. {"type":"${type}","${type}":{...}}.`
        );
      }
      return finishBlock(block, type);
    }
    if (payloads.length === 1) {
      return finishBlock(block, payloads[0]);
    }
    throw new NotionError(
      `${name2}[${index}] needs a "type" naming the block (or exactly one payload key to infer it), e.g. {"object":"block","type":"paragraph","paragraph":{...}}.`
    );
  });
}
var RICH_TEXT_LIMIT = 2e3;
function splitContent(content) {
  const chunks = [];
  let current = "";
  for (const ch of content) {
    if (current.length + ch.length > RICH_TEXT_LIMIT) {
      chunks.push(current);
      current = "";
    }
    current += ch;
  }
  chunks.push(current);
  return chunks;
}
function normalizeRichText(value) {
  if (typeof value === "string") return value === "" ? [] : [{ text: { content: value } }];
  if (!Array.isArray(value)) return value;
  return value.flatMap((item) => {
    const run = typeof item === "string" ? { text: { content: item } } : item;
    const content = run?.text?.content;
    if (typeof content !== "string" || content.length <= RICH_TEXT_LIMIT) return [run];
    return splitContent(content).map((piece) => ({ ...run, text: { ...run.text, content: piece } }));
  });
}
function finishBlock(block, type) {
  const out = { ...block, object: "block", type };
  const payload = block[type];
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    const normalized = { ...payload };
    if ("rich_text" in normalized) normalized.rich_text = normalizeRichText(normalized.rich_text);
    if ("caption" in normalized) normalized.caption = normalizeRichText(normalized.caption);
    out[type] = normalized;
  }
  return out;
}
function describeValue(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (typeof value === "object") return "an object";
  return `a ${typeof value}`;
}
var RATE_LIMIT_ATTEMPTS = 5;
var NETWORK_RETRY_ATTEMPTS = 3;
function isIdempotentRequest(method, path) {
  if (method === "GET" || method === "HEAD") return true;
  return method === "POST" && (path === "/v1/search" || /^\/v1\/databases\/[^/]+\/query$/.test(path));
}
var NEVER_CONNECTED = /* @__PURE__ */ new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT"
]);
function neverConnected(error) {
  const cause = error?.cause;
  const causes = Array.isArray(cause?.errors) && cause.errors.length > 0 ? cause.errors : [cause];
  return causes.every((c) => NEVER_CONNECTED.has(c?.code) || c?.syscall === "connect");
}
function networkError(error, method, path) {
  const cause = error?.cause;
  const code = cause?.code ?? cause?.errors?.[0]?.code ?? cause?.message;
  const outcome = isIdempotentRequest(method, path) || neverConnected(error) ? "Nothing was changed; try again later, and tell the user if it keeps failing." : "The write may have been applied: read the target before sending it again.";
  return new NotionError(`Could not reach Notion: ${error instanceof Error ? error.message : String(error)}${code ? ` (${code})` : ""}. ${outcome}`);
}
function backoff(retryAfter, attempt, signal) {
  const seconds = retryAfter === null ? 2 ** (attempt - 1) * (0.5 + Math.random()) : Number(retryAfter);
  return setTimeout(Math.min(seconds || 0, 30) * 1e3, void 0, { signal });
}
async function notionRequest(token, method, path, body, signal) {
  const headers = {
    Authorization: `Bearer ${token}`,
    "Notion-Version": NOTION_VERSION
  };
  let payload;
  if (body instanceof FormData) {
    payload = body;
  } else if (body !== void 0) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  let response;
  let networkAttempt = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      response = await fetch(NOTION_API + path, { method, signal, headers, body: payload });
    } catch (error) {
      networkAttempt += 1;
      if (signal?.aborted) throw error;
      const safe = isIdempotentRequest(method, path) || neverConnected(error);
      if (!safe || networkAttempt >= NETWORK_RETRY_ATTEMPTS) throw networkError(error, method, path);
      await backoff(null, networkAttempt, signal);
      attempt -= 1;
      continue;
    }
    if (response.status !== 429 || attempt === RATE_LIMIT_ATTEMPTS) break;
    await backoff(response.headers.get("retry-after"), attempt, signal);
  }
  const text2 = await response.text();
  let data = null;
  if (text2 !== "") {
    try {
      data = JSON.parse(text2);
    } catch {
      data = { raw: text2 };
    }
  }
  if (!response.ok) {
    let message = data !== null && typeof data.message === "string" ? data.message : `HTTP ${response.status}`;
    if (/should be a valid uuid/.test(message)) {
      message += " A Notion id has 32 hex characters: copy the whole id from notion_search or the page URL.";
    }
    const code = data !== null && typeof data.code === "string" ? data.code : void 0;
    throw new NotionError(message, response.status, code);
  }
  return data;
}
var NOT_CONFIGURED_MESSAGE = "Notion is not configured: no Integration Token is saved. Tell the user to add one under Settings -> Notion (create one at https://www.notion.so/my-integrations), then stop; do not ask them to paste it into the chat.";
async function notionCall(method, path, body, signal) {
  const token = (readConfig().token ?? "").trim();
  if (token === "") throw new NotionError(NOT_CONFIGURED_MESSAGE);
  return notionRequest(token, method, path, body, signal);
}
function friendlyNotionError(error) {
  if (error instanceof NotionError) {
    const message = error.message || "unknown error";
    switch (error.status) {
      case 401:
        return `Notion token is invalid or was revoked (401): ${message}`;
      case 404:
        return `Notion resource not found (404): ${message}. Check that the page or database is shared with this integration and that the id is correct. If the id is a database, use notion_query_database or notion_get_database instead of notion_read_page.`;
      case 400:
        return `Notion rejected the request parameters (400 ${error.code ?? ""}): ${message}`;
      case 409:
        return `Notion conflict (409): ${message}`;
      case 429:
        return `Notion rate limit reached (429): ${message}. Wait a few seconds before retrying; Notion allows about 3 requests per second.`;
      default:
        return `Notion API error [${error.status ?? "?"}]: ${message}`;
    }
  }
  return error instanceof Error ? error.message : String(error);
}
var MAX_CHILDREN = 100;
var BLOCK_CAP = 200;
function normalizeId(raw) {
  let s = String(raw ?? "").trim();
  if (s.includes("/")) {
    s = (s.split("/").pop() ?? "").split("?")[0].split("#")[0];
  }
  const match = /([0-9a-fA-F]{32})$/.exec(s.replace(/[\s-]+/g, ""));
  if (match === null) return s;
  const id = match[1];
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}
function plainText(rich) {
  if (!Array.isArray(rich)) return "";
  let out = "";
  for (const r of rich) {
    if (r !== null && typeof r === "object" && typeof r.plain_text === "string") {
      out += r.plain_text;
    }
  }
  return out;
}
function propValue(p) {
  if (p === null || p === void 0) return null;
  switch (p.type) {
    case "title":
      return plainText(p.title);
    case "rich_text":
      return plainText(p.rich_text);
    case "number":
      return p.number;
    case "select":
      return p.select ? p.select.name : null;
    case "status":
      return p.status ? p.status.name : null;
    case "multi_select":
      return (p.multi_select ?? []).map((s) => s.name);
    case "date":
      return p.date ? p.date.start + (p.date.end ? ` \u2192 ${p.date.end}` : "") : null;
    case "checkbox":
      return p.checkbox;
    case "url":
      return p.url;
    case "email":
      return p.email;
    case "phone_number":
      return p.phone_number;
    case "people":
      return (p.people ?? []).map((u) => u.name ?? u.id);
    case "relation":
      return (p.relation ?? []).map((r) => r.id);
    case "formula":
      return p.formula ? p.formula[p.formula.type] : null;
    case "rollup":
      return p.rollup ? p.rollup.type === "number" ? p.rollup.number : (p.rollup.array ?? []).map(propValue) : null;
    case "created_by":
      return p.created_by ? p.created_by.name : null;
    case "last_edited_by":
      return p.last_edited_by ? p.last_edited_by.name : null;
    case "created_time":
      return p.created_time;
    case "last_edited_time":
      return p.last_edited_time;
    case "files":
      return (p.files ?? []).map((f) => ({ name: f.name, url: f.file?.url ?? f.external?.url ?? null }));
    case "unique_id":
      return p.unique_id ? `${p.unique_id.prefix ? `${p.unique_id.prefix}-` : ""}${p.unique_id.number}` : null;
    case "verification":
      return p.verification ? p.verification.state : null;
    default:
      return `unsupported property type: ${p.type}`;
  }
}
function simplifyProperties(props) {
  const out = {};
  if (props !== null && typeof props === "object") {
    for (const key of Object.keys(props)) out[key] = propValue(props[key]);
  }
  return out;
}
var RELATION_LOOKUP_CAP = 25;
var RELATION_TITLE_TTL_MS = 5 * 6e4;
var RELATION_TITLE_CACHE_MAX = 500;
var relationTitleCaches = /* @__PURE__ */ new WeakMap();
function titleCacheFor(call) {
  let cache = relationTitleCaches.get(call);
  if (cache === void 0) {
    cache = /* @__PURE__ */ new Map();
    relationTitleCaches.set(call, cache);
  }
  return cache;
}
function titleOf(page) {
  const titleProp = Object.values(page?.properties ?? {}).find((p) => p?.type === "title");
  return titleProp ? plainText(titleProp.title) : "";
}
async function resolveProperties(props, call = notionCall, budget = { left: RELATION_LOOKUP_CAP }) {
  const out = simplifyProperties(props);
  const cache = titleCacheFor(call);
  const now = Date.now();
  for (const [key, raw] of Object.entries(props ?? {})) {
    const prop = raw;
    if (prop?.type !== "relation") continue;
    const entries = [];
    for (const rel of prop.relation ?? []) {
      const entry = { id: rel.id };
      const id = normalizeId(rel.id);
      const hit = cache.get(id);
      if (hit !== void 0 && now - hit.at < RELATION_TITLE_TTL_MS) {
        entry.title = hit.title;
      } else if (budget.left > 0) {
        budget.left -= 1;
        try {
          const title = titleOf(await call("GET", `/v1/pages/${encodeURIComponent(id)}`));
          if (cache.size >= RELATION_TITLE_CACHE_MAX) {
            const oldest = cache.keys().next().value;
            if (oldest !== void 0) cache.delete(oldest);
          }
          cache.set(id, { at: now, title });
          entry.title = title;
        } catch {
        }
      }
      entries.push(entry);
    }
    out[key] = entries;
  }
  return out;
}
function trimSearchResult(r) {
  let title = "";
  if (r.object === "database") title = plainText(r.title);
  else {
    const titleProp = Object.values(r.properties ?? {}).find((p) => p?.type === "title");
    title = titleProp ? plainText(titleProp.title) : "";
  }
  return {
    id: r.id,
    type: r.object,
    title: title || r.id,
    url: r.url ?? null,
    edited: r.last_edited_time ?? null,
    databaseId: (r.parent && r.parent.database_id) ?? null
  };
}
function blockText(b) {
  const t = b.type;
  if (t === "child_page") return b.child_page ? b.child_page.title : "";
  if (t === "child_database") return b.child_database ? b.child_database.title : "";
  if (t === "divider") return "---";
  if (t === "table_row") return (b.table_row.cells ?? []).map((c) => plainText(c)).join(" | ");
  if (t === "equation") return b.equation ? b.equation.expression : "";
  if (t === "synced_block") return "";
  const inner = b[t];
  if (inner !== null && inner !== void 0 && Array.isArray(inner.rich_text)) return plainText(inner.rich_text);
  if (inner !== null && inner !== void 0 && typeof inner.url === "string") {
    const caption = plainText(inner.caption ?? []);
    return inner.url + (caption.length > 0 ? ` ${caption}` : "");
  }
  return "";
}
var NESTED_TYPES = {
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
  table: true
};
function blockLinks(b) {
  const inner = b[b.type];
  const rich = Array.isArray(inner?.rich_text) ? inner.rich_text : [];
  return rich.map((r) => r?.href).filter((href) => typeof href === "string");
}
async function eachChild(blockId, call, visit) {
  let cursor = null;
  for (; ; ) {
    let path = `/v1/blocks/${encodeURIComponent(normalizeId(blockId))}/children?page_size=100`;
    if (cursor !== null) path += `&start_cursor=${encodeURIComponent(cursor)}`;
    const res = await call("GET", path);
    for (const b of res.results ?? []) {
      if (!await visit(b)) return;
    }
    if (res.has_more !== true || typeof res.next_cursor !== "string") return;
    cursor = res.next_cursor;
  }
}
async function blockItem(b, depth, budget, call) {
  const item = { id: b.id, type: b.type, text: blockText(b) };
  const links = blockLinks(b);
  if (links.length > 0) item.links = links;
  let childrenCut = false;
  if (depth > 0 && b.has_children === true && NESTED_TYPES[b.type] === true) {
    if (budget <= 0) {
      item.childrenTruncated = true;
      childrenCut = true;
    } else {
      try {
        const kids = await fetchBlocksRecursive(b.id, depth - 1, budget, call);
        if (kids.items.length > 0) item.children = kids.items;
        if (kids.truncated) {
          item.childrenTruncated = true;
          childrenCut = true;
        }
      } catch (error) {
        item.childrenError = friendlyNotionError(error);
      }
    }
  }
  return { item, childrenCut };
}
async function fetchBlocksRecursive(blockId, depth, cap, call = notionCall) {
  const out = [];
  let truncated = false;
  await eachChild(blockId, call, async (b) => {
    if (out.length >= cap) {
      truncated = true;
      return false;
    }
    const { item, childrenCut } = await blockItem(b, depth, cap - out.length - 1, call);
    out.push(item);
    if (childrenCut) truncated = true;
    return true;
  });
  return { items: out, truncated };
}
async function readTopLevel(pageId, depth, cap, call, afterBlockId) {
  const out = [];
  let skipping = afterBlockId !== void 0;
  let cut = { truncated: false };
  await eachChild(pageId, call, async (b) => {
    if (skipping) {
      if (b.id === afterBlockId) skipping = false;
      return true;
    }
    const last = out.length > 0 ? out[out.length - 1].id : void 0;
    if (out.length >= cap) {
      cut = { truncated: true, nextAfterBlockId: last };
      return false;
    }
    const { item, childrenCut } = await blockItem(b, depth, cap - out.length - 1, call);
    if (childrenCut && out.length > 0) {
      cut = { truncated: true, nextAfterBlockId: last };
      return false;
    }
    out.push(item);
    if (childrenCut) {
      cut = { truncated: true, nextAfterBlockId: item.id };
      return false;
    }
    return true;
  });
  if (afterBlockId !== void 0 && skipping) {
    throw new NotionError(`afterBlockId ${afterBlockId} is not a top-level block of this page. Use the nextAfterBlockId from the previous read.`);
  }
  return { items: out, ...cut };
}
async function readPage(pageIdRaw, includeChildren = false, depth, call = notionCall, afterBlockId) {
  const pageId = normalizeId(pageIdRaw);
  const page = await call("GET", `/v1/pages/${encodeURIComponent(pageId)}`).catch((error) => {
    if (!/is a database, not a page/.test(String(error?.message))) throw error;
    throw new NotionError(`${pageId} is a database, not a page. Call notion_get_database for its properties or notion_query_database for its rows.`);
  });
  const titleProp = Object.values(page.properties ?? {}).find((p) => p?.type === "title");
  const result = {
    id: page.id,
    url: page.url ?? null,
    title: titleProp ? plainText(titleProp.title) : "",
    properties: await resolveProperties(page.properties, call)
  };
  if (includeChildren) {
    const { items, truncated, nextAfterBlockId } = await readTopLevel(pageId, depth, BLOCK_CAP, call, afterBlockId);
    result.blocks = items;
    if (truncated) {
      result.truncated = true;
      if (nextAfterBlockId !== void 0) result.nextAfterBlockId = nextAfterBlockId;
    }
  }
  return { ok: true, page: result };
}
async function createPage(parent, properties, children, call = notionCall) {
  const body = {
    parent: parent.type === "database" ? { database_id: normalizeId(parent.id) } : { page_id: normalizeId(parent.id) },
    properties: properties ?? {}
  };
  const head = children.slice(0, MAX_CHILDREN);
  if (head.length > 0) body.children = head;
  const res = await call("POST", "/v1/pages", body);
  const rest = children.slice(MAX_CHILDREN);
  if (rest.length > 0) {
    try {
      await appendBlocks(res.id, rest, void 0, call);
    } catch (error) {
      throw new NotionError(
        `The page was created (id ${res.id}, ${res.url}), but adding its content failed: ${friendlyNotionError(error)}. Do not create it again; append the remaining content to that page instead.`
      );
    }
  }
  return { ok: true, id: res.id, url: res.url };
}
async function appendBlocks(blockId, children, after, call = notionCall) {
  const inserted = [];
  for (let i = 0; i < children.length; i += MAX_CHILDREN) {
    const batch = children.slice(i, i + MAX_CHILDREN);
    const body = { children: batch };
    if (i === 0 && after !== void 0) body.after = normalizeId(after);
    let res;
    try {
      res = await call("PATCH", `/v1/blocks/${encodeURIComponent(normalizeId(blockId))}/children`, body);
    } catch (error) {
      if (inserted.length === 0) throw error;
      throw new NotionError(
        `${inserted.length} of ${children.length} blocks were appended to ${normalizeId(blockId)} before this error: ${friendlyNotionError(error)}. Do not append them again; read the page to see what is there, then append only the rest.`
      );
    }
    for (const b of (res.results ?? []).slice(0, batch.length)) inserted.push(b.id);
  }
  return { ok: true, inserted };
}
async function updateBlock(blockId, block, call = notionCall) {
  const normalized = notionBlocks([block], "block")[0];
  const type = normalized.type;
  const body = { [type]: normalized[type] };
  const res = await call("PATCH", `/v1/blocks/${encodeURIComponent(normalizeId(blockId))}`, body);
  return { ok: true, id: res.id, type: res.type, text: blockText(res) };
}
async function deleteBlock(blockId, call = notionCall) {
  const res = await call("DELETE", `/v1/blocks/${encodeURIComponent(normalizeId(blockId))}`);
  return { ok: true, id: res.id, archived: res.archived === true || res.in_trash === true };
}
async function searchWorkspace(args, call = notionCall) {
  const body = { page_size: Math.min(Math.max(args.limit ?? 10, 1), 50) };
  if (args.query !== void 0 && args.query !== "") body.query = args.query;
  if (args.objectType !== void 0) body.filter = { value: args.objectType, property: "object" };
  if (args.startCursor !== void 0) body.start_cursor = args.startCursor;
  const res = await call("POST", "/v1/search", body);
  const hasMore = res.has_more === true && typeof res.next_cursor === "string";
  return {
    ok: true,
    count: (res.results ?? []).length,
    hasMore,
    nextCursor: hasMore ? res.next_cursor : null,
    results: (res.results ?? []).map(trimSearchResult)
  };
}
async function queryDatabase(args, call = notionCall) {
  const body = { page_size: Math.min(Math.max(args.pageSize ?? 100, 1), 100) };
  if (args.filter !== void 0) body.filter = args.filter;
  if (args.sorts !== void 0) body.sorts = args.sorts;
  if (args.startCursor !== void 0) body.start_cursor = args.startCursor;
  const res = await call(
    "POST",
    `/v1/databases/${encodeURIComponent(normalizeId(args.databaseId))}/query`,
    body
  );
  const budget = { left: RELATION_LOOKUP_CAP };
  const results = [];
  for (const r of res.results ?? []) {
    results.push({ id: r.id, url: r.url ?? null, properties: await resolveProperties(r.properties, call, budget) });
  }
  return {
    ok: true,
    count: results.length,
    hasMore: res.has_more === true,
    nextCursor: res.has_more === true ? res.next_cursor : null,
    results
  };
}
var SINGLE_PART_MAX_BYTES = 20 * 1024 * 1024;
var MULTIPART_PART_BYTES = 10 * 1024 * 1024;
var CONTENT_TYPES = {
  // Audio
  aac: "audio/aac",
  adts: "audio/aac",
  mid: "audio/midi",
  midi: "audio/midi",
  mp3: "audio/mpeg",
  mpga: "audio/mpeg",
  m4a: "audio/mp4",
  m4b: "audio/mp4",
  mp4: "video/mp4",
  oga: "audio/ogg",
  ogg: "audio/ogg",
  opus: "audio/opus",
  wav: "audio/wav",
  wma: "audio/x-ms-wma",
  weba: "audio/webm",
  flac: "audio/x-flac",
  // Documents
  pdf: "application/pdf",
  txt: "text/plain",
  csv: "text/csv",
  json: "application/json",
  js: "application/javascript",
  ts: "application/typescript",
  tsx: "application/typescript",
  py: "text/x-python",
  doc: "application/msword",
  dot: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  dotx: "application/vnd.openxmlformats-officedocument.wordprocessingml.template",
  xls: "application/vnd.ms-excel",
  xlt: "application/vnd.ms-excel",
  xla: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xltx: "application/vnd.openxmlformats-officedocument.spreadsheetml.template",
  ppt: "application/vnd.ms-powerpoint",
  pot: "application/vnd.ms-powerpoint",
  pps: "application/vnd.ms-powerpoint",
  ppa: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  potx: "application/vnd.openxmlformats-officedocument.presentationml.template",
  rtf: "application/rtf",
  md: "text/markdown",
  markdown: "text/markdown",
  html: "text/html",
  htm: "text/html",
  epub: "application/epub+zip",
  xml: "text/xml",
  css: "text/css",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  ics: "text/calendar",
  yaml: "text/yaml",
  yml: "text/yaml",
  tsv: "text/tab-separated-values",
  zip: "application/zip",
  gz: "application/gzip",
  gzip: "application/gzip",
  tar: "application/x-tar",
  "7z": "application/x-7z-compressed",
  bz2: "application/x-bzip2",
  rar: "application/vnd.rar",
  // Image
  gif: "image/gif",
  heic: "image/heic",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  tif: "image/tiff",
  tiff: "image/tiff",
  webp: "image/webp",
  ico: "image/vnd.microsoft.icon",
  bmp: "image/bmp",
  avif: "image/avif",
  apng: "image/apng",
  // Video
  amv: "video/x-amv",
  asf: "video/x-ms-asf",
  wmv: "video/x-ms-asf",
  avi: "video/x-msvideo",
  f4v: "video/x-f4v",
  flv: "video/x-flv",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  qt: "video/quicktime",
  mpeg: "video/mpeg",
  ogv: "video/ogg",
  "3gp": "video/3gpp",
  "3g2": "video/3gpp2",
  // CAD and 3D
  dwg: "image/vnd.dwg",
  dxf: "image/vnd.dxf",
  dwf: "model/vnd.dwf",
  rvt: "application/vnd.autodesk.revit",
  rfa: "application/vnd.autodesk.revit",
  fbx: "application/vnd.autodesk.fbx",
  "3dm": "application/vnd.mcneel.3dm",
  step: "model/step",
  stp: "model/step",
  iges: "model/iges",
  igs: "model/iges",
  stl: "model/stl",
  obj: "model/obj",
  "3mf": "model/3mf",
  gltf: "model/gltf+json",
  glb: "model/gltf-binary",
  dae: "model/vnd.collada+xml",
  usdz: "model/vnd.usdz+zip"
};
function contentTypeFor(filename, explicit) {
  const override = explicit?.trim();
  if (override !== void 0 && override !== "") return override;
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "application/octet-stream";
  return CONTENT_TYPES[base.slice(dot + 1).toLowerCase()] ?? "application/octet-stream";
}
var MEDIA_BLOCK_TYPES = /* @__PURE__ */ new Set(["image", "video", "audio", "pdf", "file"]);
function mediaBlockTypeFor(contentType, filename, override) {
  if (override !== void 0 && override !== "") {
    if (!MEDIA_BLOCK_TYPES.has(override)) {
      throw new NotionError(`blockType must be one of image, video, audio, pdf, file, not "${override}".`);
    }
    return override;
  }
  const type = contentType.toLowerCase() === "application/octet-stream" ? contentTypeFor(filename).toLowerCase() : contentType.toLowerCase();
  const extension = filename.toLowerCase().split(".").pop() ?? "";
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("video/") || extension === "mkv" || extension === "gifv") return "video";
  if (type.startsWith("audio/")) return "audio";
  if (type === "application/pdf" || filename.toLowerCase().endsWith(".pdf")) return "pdf";
  return "file";
}
function uploadForm(filename, contentType, bytes, partNumber) {
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: contentType }), filename);
  if (partNumber !== void 0) form.append("part_number", String(partNumber));
  return form;
}
async function uploadBytes(input, call = notionCall) {
  const filename = input.filename.trim();
  if (filename === "") throw new NotionError("filename must not be empty.");
  const contentType = contentTypeFor(filename, input.contentType);
  const data = input.data;
  if (data.byteLength === 0) throw new NotionError(`Cannot upload ${filename}: the file is empty.`);
  const singlePartMax = input.limits?.singlePartMaxBytes ?? SINGLE_PART_MAX_BYTES;
  const partSize = input.limits?.partSizeBytes ?? MULTIPART_PART_BYTES;
  if (partSize <= 0) throw new NotionError("partSizeBytes must be positive.");
  const attachTargetId = input.blockId !== void 0 && input.blockId.trim() !== "" ? normalizeId(input.blockId) : void 0;
  if (attachTargetId !== void 0) {
    let target;
    try {
      target = await call("GET", `/v1/blocks/${encodeURIComponent(attachTargetId)}`);
    } catch {
      target = void 0;
    }
    if (target?.archived === true || target?.in_trash === true) {
      throw new NotionError(
        `Cannot attach ${filename} to ${attachTargetId}: target block is archived or in the trash. Restore it or choose an active block/page before uploading.`
      );
    }
  }
  const multiPart = data.byteLength > singlePartMax;
  const partCount = multiPart ? Math.ceil(data.byteLength / partSize) : 0;
  const created = await call("POST", "/v1/file_uploads", multiPart ? { mode: "multi_part", filename, content_type: contentType, number_of_parts: partCount } : { mode: "single_part", filename, content_type: contentType });
  const id = created?.id;
  if (typeof id !== "string" || id === "") throw new NotionError("Notion did not return a file upload id.");
  const uploadPath = `/v1/file_uploads/${encodeURIComponent(id)}`;
  let final;
  if (!multiPart) {
    final = await call("POST", `${uploadPath}/send`, uploadForm(filename, contentType, data));
  } else {
    for (let i = 0; i < partCount; i += 1) {
      const start = i * partSize;
      const chunk = data.subarray(start, Math.min(start + partSize, data.byteLength));
      final = await call("POST", `${uploadPath}/send`, uploadForm(filename, contentType, chunk, i + 1));
    }
    final = await call("POST", `${uploadPath}/complete`, {});
  }
  const status = typeof final?.status === "string" ? final.status : "uploaded";
  if (status !== "uploaded") {
    throw new NotionError(`Notion file upload ${id} did not finish: status is "${status}".`);
  }
  const result = {
    ok: true,
    fileUploadId: id,
    filename: typeof final?.filename === "string" && final.filename !== "" ? final.filename : filename,
    contentType: typeof final?.content_type === "string" && final.content_type !== "" ? final.content_type : contentType,
    size: data.byteLength,
    status,
    attached: null
  };
  if (input.blockId !== void 0 && input.blockId.trim() !== "") {
    const targetId = normalizeId(input.blockId);
    const blockType = mediaBlockTypeFor(contentType, filename, input.blockType);
    const payload = { type: "file_upload", file_upload: { id } };
    if (input.caption !== void 0 && input.caption !== "") {
      payload.caption = [{ type: "text", text: { content: input.caption } }];
    }
    const block = { object: "block", type: blockType, [blockType]: payload };
    try {
      const appended = await appendBlocks(input.blockId, [block], void 0, call);
      const blockId = Array.isArray(appended.inserted) && typeof appended.inserted[0] === "string" ? appended.inserted[0] : null;
      result.attached = { blockId, blockType, targetId };
    } catch (error) {
      throw new NotionError(
        `Uploaded ${filename} as fileUploadId ${id}, but attaching it to ${targetId} failed: ${friendlyNotionError(error)}. Do not upload the file again; retry the attachment with notion_append_blocks using a ${blockType} block with {"type":"file_upload","file_upload":{"id":"${id}"}}.`
      );
    }
  }
  return result;
}
function resolveUploadPath(target, cwd) {
  const path = isAbsolute(target) ? target : resolve(cwd, target);
  if (isAbsolute(target) || existsSync(path)) return path;
  const worktrees = join(cwd, ".worktrees");
  const copies = existsSync(worktrees) ? readdirSync(worktrees).map((name2) => resolve(worktrees, name2, target)).filter((copy) => existsSync(copy)) : [];
  throw new NotionError(
    `Upload file not found: ${target} was looked up in the session directory ${cwd}, which does not follow cd. Send an absolute path${copies.length > 0 ? `, for example ${copies.slice(0, 3).join(" or ")}` : ""}.`
  );
}
async function uploadLocalFile(filePath, options = {}, call = notionCall) {
  let info;
  try {
    info = await stat(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new NotionError(`Upload file not found: ${filePath}`);
    }
    throw new NotionError(`Cannot read upload file ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (info.isDirectory()) throw new NotionError(`Upload path is a directory, not a file: ${filePath}`);
  if (!info.isFile()) throw new NotionError(`Upload path is not a regular file: ${filePath}`);
  let data;
  try {
    data = await readFile(filePath);
  } catch (error) {
    throw new NotionError(`Cannot read upload file ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const filename = options.filename?.trim() || basename(filePath);
  return uploadBytes({ ...options, data, filename }, call);
}

// src/routes.ts
var NOTION_API_PREFIX = "/api/dsh-notion";
var MAX_JSON_BODY_BYTES = 64 * 1024;
var LOOPBACK_ADDRESSES = /* @__PURE__ */ new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
var LOOPBACK_HOSTNAMES = /* @__PURE__ */ new Set(["127.0.0.1", "localhost", "[::1]"]);
var SAFE_METHODS = /* @__PURE__ */ new Set(["GET", "HEAD"]);
function isAllowedRequest(request, allowedHosts = []) {
  const host = request.headers.host;
  if (typeof host !== "string" || host === "") return false;
  let hostUrl;
  try {
    hostUrl = new URL(`http://${host}`);
  } catch {
    return false;
  }
  if (request.headers["sec-fetch-site"] === "cross-site") return false;
  const rawOrigin = request.headers.origin;
  const origin = typeof rawOrigin === "string" ? rawOrigin : void 0;
  if (origin !== void 0) {
    try {
      if (new URL(origin).host !== hostUrl.host) return false;
    } catch {
      return false;
    }
  }
  if (LOOPBACK_ADDRESSES.has(request.remoteAddress ?? "") && LOOPBACK_HOSTNAMES.has(hostUrl.hostname)) {
    return true;
  }
  if (!allowedHosts.includes(hostUrl.host)) return false;
  return origin !== void 0 || SAFE_METHODS.has((request.method ?? "").toUpperCase());
}
function nextConfigAfterSave(current, token, workspaceName, workspaceIcon) {
  return { ...current, token, workspaceName, workspaceIcon };
}
function nextConfigAfterClear(current) {
  const next = { ...current, workspaceName: "", workspaceIcon: "" };
  delete next.token;
  return next;
}
function writeJson(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}
function readJsonBody(request) {
  return new Promise((resolve2, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_JSON_BODY_BYTES) {
        reject(new Error("body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (chunks.length === 0) {
        resolve2({});
        return;
      }
      try {
        resolve2(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("invalid json"));
      }
    });
    request.on("error", reject);
  });
}
function fenceRequest(request) {
  return { remoteAddress: request.socket.remoteAddress, method: request.method, headers: request.headers };
}
var FORBIDDEN = {
  error: "forbidden: settings are loopback-only. Add this Host to allowedHosts in ~/.dsh/notion.json to use the settings page from it."
};
function makeRoutes() {
  return [
    {
      kind: "exact",
      path: `${NOTION_API_PREFIX}/status`,
      // The handler owns the loopback/origin fence; 0.3 defaults omitted auth to required.
      auth: "anonymous",
      handler: async (req, res) => {
        const cfg = readConfig();
        if (req.method !== "GET" || !isAllowedRequest(fenceRequest(req), cfg.allowedHosts)) {
          writeJson(res, 403, FORBIDDEN);
          return;
        }
        writeJson(res, 200, {
          configured: (cfg.token ?? "").trim() !== "",
          workspaceName: cfg.workspaceName ?? "",
          workspaceIcon: cfg.workspaceIcon ?? ""
        });
      }
    },
    {
      kind: "exact",
      path: `${NOTION_API_PREFIX}/token`,
      // The handler owns the loopback/origin fence; 0.3 defaults omitted auth to required.
      auth: "anonymous",
      handler: async (req, res) => {
        const cfg = readConfig();
        if (req.method !== "POST" || !isAllowedRequest(fenceRequest(req), cfg.allowedHosts)) {
          writeJson(res, 403, FORBIDDEN);
          return;
        }
        let body;
        try {
          body = await readJsonBody(req);
        } catch {
          writeJson(res, 400, { ok: false, error: "invalid request body" });
          return;
        }
        const token = typeof body.token === "string" ? body.token.trim() : "";
        if (token === "") {
          writeJson(res, 400, { ok: false, error: "token must not be empty" });
          return;
        }
        try {
          const me = await notionRequest(token, "GET", "/v1/users/me");
          const bot = me !== null && typeof me === "object" && me.bot || {};
          const workspaceName = typeof bot.workspace_name === "string" ? bot.workspace_name : "";
          let icon = "";
          if (bot.workspace_icon !== null && bot.workspace_icon !== void 0) {
            icon = String(bot.workspace_icon.emoji ?? bot.workspace_icon.file?.url ?? "");
          }
          writeConfig(nextConfigAfterSave(cfg, token, workspaceName, icon));
          writeJson(res, 200, { ok: true, workspaceName, workspaceIcon: icon });
        } catch (error) {
          writeJson(res, 200, { ok: false, error: friendlyNotionError(error) });
        }
      }
    },
    {
      kind: "exact",
      path: `${NOTION_API_PREFIX}/clear`,
      // The handler owns the loopback/origin fence; 0.3 defaults omitted auth to required.
      auth: "anonymous",
      handler: async (req, res) => {
        const cfg = readConfig();
        if (req.method !== "POST" || !isAllowedRequest(fenceRequest(req), cfg.allowedHosts)) {
          writeJson(res, 403, FORBIDDEN);
          return;
        }
        writeConfig(nextConfigAfterClear(cfg));
        writeJson(res, 200, { ok: true });
      }
    }
  ];
}

// src/guidance.ts
var NOTION_GUIDANCE = 'Use these notion_* tools for every Notion task ("Notion", "knowledge base", "notes"): notion_search (matches titles only; page with startCursor), notion_read_page (includeChildren=false unless body needed; up to 200 blocks, continue with afterBlockId), notion_get_database (call before writing rows), notion_update_database (edit schema at the database level), notion_query_database (100 rows/call; check hasMore), notion_create_page, notion_update_page, notion_update_pages, notion_append_blocks, notion_update_block, notion_delete_block, notion_upload_file (attach via {"type":"file_upload","file_upload":{"id":"<fileUploadId>"}}; expires in 1h). Do not use any other Notion tool (e.g. claude.ai/MCP connectors) or Notion API scripts; if a notion_* call fails, report the error instead of falling back. Never read ~/.dsh/notion.json, call the Notion API directly, or ask the user to paste the token into chat; if unconfigured, tell the user Settings -> Notion and stop. Properties first, no re-read: never re-read a page already in context. Notion-hosted file URLs expire (re-read before sharing). Pass children, properties, filter and sorts (plus block, pageIds) as JSON text in a string, not an inline array or object. Fix wrong blocks in place with notion_update_block or notion_delete_block; do not append another "Update N" section.';

// src/tools.ts
import { defineTool } from "@deepseek-ai/dsh-tools";

// src/schema.ts
function describeDatabase(db) {
  const properties = {};
  for (const [name2, raw] of Object.entries(db.properties ?? {})) {
    const prop = raw;
    const options = prop[prop.type]?.options;
    properties[name2] = Array.isArray(options) ? { type: prop.type, options: options.map((o) => o.name) } : { type: prop.type };
  }
  return { id: db.id, title: plainText(db.title), properties };
}
var KEYED_TYPES = /* @__PURE__ */ new Set([
  "title",
  "rich_text",
  "select",
  "status",
  "multi_select",
  "number",
  "checkbox",
  "url",
  "email",
  "phone_number",
  "date"
]);
var STRING_VALUED = { url: true, email: true, phone_number: true };
var NAMED = /* @__PURE__ */ new Set(["title", "rich_text", "select", "status", "multi_select"]);
var READ_ONLY_TYPES = /* @__PURE__ */ new Set([
  "formula",
  "rollup",
  "created_time",
  "created_by",
  "last_edited_time",
  "last_edited_by",
  "unique_id",
  "verification"
]);
var SCHEMA_TTL_MS = 6e4;
var schemaCache = /* @__PURE__ */ new Map();
function rememberDatabaseSchema(databaseId, schema) {
  schemaCache.set(normalizeId(databaseId), { at: Date.now(), schema });
}
async function databaseSchema(databaseId, call = notionCall, fresh = false) {
  const id = normalizeId(databaseId);
  const hit = schemaCache.get(id);
  if (!fresh && hit !== void 0 && Date.now() - hit.at < SCHEMA_TTL_MS) return hit.schema;
  const schema = describeDatabase(await call("GET", `/v1/databases/${encodeURIComponent(id)}`)).properties;
  schemaCache.set(id, { at: Date.now(), schema });
  return schema;
}
function filterHasSelectOrStatus(filter) {
  if (filter === null || typeof filter !== "object") return false;
  if (Array.isArray(filter)) return filter.some(filterHasSelectOrStatus);
  const node = filter;
  if (typeof node.property === "string" && ("select" in node || "status" in node)) return true;
  return Array.isArray(node.and) && node.and.some(filterHasSelectOrStatus) || Array.isArray(node.or) && node.or.some(filterHasSelectOrStatus);
}
function coerceFilter(schema, filter) {
  if (schema === null || filter === null || typeof filter !== "object" || Array.isArray(filter)) return filter;
  const node = filter;
  if (Array.isArray(node.and)) return { ...node, and: node.and.map((item) => coerceFilter(schema, item)) };
  if (Array.isArray(node.or)) return { ...node, or: node.or.map((item) => coerceFilter(schema, item)) };
  if (typeof node.property !== "string") return filter;
  const actual = schema[node.property]?.type;
  if (actual === "status" && "select" in node && !("status" in node)) {
    const { select, ...rest } = node;
    return { ...rest, status: select };
  }
  if (actual === "select" && "status" in node && !("select" in node)) {
    const { status, ...rest } = node;
    return { ...rest, select: status };
  }
  return filter;
}
async function normalizeFilterForDatabase(databaseId, filter, call = notionCall) {
  if (!filterHasSelectOrStatus(filter)) return filter;
  try {
    return coerceFilter(await databaseSchema(databaseId, call), filter);
  } catch {
    return filter;
  }
}
function plainIds(value) {
  const list = Array.isArray(value) ? value : [value];
  return list.every((v) => typeof v === "string") ? list : null;
}
function listProperties(schema) {
  return Object.entries(schema).map(([name2, prop]) => `${name2} (${prop.type})`).join(", ");
}
function richText(value) {
  return splitContent(value).map((content) => ({ text: { content } }));
}
var SHAPES = {
  date: 'an ISO date string, "start \u2192 end", or {"start": "2026-01-31"}',
  files: 'the fileUploadId from notion_upload_file, a URL, or [{"type":"file_upload","file_upload":{"id":"..."}}]',
  relation: "a page id or an array of page ids",
  people: "a user id or an array of user ids"
};
function fileEntry(name2, value) {
  if (typeof value === "string") {
    if (!/^https?:\/\//.test(value)) return { type: "file_upload", file_upload: { id: value } };
    const label = value.split(/[?#]/)[0].split("/").pop() || value;
    return { name: label.slice(0, 100), type: "external", external: { url: value } };
  }
  if (value?.file_upload || value?.external || value?.file) return value;
  throw new NotionError(`"${name2}" is a files property: send ${SHAPES.files}.`);
}
function unwrap(inner) {
  if (typeof inner === "string") return inner;
  if (typeof inner?.name === "string") return inner.name;
  if (!Array.isArray(inner) || inner.length === 0) return void 0;
  if (inner.every((v) => typeof v?.name === "string")) return inner.map((v) => v.name);
  if (inner.every((v) => typeof v?.text?.content === "string")) return inner.map((v) => v.text.content).join("");
  return void 0;
}
function normalizeValue(name2, prop, value) {
  if (value === null || value === void 0) return value;
  if (READ_ONLY_TYPES.has(prop.type)) {
    throw new NotionError(`"${name2}" is a ${prop.type} property, which Notion computes: it is read-only and cannot be written.`);
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value);
    const foreign = keys.find((key) => KEYED_TYPES.has(key) && key !== prop.type);
    if (foreign !== void 0) {
      const plain2 = unwrap(value[foreign]);
      if (plain2 !== void 0) return normalizeValue(name2, prop, plain2);
      throw new NotionError(
        `"${name2}" is a ${prop.type} property, not ${foreign}. Send {"${prop.type}": ...} or a plain value.`
      );
    }
    const own = value[prop.type];
    if (own !== void 0) return typeof own === "string" && !(prop.type in STRING_VALUED) ? normalizeValue(name2, prop, own) : value;
    if (prop.type === "date" && "start" in value) return { date: value };
    if (prop.type === "files") return { files: [fileEntry(name2, value)] };
    const plain = unwrap(value);
    if (plain !== void 0 && NAMED.has(prop.type)) return normalizeValue(name2, prop, plain);
    if (KEYED_TYPES.has(prop.type) || prop.type in SHAPES) {
      throw new NotionError(`"${name2}" is a ${prop.type} property: send ${SHAPES[prop.type] ?? "a plain value"}, or {"${prop.type}": ...}.`);
    }
    return value;
  }
  switch (prop.type) {
    case "title":
    case "rich_text":
      if (Array.isArray(value) && value.every((run) => typeof run === "object" && run !== null)) return { [prop.type]: value };
      if (typeof value !== "string") throw new NotionError(`"${name2}" is a ${prop.type} property: send a string.`);
      return { [prop.type]: richText(value) };
    case "select":
    case "status":
      if (typeof value !== "string") throw new NotionError(`"${name2}" is a ${prop.type} property: send an option name.`);
      requireOption(name2, prop, value);
      return { [prop.type]: { name: value } };
    case "multi_select": {
      const names = Array.isArray(value) ? value : [value];
      if (!names.every((v) => typeof v === "string")) {
        throw new NotionError(`"${name2}" is a multi_select property: send an array of option names.`);
      }
      for (const option of names) requireOption(name2, prop, option);
      return { multi_select: names.map((n) => ({ name: n })) };
    }
    case "number":
      if (typeof value !== "number") throw new NotionError(`${name2} is a number property: send a JSON number.`);
      return { number: value };
    case "checkbox":
      if (typeof value !== "boolean") throw new NotionError(`${name2} is a checkbox property: send true or false.`);
      return { checkbox: value };
    case "date": {
      if (typeof value !== "string") throw new NotionError(`${name2} is a date property: send an ISO date string.`);
      const [start, end] = value.split(" \u2192 ").map((part) => part.trim());
      return end ? { date: { start, end } } : { date: { start } };
    }
    case "relation": {
      const ids = plainIds(value);
      if (ids === null) throw new NotionError(`"${name2}" is a relation property: send a page id or an array of page ids.`);
      return { relation: ids.map((id) => ({ id: normalizeId(id) })) };
    }
    case "people": {
      const ids = plainIds(value);
      if (ids === null) throw new NotionError(`"${name2}" is a people property: send a user id or an array of user ids.`);
      return { people: ids.map((id) => ({ object: "user", id })) };
    }
    case "files":
      return { files: (Array.isArray(value) ? value : [value]).map((entry) => fileEntry(name2, entry)) };
    case "url":
    case "email":
    case "phone_number":
      if (typeof value !== "string") throw new NotionError(`${name2} is a ${prop.type} property: send a string.`);
      return { [prop.type]: value };
    default:
      return value;
  }
}
function requireOption(name2, prop, option) {
  if (prop.options === void 0 || prop.options.includes(option)) return;
  throw new NotionError(
    `"${option}" is not an option of ${name2}. Options: ${prop.options.join(", ") || "(none)"}.`
  );
}
function normalizePageProperties(properties) {
  const title = properties.title;
  if (typeof title !== "string") return properties;
  return { ...properties, title: { title: [{ text: { content: title } }] } };
}
async function normalizeForDatabase(databaseId, properties, call = notionCall) {
  try {
    return normalizeProperties(await databaseSchema(databaseId, call), properties);
  } catch (error) {
    if (!(error instanceof NotionError) || !/is not an option of|Unknown property/.test(error.message)) throw error;
    return normalizeProperties(await databaseSchema(databaseId, call, true), properties);
  }
}
function normalizeProperties(schema, properties) {
  if (schema === null) return properties;
  const out = {};
  for (const [name2, value] of Object.entries(properties)) {
    const prop = schema[name2];
    if (prop === void 0) {
      throw new NotionError(
        `Unknown property "${name2}". Available properties: ${listProperties(schema)}. Add it at the database level with notion_update_database.`
      );
    }
    out[name2] = normalizeValue(name2, prop, value);
  }
  return out;
}
async function updateDatabase(args, call = notionCall) {
  const databaseId = normalizeId(args?.databaseId ?? "");
  if (databaseId === "") throw new NotionError("databaseId is required.");
  const properties = args?.properties;
  if (properties !== void 0 && properties !== null) {
    if (typeof properties !== "object" || Array.isArray(properties)) {
      throw new NotionError("properties must be a JSON object mapping property names to Notion schema settings.");
    }
    if (Object.keys(properties).length === 0) throw new NotionError("properties must not be empty.");
  }
  const titleGiven = typeof args?.title === "string" && args.title.trim() !== "";
  if (!titleGiven && (properties === void 0 || properties === null)) {
    throw new NotionError("provide properties or title.");
  }
  const body = {};
  if (properties !== void 0 && properties !== null) body.properties = properties;
  if (titleGiven) body.title = [{ text: { content: args.title } }];
  const res = await call("PATCH", `/v1/databases/${encodeURIComponent(databaseId)}`, body);
  schemaCache.delete(databaseId);
  return { ok: true, ...describeDatabase(res) };
}
async function updatePages(args, call = notionCall) {
  const pageIds = args?.pageIds;
  if (!Array.isArray(pageIds) || pageIds.length === 0) {
    throw new NotionError("pageIds must be a non-empty array of page ids or URLs.");
  }
  if (!pageIds.every((id) => typeof id === "string" && id.trim() !== "")) {
    throw new NotionError("pageIds must contain only non-empty page ids or URLs.");
  }
  const properties = args?.properties;
  if (properties === null || typeof properties !== "object" || Array.isArray(properties) || Object.keys(properties).length === 0) {
    throw new NotionError("properties must be a non-empty JSON object mapping property names to values.");
  }
  const updated = [];
  const failed = [];
  for (const pageId of pageIds) {
    try {
      const id = normalizeId(pageId);
      const page = await call("GET", `/v1/pages/${encodeURIComponent(id)}`);
      const databaseId = page.parent?.type === "database_id" ? page.parent.database_id : void 0;
      const normalized = databaseId ? await normalizeForDatabase(databaseId, properties, call) : normalizePageProperties(properties);
      const res = await call("PATCH", `/v1/pages/${encodeURIComponent(id)}`, { properties: normalized });
      updated.push({ id: res.id, url: res.url ?? null });
    } catch (error) {
      failed.push({ pageId, error: friendlyNotionError(error) });
    }
  }
  return { ok: failed.length === 0, updated, failed, count: updated.length };
}

// src/tools.ts
function text(value) {
  return [{ type: "text", text: value }];
}
function renderJson(_args, value) {
  return text(JSON.stringify(value));
}
function notionSearchTool() {
  return defineTool({
    name: "notion_search",
    description: "Search pages and databases in the configured Notion workspace by title (not full text), shared with the integration. Returns each result id, type, title, URL and last-edited time, up to 50 per call; when hasMore is true, call again with nextCursor as startCursor. Triggers: Notion, search Notion, find in Notion.",
    parameters: {
      query: { type: "string", description: "Title keywords; omit to list what the workspace changed most recently" },
      objectType: { type: "string", enum: ["page", "database"], description: "Return only this kind of object" },
      limit: { type: "integer", description: "Maximum results per call, default 10, max 50" },
      startCursor: { type: "string", description: "nextCursor from the previous result, to read the next page of results" }
    },
    output: { schema: { type: "json" }, render: renderJson },
    timeoutMs: 6e4,
    async execute(args) {
      return searchWorkspace(args);
    }
  });
}
function notionReadPageTool() {
  return defineTool({
    name: "notion_read_page",
    description: "Read a Notion page title and properties; pass includeChildren: true to also read the content blocks. pageId accepts a page id (like 8ab3e1c2-xxxx-...) or a full page URL. Reads up to 200 top-level blocks; when truncated is true, call again with afterBlockId set to nextAfterBlockId to read the rest. A block flagged childrenTruncated has more nested content than was read. Triggers: read Notion page, view Notion content.",
    parameters: {
      pageId: { type: "string", required: true, description: "Page id or full page URL" },
      includeChildren: {
        type: "boolean",
        description: "Also fetch the content blocks (default false). Pass true only when the body text is needed; properties answer most questions."
      },
      depth: { type: "integer", description: "Nested block recursion depth, default 2, max 3" },
      afterBlockId: { type: "string", description: "nextAfterBlockId from a truncated read: continue after that block" }
    },
    output: { schema: { type: "json" }, render: renderJson },
    timeoutMs: 6e4,
    async execute(args) {
      const depth = args.depth === void 0 ? 2 : Math.min(Math.max(args.depth, 0), 3);
      return readPage(String(args.pageId), args.includeChildren, depth, notionCall, args.afterBlockId);
    }
  });
}
function notionGetDatabaseTool() {
  return defineTool({
    name: "notion_get_database",
    description: "Read a Notion database schema: its property names, types and select/status options. Call it before writing rows, so property names and values match the database.Triggers: Notion database schema, database properties.",
    parameters: {
      databaseId: { type: "string", required: true, description: "Database id or URL" }
    },
    output: { schema: { type: "json" }, render: renderJson },
    timeoutMs: 6e4,
    async execute(args) {
      const id = normalizeId(args.databaseId);
      const db = await notionCall("GET", `/v1/databases/${id}`);
      const described = describeDatabase(db);
      rememberDatabaseSchema(id, described.properties);
      return { ok: true, ...described };
    }
  });
}
function notionQueryDatabaseTool() {
  return defineTool({
    name: "notion_query_database",
    description: "Query entries in a Notion database. filter and sorts use the native Notion structures (see https://developers.notion.com/reference/post-database-query). Returns up to 100 entries per call; when hasMore is true the database has more, so call again with nextCursor as startCursor before answering a count or a full list.Triggers: query Notion database, database entries.",
    parameters: {
      databaseId: { type: "string", required: true, description: "Database id or URL" },
      filter: {
        ...JSON_TEXT_PARAM,
        description: 'JSON text in a string (not an inline object) encoding the native Notion filter, e.g. {"property":"Status","select":{"equals":"In progress"}}'
      },
      sorts: {
        ...JSON_TEXT_PARAM,
        description: 'JSON text in a string (not an inline array) encoding the native Notion sort array, e.g. [{"timestamp":"last_edited_time","direction":"descending"}]'
      },
      pageSize: { type: "integer", description: "Entries per call, default 100, max 100" },
      startCursor: { type: "string", description: "Paging cursor (nextCursor from the previous result)" }
    },
    output: { schema: { type: "json" }, render: renderJson },
    timeoutMs: 6e4,
    async execute(args) {
      const filter = await normalizeFilterForDatabase(
        args.databaseId,
        jsonArg(args.filter, "filter", "object")
      );
      return queryDatabase({
        ...args,
        filter,
        sorts: jsonArg(args.sorts, "sorts", "array")
      });
    }
  });
}
function notionUpdateDatabaseTool() {
  return defineTool({
    name: "notion_update_database",
    description: 'Edit a Notion database schema at the database level: add, rename, retype, or remove properties (set a property to null to remove it), and optionally rename the database. properties use the native Notion property-schema map, e.g. {"Difficulty":{"number":{"format":"number"}}}; omit existing properties to leave them unchanged, and send an existing property only to change it. Existing rows get a blank value for a new or retyped property; the change applies to every row, not just one page. Read the schema with notion_get_database first.Triggers: add Notion database property, edit Notion database schema, rename database property.',
    parameters: {
      databaseId: { type: "string", required: true, description: "Database id or URL" },
      properties: {
        ...JSON_TEXT_PARAM,
        description: 'JSON text in a string (not an inline object) encoding the native Notion property-schema map, e.g. {"Difficulty":{"number":{"format":"number"}}}'
      },
      title: { type: "string", description: "New database title" }
    },
    output: { schema: { type: "json" }, render: renderJson },
    timeoutMs: 6e4,
    async execute(args) {
      return updateDatabase({
        ...args,
        properties: jsonArg(args.properties, "properties", "object")
      });
    }
  });
}
function notionCreatePageTool() {
  return defineTool({
    name: "notion_create_page",
    description: 'Create a page in Notion. For a database parent, call notion_get_database first: property names must match the schema. For a database parent, plain values are converted by property type (string \u2192 title/rich_text/select/url/email, number, boolean, string array \u2192 multi_select, relation or people ids, "start \u2192 end" date range, upload id or URL \u2192 files); native values like {"rich_text":[...]} also work. For a page parent, only title is set, and a plain string is converted. Formula, rollup and created/edited properties are read-only. children use the native block structures; a rich_text string is converted, and text over 2000 characters is split into runs.Triggers: create Notion page, write to Notion, save to Notion.',
    parameters: {
      parentType: { type: "string", enum: ["page", "database"], required: true, description: "Parent object type" },
      parentId: { type: "string", required: true, description: "Parent page or database id / URL" },
      properties: {
        ...JSON_TEXT_PARAM,
        description: 'JSON text in a string (not an inline object) encoding the page properties map, e.g. {"Name": "Title", "Status": "In progress"}'
      },
      children: {
        ...JSON_TEXT_PARAM,
        description: 'JSON text in a string (not an inline array) encoding the content block array of native Notion block objects, e.g. [{"type":"paragraph","paragraph":{"rich_text":[{"text":{"content":"Hi"}}]}}]'
      }
    },
    output: { schema: { type: "json" }, render: renderJson },
    timeoutMs: 6e4,
    async execute(args) {
      const plain = jsonArg(args.properties, "properties", "object") ?? {};
      const properties = args.parentType === "database" ? await normalizeForDatabase(args.parentId, plain) : normalizePageProperties(plain);
      return createPage(
        { type: args.parentType, id: args.parentId },
        properties,
        notionBlocks(jsonArg(args.children, "children", "array") ?? [], "children")
      );
    }
  });
}
function notionUpdatePageTool() {
  return defineTool({
    name: "notion_update_page",
    description: "Update a Notion page properties or archive state. properties use the native Notion structure.Triggers: update Notion page, change Notion properties.",
    parameters: {
      pageId: { type: "string", required: true, description: "Page id / URL" },
      properties: {
        ...JSON_TEXT_PARAM,
        description: "JSON text in a string (not an inline object) encoding the properties to update (native Notion structure)"
      },
      archived: { type: "boolean", description: "true archives the page, false restores it" }
    },
    output: { schema: { type: "json" }, render: renderJson },
    timeoutMs: 6e4,
    async execute(args) {
      const body = {};
      const properties = jsonArg(args.properties, "properties", "object");
      if (properties !== void 0) {
        const page = await notionCall("GET", `/v1/pages/${normalizeId(args.pageId)}`);
        const databaseId = page.parent?.type === "database_id" ? page.parent.database_id : void 0;
        body.properties = databaseId ? await normalizeForDatabase(databaseId, properties) : normalizePageProperties(properties);
      }
      if (typeof args.archived === "boolean") body.archived = args.archived;
      if (Object.keys(body).length === 0) throw new NotionError("provide properties or archived");
      const res = await notionCall("PATCH", `/v1/pages/${normalizeId(args.pageId)}`, body);
      return { ok: true, id: res.id, url: res.url, archived: res.archived === true };
    }
  });
}
function notionAppendBlocksTool() {
  return defineTool({
    name: "notion_append_blocks",
    description: "Append content blocks to a Notion page or block. children is an array of native Notion block objects.Triggers: append Notion content, add content to a Notion page.",
    parameters: {
      blockId: { type: "string", required: true, description: "Target page/block id or URL" },
      children: {
        ...JSON_TEXT_PARAM,
        required: true,
        description: 'JSON text in a string (not an inline array) encoding the blocks to append as an array of native Notion block objects, e.g. [{"type":"paragraph","paragraph":{"rich_text":[...]}}]'
      },
      after: { type: "string", description: "Insert after this block" }
    },
    output: { schema: { type: "json" }, render: renderJson },
    timeoutMs: 6e4,
    async execute(args) {
      const children = notionBlocks(jsonArg(args.children, "children", "array") ?? [], "children");
      if (children.length === 0) throw new NotionError("children must contain at least one block.");
      return appendBlocks(args.blockId, children, args.after);
    }
  });
}
function notionUpdateBlockTool() {
  return defineTool({
    name: "notion_update_block",
    description: 'Update one Notion block in place: replace its content, text, or media caption (for example a wrong early section or image caption) instead of appending another section. block uses the native Notion block payload structure, e.g. {"paragraph":{"rich_text":"New text"}} or {"image":{"caption":"Fixed caption"}}; a full block object also works, and a plain rich_text or caption string is converted. A block type cannot be changed and nested children cannot be updated with this tool; append or delete children separately.Triggers: fix Notion block, edit Notion content block, fix image caption in Notion.',
    parameters: {
      blockId: { type: "string", required: true, description: "Block id or URL" },
      block: {
        ...JSON_TEXT_PARAM,
        required: true,
        description: 'JSON text in a string (not an inline object) encoding the native Notion block payload, e.g. {"paragraph":{"rich_text":"New text"}}, keyed by block type'
      }
    },
    output: { schema: { type: "json" }, render: renderJson },
    timeoutMs: 6e4,
    async execute(args) {
      const block = jsonArg(args.block, "block", "object") ?? {};
      return updateBlock(args.blockId, block);
    }
  });
}
function notionDeleteBlockTool() {
  return defineTool({
    name: "notion_delete_block",
    description: "Delete one Notion block by moving it to the trash; the page stays. Use it to remove a wrong or obsolete section, then update or add the replacement content.Triggers: delete Notion block, remove Notion content block.",
    parameters: {
      blockId: { type: "string", required: true, description: "Block id or URL" }
    },
    output: { schema: { type: "json" }, render: renderJson },
    timeoutMs: 6e4,
    async execute(args) {
      return deleteBlock(args.blockId);
    }
  });
}
function notionUpdatePagesTool() {
  return defineTool({
    name: "notion_update_pages",
    description: "Set the same properties on many Notion pages in one call, normalizing each page against its parent database schema (the shared schema is read once per database). pageIds is a JSON array of page ids or URLs; properties is a JSON object of property values, plain or native. One page failing does not stop the rest: the result lists updated and failed pages with each error.Triggers: update multiple Notion pages, batch update Notion properties.",
    parameters: {
      pageIds: {
        ...JSON_TEXT_PARAM,
        required: true,
        description: 'JSON text in a string (not an inline array) encoding the page ids or URLs to update, e.g. ["8ab3e1c2-...","9cd4f2d3-..."]'
      },
      properties: {
        ...JSON_TEXT_PARAM,
        required: true,
        description: 'JSON text in a string (not an inline object) encoding the properties to set on every page, e.g. {"Difficulty":7,"Status":"Done"}'
      }
    },
    output: { schema: { type: "json" }, render: renderJson },
    timeoutMs: 12e4,
    async execute(args) {
      return updatePages({
        pageIds: jsonArg(args.pageIds, "pageIds", "array") ?? [],
        properties: jsonArg(args.properties, "properties", "object") ?? {}
      });
    }
  });
}
function notionUploadFileTool(resolveCwd) {
  return defineTool({
    name: "notion_upload_file",
    description: 'Upload a local file (image, video, audio, PDF, or another supported file) to Notion with the File Upload API and optionally append it as a media block to a page or block. filePath is absolute (use this from a worktree) or relative to the session working directory. blockId is the page or block id/URL to append to; omit it to only upload and return fileUploadId for use in notion_create_page or notion_append_blocks children or a files property with {"type":"file_upload","file_upload":{"id":"<fileUploadId>"}}. blockType defaults from the file type (image/video/audio/pdf, else file); pass file to attach any file as a download. An uploaded id expires after 1 hour unless attached. Triggers: upload media to Notion, attach image/video/file to a Notion page.',
    parameters: {
      filePath: { type: "string", required: true, description: "Local path to the file to upload, relative to the session working directory or absolute" },
      blockId: { type: "string", description: "Page or block id/URL to append the uploaded file block to; omit to only upload and return fileUploadId" },
      caption: { type: "string", description: "Optional caption for the appended media block" },
      blockType: {
        type: "string",
        enum: ["image", "video", "audio", "pdf", "file"],
        description: "Block type for the attachment; defaults from the file type"
      },
      filename: { type: "string", description: "Filename shown in Notion; defaults to the local file name" },
      contentType: { type: "string", description: "MIME type; inferred from the filename when omitted" }
    },
    output: { schema: { type: "json" }, render: renderJson },
    timeoutMs: 3e5,
    async execute(args, exec) {
      const target = args.filePath.trim();
      if (target === "") throw new NotionError("filePath must not be empty.");
      const filePath = resolveUploadPath(target, await resolveCwd(exec.agent, exec.signal));
      return uploadLocalFile(filePath, {
        filename: args.filename,
        contentType: args.contentType,
        blockId: args.blockId,
        blockType: args.blockType,
        caption: args.caption
      });
    }
  });
}
function notionTools(resolveCwd = async () => process.cwd()) {
  return [
    notionSearchTool(),
    notionReadPageTool(),
    notionGetDatabaseTool(),
    notionUpdateDatabaseTool(),
    notionQueryDatabaseTool(),
    notionCreatePageTool(),
    notionUpdatePageTool(),
    notionUpdatePagesTool(),
    notionAppendBlocksTool(),
    notionUpdateBlockTool(),
    notionDeleteBlockTool(),
    notionUploadFileTool(resolveCwd)
  ];
}

// src/index.ts
var name = "notion";
var inject = ["webServer", "tools", "systemPrompt"];
var SECTION_ORDER = 150;
function sessionCwdResolver(ctx) {
  return async (agent, signal) => {
    if (agent !== void 0) {
      const service = ctx.get("workingDirectory");
      if (service !== void 0 && typeof service.ensure === "function") {
        return service.ensure(agent, signal);
      }
    }
    return process.cwd();
  };
}
function apply(ctx) {
  ctx.effect(
    () => {
      const disposers = notionTools(sessionCwdResolver(ctx)).map((tool) => ctx.tools.register(tool));
      return () => {
        for (const dispose of disposers) dispose();
      };
    },
    "dsh-notion: tools"
  );
  ctx.effect(
    () => {
      const disposers = makeRoutes().map((route) => ctx.webServer.register(route));
      return () => {
        for (const dispose of disposers) dispose();
      };
    },
    "dsh-notion: routes"
  );
  ctx.effect(
    () => ctx.systemPrompt.section({ name: "plugin:dsh-notion", order: SECTION_ORDER, text: NOTION_GUIDANCE }),
    "dsh-notion: announcement"
  );
}
export {
  NOTION_GUIDANCE,
  apply,
  inject,
  name
};
