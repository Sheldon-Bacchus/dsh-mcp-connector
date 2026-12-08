/**
 * 外部 MCP 配置发现（宿主机 / 其他 Agent 的只读白名单扫描）与导入载荷构造。
 *
 * 设计要点：
 *   - **只读**：仅读取显式白名单里的固定路径，绝不递归扫描主目录、绝不写入任何外部配置。
 *   - **脱敏**：对外候选清单一律不返回原始 env / headers 值，也不返回带查询凭据的完整 URL；
 *     真实配置只在本进程内按 (sourceId, name) 重新解析，绝不通过前端往返明文密钥。
 *   - **零硬依赖**：`js-yaml` 与 `@deepseek-ai/cordis-plugin-include` 只在运行时动态可选加载，
 *     缺失时降级到内置的最小 YAML 子集解析器并返回一条可读 warning，
 *     以免 Desktop 安装期的依赖闭包校验失败。
 *
 * 借鉴（均为 MIT 许可，逻辑按本仓库的形态重写，未直接复制文件）：
 *   - YunzhouLi-hub/dsh-overall-mcp · lib/scanner.js
 *     （Copyright (c) 2026 dsh-overall-mcp contributors，MIT）：宿主白名单路径表、
 *     多形态 JSON 提取（mcpServers / servers / mcp.servers / projects.*.mcpServers）、
 *     Codex TOML 的 `[mcp_servers.*]` 与内联 `env = { ... }` 提取、Gemini 的 `httpUrl`。
 *   - ArvinQi/dsh-mcp · lib/cordis-servers.js
 *     （Copyright (c) 2026 Arvin.qi，MIT）：`cordis.patch.yml` 分层读取、
 *     按 id 覆盖计算有效条目、`!!js` 动态表达式的识别与 `containsJsExpr` 语义。
 *
 * @module dsh-mcp-connector/external-mcp-scan
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';
import { slugServerName } from './util.js';

const tZh = createTranslator(DEFAULT_LOCALE);

/** 组合里声明单个 MCP Server 行的包名（与 dsh-mcp-client 保持一致）。 */
export const MCP_CLIENT_ROW_NAMES = new Set(['@deepseek-ai/dsh-mcp-client', 'dsh-mcp-client']);

/** 每个 Cordis 用户 patch 层的文件名。 */
export const PATCH_FILE_NAME = 'cordis.patch.yml';

/** 可导入性判定结果的稳定代码（UI 与工具层据此翻译，绝不返回人类文案）。 */
export const EXTERNAL_SKIP_REASONS = Object.freeze({
  notFound: 'not-found',
  ambiguous: 'ambiguous',
  alreadyManaged: 'already-managed',
  hostConflict: 'host-conflict',
  jsExpression: 'js-expression',
  unusableConfig: 'unusable-config',
  insecureUrl: 'insecure-url',
  duplicateName: 'duplicate-name',
});

/** 来源 App 的稳定标识 → 展示名（展示名由调用方按语言翻译）。 */
export const EXTERNAL_SOURCE_APPS = Object.freeze({
  'dsh-session': 'DSH 会话级 MCP',
  'dsh-workspace': 'DSH 工作区 .mcp.json',
  'dsh-cordis': 'DSH cordis.patch.yml',
  'dsh-loader': 'DSH 运行时已挂载',
  'claude-code': 'Claude Code',
  'claude-desktop': 'Claude Desktop',
  cursor: 'Cursor',
  vscode: 'VS Code',
  'vscode-insiders': 'VS Code Insiders',
  windsurf: 'Windsurf',
  'gemini-cli': 'Gemini CLI',
  'codex-cli': 'Codex CLI',
});

/* ───────────────────────────── 最小 YAML 子集解析 ───────────────────────────── */

/** 去掉行尾注释：忽略引号内（含 `\"` 转义）与 `#` 前无空白的写法。 */
function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble && ch === '\\') { i += 1; continue; }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

/** 找到深度 0、引号外（含 `\"` 转义）、后接空白或行尾的冒号。 */
function findColon(text) {
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inDouble && ch === '\\') { i += 1; continue; }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === '[' || ch === '{') depth += 1;
      else if (ch === ']' || ch === '}') depth -= 1;
      else if (ch === ':' && depth === 0) {
        const next = text[i + 1];
        if (next === undefined || next === ' ' || next === '\t') return i;
      }
    }
  }
  return -1;
}

/** 按顶层分隔符切分（忽略引号与括号内的分隔符，支持 `\"` 转义）。 */
function splitTopLevel(text, separator = ',') {
  const parts = [];
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inDouble && ch === '\\') { i += 1; continue; }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === '[' || ch === '{') depth += 1;
      else if (ch === ']' || ch === '}') depth -= 1;
      else if (ch === separator && depth === 0) {
        parts.push(text.slice(start, i));
        start = i + 1;
      }
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** 解析一个 YAML 标量：引号、`!!js`、内联数组/对象、布尔、数字、null。 */
export function parseYamlScalar(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return undefined;
  if (text.startsWith('!!js')) {
    // `!!js` 由 Loader 在条目激活时求值；这里只保留源码，导入时不能当作数据。
    return { __jsExpr: text.slice(4).trim() };
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try { return JSON.parse(text); } catch { return text.slice(1, -1); }
  }
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null' || text === '~') return null;
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  if (text.startsWith('[') && text.endsWith(']')) {
    const items = splitTopLevel(text.slice(1, -1)).map((part) => parseYamlScalar(part)).filter((value) => value !== undefined);
    return items;
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const out = {};
    for (const pair of splitTopLevel(text.slice(1, -1))) {
      const colon = findColon(pair);
      if (colon < 0) continue;
      const key = parseYamlScalar(pair.slice(0, colon));
      out[String(key)] = parseYamlScalar(pair.slice(colon + 1));
    }
    return out;
  }
  return text;
}

/**
 * 解析 Cordis patch 文件所需的 YAML 子集：块序列、块映射、标量、内联集合、块标量与注释。
 *
 * 这是 `js-yaml` 不可用时的降级通道，只保证「DECLARED / `!!js` / config 树」这些
 * 扫描真正需要的形状正确；不做锚点、别名、多文档等 YAML 特性。
 * @param {string} text 文件内容
 * @returns {unknown} 解析结果（顶层通常是数组）
 */
export function parseYamlSubset(text) {
  const rows = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    if (/^\s*#/.test(rawLine)) continue;
    const withoutComment = stripComment(rawLine);
    if (!withoutComment.trim()) continue;
    const indent = withoutComment.match(/^[ \t]*/)[0].replace(/\t/g, '  ').length;
    rows.push({ indent, text: withoutComment.trim() });
  }
  if (rows.length === 0) return null;
  let cursor = 0;
  const isSeqRow = (row) => row.text === '-' || row.text.startsWith('- ');

  /** 引号是否仍未闭合（YAML 允许引号标量跨行折叠；双引号跳过 `\"` 转义）。 */
  const openQuote = (text) => {
    const quote = text[0];
    if (quote !== '"' && quote !== "'") return '';
    let closed = false;
    for (let i = 1; i < text.length; i += 1) {
      const ch = text[i];
      if (quote === '"' && ch === '\\') { i += 1; continue; }
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") { i += 1; continue; }
        closed = true;
      }
    }
    return closed ? '' : quote;
  };

  /** 折叠跨行的引号标量：行尾反斜杠是显式续行（不加空格）。 */
  function foldQuoted(valueText, indent) {
    let text = valueText;
    while (openQuote(text) && cursor < rows.length && rows[cursor].indent > indent) {
      const next = rows[cursor].text;
      cursor += 1;
      text = /\\$/.test(text) ? text.replace(/\\$/, '') + next : text + ' ' + next;
    }
    return text;
  }

  function parseBlockScalar(indent) {
    const captured = [];
    const blockIndent = cursor < rows.length ? rows[cursor].indent : indent + 2;
    while (cursor < rows.length && rows[cursor].indent >= blockIndent) {
      captured.push(rows[cursor].text);
      cursor += 1;
    }
    return captured.join('\n');
  }

  function parseNode(indent) {
    if (cursor >= rows.length) return null;
    if (rows[cursor].indent < indent) return null;
    const base = rows[cursor].indent;
    return isSeqRow(rows[cursor]) ? parseSequence(base) : parseMapping(base);
  }

  function parseMapping(indent) {
    const out = {};
    while (cursor < rows.length && rows[cursor].indent === indent && !isSeqRow(rows[cursor])) {
      const row = rows[cursor];
      const colon = findColon(row.text);
      if (colon < 0) { cursor += 1; continue; }
      const key = String(parseYamlScalar(row.text.slice(0, colon)));
      const valueText = row.text.slice(colon + 1).trim();
      cursor += 1;
      if (valueText === '') {
        out[key] = cursor < rows.length && rows[cursor].indent > indent ? parseNode(rows[cursor].indent) : null;
        continue;
      }
      if (/^[|>][+-]?$/.test(valueText)) { out[key] = parseBlockScalar(indent); continue; }
      out[key] = parseYamlScalar(foldQuoted(valueText, indent));
    }
    return out;
  }

  function parseSequence(indent) {
    const out = [];
    while (cursor < rows.length && rows[cursor].indent === indent && isSeqRow(rows[cursor])) {
      const rest = rows[cursor].text.slice(1).trim();
      cursor += 1;
      if (!rest) {
        out.push(cursor < rows.length && rows[cursor].indent > indent ? parseNode(rows[cursor].indent) : null);
        continue;
      }
      const colon = findColon(rest);
      if (colon < 0) { out.push(parseYamlScalar(foldQuoted(rest, indent))); continue; }
      const item = {};
      const key = String(parseYamlScalar(rest.slice(0, colon)));
      const valueText = rest.slice(colon + 1).trim();
      if (valueText === '') {
        item[key] = cursor < rows.length && rows[cursor].indent > indent ? parseNode(rows[cursor].indent) : null;
      } else if (/^[|>][+-]?$/.test(valueText)) {
        item[key] = parseBlockScalar(indent);
      } else {
        item[key] = parseYamlScalar(foldQuoted(valueText, indent));
      }
      // 同一序列项里后续的映射键与首键同属一项。
      while (cursor < rows.length && rows[cursor].indent > indent && !isSeqRow(rows[cursor])) {
        const row = rows[cursor];
        const inner = findColon(row.text);
        if (inner < 0) { cursor += 1; continue; }
        const innerKey = String(parseYamlScalar(row.text.slice(0, inner)));
        const innerValue = row.text.slice(inner + 1).trim();
        cursor += 1;
        if (innerValue === '') {
          item[innerKey] = cursor < rows.length && rows[cursor].indent > row.indent ? parseNode(rows[cursor].indent) : null;
        } else if (/^[|>][+-]?$/.test(innerValue)) {
          item[innerKey] = parseBlockScalar(row.indent);
        } else {
          item[innerKey] = parseYamlScalar(foldQuoted(innerValue, row.indent));
        }
      }
      out.push(item);
    }
    return out;
  }

  // 顶层也可以是一个内联值（例如模板里的 `[]`）。
  if (!isSeqRow(rows[0]) && findColon(rows[0].text) < 0) return parseYamlScalar(rows[0].text);
  return parseNode(rows[0].indent);
}

/* ───────────────────────────── cordis.patch.yml 读取 ───────────────────────────── */

/** 任一层是否含 `!!js` 表达式（Loader 激活期求值，不能当数据导入）。 */
export function containsJsExpr(value) {
  if (Array.isArray(value)) return value.some((item) => containsJsExpr(item));
  if (value !== null && typeof value === 'object') {
    if (typeof value.__jsExpr === 'string') return true;
    return Object.values(value).some((item) => containsJsExpr(item));
  }
  return false;
}

/**
 * 解析 Cordis 依赖为可选：`js-yaml` 缺失时降级到内置子集解析器。
 *
 * 这里必须是动态 `import`：静态依赖会让 Desktop 安装期的依赖闭包校验失败。
 * @returns {Promise<{ parse: (text: string) => unknown, dialect: string, warning?: string }>}
 */
async function loadPatchParser(t = tZh) {
  let yaml;
  try {
    yaml = await import('js-yaml');
  } catch {
    return {
      parse: parseYamlSubset,
      dialect: 'builtin',
      warning: t('未找到可选依赖 js-yaml，cordis.patch.yml 使用内置 YAML 子集解析（仅支持扫描所需形状）'),
    };
  }
  let schema;
  try {
    const includeModule = await import('@deepseek-ai/cordis-plugin-include');
    schema = includeModule?.entryListSchema;
  } catch {
    schema = undefined;
  }
  return {
    dialect: schema === undefined ? 'js-yaml' : 'cordis-include',
    parse(text) {
      const parsed = schema === undefined ? yaml.load(text) : yaml.load(text, { schema });
      return parsed;
    },
  };
}

/**
 * 收集一个 patch 节点可能贡献的行：
 *   - `insert` 数组里的条目；
 *   - 自带 `name` + `config` 的条目；
 *   - 只带 `id` 的定向覆盖（`disabled` / 局部 `config`），它们是「有效状态」的来源。
 */
function collectRows(node, out) {
  if (Array.isArray(node)) {
    for (const item of node) collectRows(item, out);
    return;
  }
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node.insert)) {
    for (const row of node.insert) {
      if (row !== null && typeof row === 'object' && !Array.isArray(row)) out.push(row);
    }
  }
  const declares = typeof node.name === 'string' && node.config !== undefined;
  const overrides = typeof node.id === 'string'
    && !Array.isArray(node.insert)
    && (node.disabled !== undefined || node.config !== undefined);
  if (declares || overrides) out.push(node);
}

/** 一行是否是 `@deepseek-ai/dsh-mcp-client` 的声明行。 */
export function isMcpClientRow(row) {
  return typeof row?.name === 'string' && MCP_CLIENT_ROW_NAMES.has(row.name);
}

/**
 * 读取单个 patch 文件里的全部行（含只带 id 的定向覆盖）。
 * @param {string} text 文件内容
 * @param {{ parse: (text: string) => unknown }} parser 解析器
 * @returns {object[]} 行列表（未合并分层）
 */
export function parsePatchEntries(text, parser) {
  const parsed = parser.parse(text);
  if (parsed === null || parsed === undefined) return [];
  if (!Array.isArray(parsed)) throw new Error('the patch file must be a top-level YAML array');
  const rows = [];
  collectRows(parsed, rows);
  return rows;
}

/**
 * 读取单个 patch 文件里 MCP-client 的声明行（不含定向覆盖）。
 * @param {string} text 文件内容
 * @param {{ parse: (text: string) => unknown }} parser 解析器
 * @returns {object[]}
 */
export function parsePatchRows(text, parser) {
  return parsePatchEntries(text, parser).filter(isMcpClientRow);
}

/* ───────────────────────────── 通用小工具 ───────────────────────────── */

function safeStat(path) {
  try { return statSync(path); } catch { return null; }
}

function readTextFile(readFile, path) {
  return readFile(path, 'utf8');
}

/** 只接受字符串值的 env / headers 表；不在导入期展开变量。 */
function stringMap(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [key, item] of Object.entries(value)) {
    if (typeof key === 'string' && typeof item === 'string') out[key] = item;
  }
  return out;
}

/** 从 JSON 文档里提取 `{ name: config }` 映射（覆盖四种在野形状）。 */
export function extractJsonServers(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return {};
  for (const candidate of [doc.mcpServers, doc.servers, doc.mcp?.servers]) {
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) return candidate;
  }
  return {};
}

/**
 * Claude Code 的 `projects.<path>.mcpServers`：按工作区路径匹配，给出项目级推荐。
 * @param {object} doc `.claude.json` 解析结果
 * @param {{ normalize: (value: unknown) => string, workspaces: object[] }} options
 * @returns {{ workspace: object, servers: object }[]}
 */
export function extractClaudeProjectServers(doc, { normalize, workspaces = [] } = {}) {
  const projects = doc?.projects;
  if (!projects || typeof projects !== 'object' || Array.isArray(projects)) return [];
  const byPath = new Map();
  for (const workspace of workspaces) {
    if (!workspace || typeof workspace.path !== 'string' || !workspace.path) continue;
    byPath.set(normalize(workspace.path), workspace);
  }
  const out = [];
  for (const [projectPath, project] of Object.entries(projects)) {
    const servers = project?.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue;
    const workspace = byPath.get(normalize(projectPath));
    out.push({ projectPath, workspace, servers });
  }
  return out;
}

/** 最小 TOML 提取：`[mcp_servers.<name>]` 及 `.env`/`.headers` 子表下的字符串、字符串数组与内联表。 */
export function extractCodexTomlServers(text) {
  const servers = {};
  if (typeof text !== 'string') return servers;
  let current = null;
  let currentSubtable = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const subHeader = line.match(/^\[mcp_servers\.([A-Za-z0-9_.-]+)\.(env|headers)\]$/);
    if (subHeader) {
      current = subHeader[1];
      currentSubtable = subHeader[2];
      if (!servers[current] || typeof servers[current] !== 'object') servers[current] = {};
      if (!servers[current][currentSubtable] || typeof servers[current][currentSubtable] !== 'object') {
        servers[current][currentSubtable] = {};
      }
      continue;
    }
    const header = line.match(/^\[mcp_servers\.([A-Za-z0-9_.-]+)\]$/);
    if (header) {
      current = header[1];
      currentSubtable = null;
      if (!servers[current] || typeof servers[current] !== 'object') servers[current] = {};
      continue;
    }
    if (line.startsWith('[')) { current = null; currentSubtable = null; continue; }
    if (!current) continue;
    const kv = line.match(/^(?:"([^"]*)"|([A-Za-z0-9_.-]+))\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1] ?? kv[2];
    const valueRaw = kv[3];
    const value = valueRaw.trim();
    const target = currentSubtable ? servers[current][currentSubtable] : servers[current];
    if (value.startsWith('[')) {
      target[key] = [...value.matchAll(/"([^"]*)"/g)].map((item) => item[1]);
    } else if (value.startsWith('{')) {
      // Codex 把 `env = { "TOKEN" = "…" }` 写成内联表；跳过它会让导入的行丢 env。
      const table = {};
      for (const pair of value.matchAll(/(?:"([^"]*)"|([A-Za-z0-9_.-]+))\s*=\s*"([^"]*)"/g)) {
        table[pair[1] ?? pair[2]] = pair[3];
      }
      target[key] = table;
    } else if (value.startsWith('"')) {
      target[key] = value.slice(1, -1);
    } else if (value === 'true' || value === 'false') {
      target[key] = value === 'true';
    }
  }
  return servers;
}

/**
 * 把一条原始 MCP 定义归一化成扫描用的内部形状。
 * @param {string} name 配置里的名字
 * @param {object} raw 原始定义
 * @returns {{ transport: string, url: string, command: string, args: string[], env: object, headers: object, cwd: string, serverName: string, enabled: boolean, allowInsecurePrivateNetwork: boolean } | null}
 */
export function normalizeScannedServer(name, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const url = typeof raw.url === 'string' ? raw.url : (typeof raw.httpUrl === 'string' ? raw.httpUrl : '');
  const declared = typeof raw.type === 'string' ? raw.type.toLowerCase() : '';
  const declaredTransport = typeof raw.transport === 'string' ? raw.transport.toLowerCase() : '';
  let transport = '';
  if (declaredTransport === 'stdio' || declared === 'stdio') transport = 'stdio';
  else if (declaredTransport === 'sse' || declared === 'sse') transport = 'sse';
  else if (declaredTransport === 'streamable-http' || declaredTransport === 'streamablehttp' || declared === 'http' || declared === 'streamable-http') transport = 'streamable-http';
  else if (url) transport = 'streamable-http';
  else if (typeof raw.command === 'string' && raw.command.trim()) transport = 'stdio';
  else return null;

  const base = {
    transport,
    serverName: typeof raw.serverName === 'string' && raw.serverName.trim() ? raw.serverName.trim() : '',
    enabled: raw.disabled !== true && raw.enabled !== false,
  };
  if (transport === 'stdio') {
    const command = typeof raw.command === 'string' ? raw.command.trim() : '';
    if (!command) return null;
    return {
      ...base,
      command,
      args: Array.isArray(raw.args) ? raw.args.filter((item) => typeof item === 'string') : [],
      env: stringMap(raw.env),
      cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
      url: '',
      headers: {},
      allowInsecurePrivateNetwork: false,
    };
  }
  if (!url) return null;
  return {
    ...base,
    command: '',
    args: [],
    env: {},
    cwd: '',
    url,
    headers: stringMap(raw.headers ?? raw.header),
    allowInsecurePrivateNetwork: raw.allowInsecurePrivateNetwork === true,
  };
}

function isLoopbackUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1'].includes(host));
  } catch {
    return false;
  }
}

/** 路径归一化：Windows 下大小写不敏感、统一分隔符，用于工作区匹配。 */
export function normalizePathForMatch(value) {
  const text = String(value ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? text.toLowerCase() : text;
}

/* ───────────────────────────── 脱敏 ───────────────────────────── */

const SECRET_TOKEN_PATTERN = /(token|key|secret|passwd|password|auth|bearer|cookie|session|signature|sig)\s*[=:]\s*([^\s&;,]+)/gi;
const BEARER_SPACE_PATTERN = /\b(bearer|basic)\s+([^\s'"]+)/gi;
const SENSITIVE_FLAG_PATTERN = /^--?(?:[a-z0-9_-]*?(?:token|api[-_]?key|access[-_]?key|secret|passwd|password|auth[-_]?header|authorization|bearer|cookie|session[-_]?id|credential|private[-_]?key|sig(?:nature)?))$/i;

/** 把明显的凭据片段替换成 `***`，保留可读的上下文。 */
function maskSecretFragments(text) {
  let out = String(text ?? '');
  out = out.replace(BEARER_SPACE_PATTERN, (_, scheme) => String(scheme) + ' ***');
  out = out.replace(SECRET_TOKEN_PATTERN, (match, label) => String(label) + '=***');
  out = out.replace(/\b[A-Za-z0-9_\-]{32,}\b/g, '***');
  return out;
}

/** 形如令牌的路径片段（长且字母数字混合）替换成 `***`。 */
function maskPathSegment(segment) {
  if (!segment) return segment;
  const value = String(segment);
  if (value.length < 32) return value;
  if (!/^[A-Za-z0-9._~-]+$/.test(value)) return value;
  const hasLetter = /[A-Za-z]/.test(value);
  const hasDigit = /\d/.test(value);
  return hasLetter && hasDigit ? '***' : value;
}

/**
 * 生成脱敏后的 URL 预览：去掉 userinfo、query 与 hash，并遮蔽令牌型路径片段。
 * 查询参数只报告「有几个」与「键名」，绝不返回取值。
 * @param {string} rawUrl 原始 URL
 * @param {{ t?: (msgid: string, params?: object) => string }} [options]
 * @returns {{ preview: string, queryKeys: string[] }}
 */
export function redactUrlPreview(rawUrl, { t = tZh } = {}) {
  const text = String(rawUrl ?? '').trim();
  if (!text) return { preview: '', queryKeys: [] };
  try {
    const url = new URL(text);
    const queryKeys = [...url.searchParams.keys()];
    const path = url.pathname.split('/').map(maskPathSegment).join('/');
    const preview = url.protocol + '//' + url.host + path + (queryKeys.length ? '?' + t('<已隐藏>') : '');
    return { preview, queryKeys };
  } catch {
    return { preview: maskSecretFragments(text.split('?')[0]), queryKeys: [] };
  }
}

/**
 * 生成脱敏后的命令预览：保留命令与可辨识参数，遮蔽像凭据的参数（含空格分隔的短凭据）。
 * @param {string} command 启动命令
 * @param {string[]} [args] 参数
 * @returns {string}
 */
export function redactCommandPreview(command, args = []) {
  const head = maskSecretFragments(command);
  if (!head) return '';
  const argList = Array.isArray(args) ? args : [];
  const shown = [];
  let maskNext = false;
  for (const rawArg of argList.slice(0, 6)) {
    const arg = String(rawArg ?? '');
    if (!arg) continue;
    if (maskNext) {
      shown.push('***');
      maskNext = false;
      continue;
    }
    if (SENSITIVE_FLAG_PATTERN.test(arg)) {
      shown.push(arg);
      maskNext = true;
      continue;
    }
    const masked = maskSecretFragments(arg);
    if (masked !== '') shown.push(masked);
  }
  const suffix = argList.length > 6 ? ' …+' + (argList.length - 6) : '';
  return shown.length ? head + ' ' + shown.join(' ') + suffix : head + suffix;
}

/* ───────────────────────────── 候选构造 ───────────────────────────── */

/**
 * 对外候选：只保留可安全渲染的脱敏视图，绝不带原始 env / headers 值。
 * @param {object} candidate 内部候选
 * @param {{ t?: (msgid: string, params?: object) => string }} [options]
 * @returns {object}
 */
export function toPublicExternalCandidate(candidate, { t = tZh } = {}) {
  const source = candidate ?? {};
  const url = source.url ? redactUrlPreview(source.url, { t }) : { preview: '', queryKeys: [] };
  return {
    scanKey: source.scanKey ?? (String(source.sourceId ?? '') + '::' + String(source.name ?? '')),
    sourceId: source.sourceId ?? '',
    sourceApp: source.sourceApp ?? '',
    sourceLabel: source.sourceLabel ?? t(EXTERNAL_SOURCE_APPS[source.sourceApp] ?? source.sourceApp ?? ''),
    sourceFile: source.sourceFile ?? '',
    name: source.name ?? '',
    serverName: source.serverName ?? '',
    transport: source.transport ?? '',
    urlPreview: url.preview,
    urlQueryKeys: url.queryKeys,
    commandPreview: source.command ? redactCommandPreview(source.command, source.args) : '',
    envKeys: Object.keys(source.env ?? {}),
    headerKeys: Object.keys(source.headers ?? {}),
    hasJsExpr: source.hasJsExpr === true,
    hostMounted: source.hostMounted === true,
    hostEntryId: source.hostEntryId ?? '',
    hostDisabled: source.hostDisabled === true,
    alreadyManaged: source.alreadyManaged === true,
    hostConflict: source.hostConflict === true,
    hostConflictWith: source.hostConflictWith ?? '',
    importable: source.importable === true,
    skipReason: source.skipReason ?? '',
    enabled: source.enabled !== false,
    suggestedScope: source.suggestedScope ?? 'global',
    suggestedWorkspaceId: source.suggestedWorkspaceId ?? '',
    suggestedWorkspaceTitle: source.suggestedWorkspaceTitle ?? '',
    suggestedInjectionMode: source.suggestedInjectionMode ?? 'session',
  };
}

function normalizeImportMode(value) {
  return value === 'always' ? 'always' : 'session';
}

/**
 * 把选中的内部候选转成 `{ mcpServers: { ... } }` 载荷，交给 `normalizeJsonImport`。
 * @param {object[]} candidates 内部候选（带真实配置）
 * @param {{ injectionMode?: 'session' | 'always' }} [options]
 * @returns {{ mcpServers: Record<string, object> }}
 */
export function buildMcpServersImportPayload(candidates, { injectionMode = 'session' } = {}) {
  const mcpServers = {};
  for (const candidate of candidates ?? []) {
    if (!candidate || typeof candidate.name !== 'string' || !candidate.name) continue;
    const entry = {
      transport: candidate.transport,
      serverName: candidate.serverName || slugServerName(candidate.name),
      injectionMode: normalizeImportMode(candidate.injectionMode ?? injectionMode),
    };
    if (candidate.transport === 'stdio') {
      entry.command = candidate.command;
      if (Array.isArray(candidate.args) && candidate.args.length) entry.args = [...candidate.args];
      if (candidate.env && Object.keys(candidate.env).length) entry.env = { ...candidate.env };
      if (candidate.cwd) entry.cwd = candidate.cwd;
    } else {
      entry.url = candidate.url;
      if (candidate.headers && Object.keys(candidate.headers).length) entry.headers = { ...candidate.headers };
      if (candidate.allowInsecurePrivateNetwork === true) entry.allowInsecurePrivateNetwork = true;
    }
    if (candidate.enabled === false) entry.enabled = false;
    mcpServers[candidate.name] = entry;
  }
  return { mcpServers };
}

/** 归一化导入请求：支持 `'sourceId::name'`、`'name'` 与 `{ sourceId, name }`。 */
export function normalizeImportRequests(items) {
  const requests = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (typeof item === 'string') {
      const text = item.trim();
      if (!text) continue;
      const split = text.indexOf('::');
      if (split > 0) requests.push({ sourceId: text.slice(0, split), name: text.slice(split + 2) });
      else requests.push({ sourceId: '', name: text });
      continue;
    }
    if (item && typeof item === 'object') {
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      if (!name) continue;
      requests.push({
        sourceId: typeof item.sourceId === 'string' ? item.sourceId : '',
        name,
        injectionMode: item.injectionMode === 'always' || item.injectionMode === 'session' ? item.injectionMode : undefined,
      });
    }
  }
  return requests;
}

function matchCandidate(candidates, request) {
  const name = String(request.name ?? '').toLowerCase();
  const pool = candidates.filter((candidate) => candidate.name.toLowerCase() === name || candidate.serverName.toLowerCase() === name);
  if (request.sourceId) {
    const exact = pool.filter((candidate) => candidate.sourceId === request.sourceId);
    if (exact.length === 1) return { candidate: exact[0] };
    return { error: exact.length > 1 ? EXTERNAL_SKIP_REASONS.ambiguous : EXTERNAL_SKIP_REASONS.notFound };
  }
  if (pool.length === 1) return { candidate: pool[0] };
  if (pool.length > 1) {
    // 同名多命中时优先真实配置文件里的声明：loader 里的条目只是同一挂载的镜像，
    // 选中它只会得到「宿主冲突」，而声明行才是用户想导入的东西。
    const declared = pool.filter((candidate) => candidate.sourceApp !== 'dsh-loader');
    if (declared.length === 1) return { candidate: declared[0] };
    return { error: EXTERNAL_SKIP_REASONS.ambiguous };
  }
  return { error: EXTERNAL_SKIP_REASONS.notFound };
}

/**
 * 把导入请求解析成真正可提交的候选，并把被拒项连同稳定原因一并返回。
 *
 * 校验顺序与状态标签一致：未找到 / 有歧义 → 已纳管 → 宿主冲突 → `!!js` → 配置不可用。
 * @param {object[]} candidates 内部候选
 * @param {Array<string|object>} items 请求项；空数组 = 全部可导入项
 * @param {{ injectionMode?: 'session' | 'always' }} [options]
 * @returns {{ selected: object[], skipped: { sourceId: string, name: string, reason: string }[] }}
 */
export function selectExternalCandidates(candidates, items, { injectionMode = 'session' } = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const requests = normalizeImportRequests(items);
  const selected = [];
  const skipped = [];
  const takenNames = new Set();

  const accept = (candidate, mode) => {
    const reason = candidate.skipReason
      || (candidate.alreadyManaged ? EXTERNAL_SKIP_REASONS.alreadyManaged : '')
      || (candidate.hostConflict ? EXTERNAL_SKIP_REASONS.hostConflict : '')
      || (candidate.hasJsExpr ? EXTERNAL_SKIP_REASONS.jsExpression : '')
      || (candidate.importable === false ? EXTERNAL_SKIP_REASONS.unusableConfig : '');
    if (reason) {
      skipped.push({ sourceId: candidate.sourceId, name: candidate.name, reason });
      return;
    }
    const dedupeKey = (candidate.serverName || slugServerName(candidate.name)).toLowerCase();
    if (takenNames.has(dedupeKey)) {
      skipped.push({ sourceId: candidate.sourceId, name: candidate.name, reason: EXTERNAL_SKIP_REASONS.duplicateName });
      return;
    }
    takenNames.add(dedupeKey);
    selected.push({ ...candidate, injectionMode: normalizeImportMode(mode ?? candidate.suggestedInjectionMode ?? injectionMode) });
  };

  if (Array.isArray(items) && items.length > 0 && requests.length === 0) {
    for (const rawItem of items) {
      const name = typeof rawItem === 'string' ? rawItem.trim() : String(rawItem?.name ?? '').trim();
      skipped.push({ sourceId: typeof rawItem?.sourceId === 'string' ? rawItem.sourceId : '', name, reason: EXTERNAL_SKIP_REASONS.notFound });
    }
    return { selected, skipped };
  }

  if (requests.length === 0) {
    for (const candidate of list) {
      if (candidate.importable !== true) continue;
      accept(candidate, injectionMode);
    }
    return { selected, skipped };
  }

  for (const request of requests) {
    const matched = matchCandidate(list, request);
    if (!matched.candidate) {
      skipped.push({ sourceId: request.sourceId ?? '', name: request.name, reason: matched.error });
      continue;
    }
    accept(matched.candidate, request.injectionMode ?? injectionMode);
  }
  return { selected, skipped };
}

/* ───────────────────────────── 主扫描 ───────────────────────────── */

/** 白名单里的宿主 App 配置路径（跨平台，forward slash 保持键稳定）。 */
export function scanHostTargets(homedir = osHomedir(), platform = process.platform, { appData } = {}) {
  const targets = [];
  const push = (app, file) => targets.push({ app, file: String(file).replace(/\\/g, '/').replace(/\/{2,}/g, '/') });
  if (platform === 'win32') {
    const useHostAppData = normalizePathForMatch(homedir) === normalizePathForMatch(osHomedir());
    const resolvedAppData = appData || (useHostAppData ? process.env.APPDATA : '') || homedir + '/AppData/Roaming';
    push('claude-desktop', resolvedAppData + '/Claude/claude_desktop_config.json');
    push('vscode', resolvedAppData + '/Code/User/mcp.json');
    push('vscode-insiders', resolvedAppData + '/Code - Insiders/User/mcp.json');
    push('windsurf', resolvedAppData + '/Windsurf/User/mcp_config.json');
    push('windsurf', homedir + '/.codeium/windsurf/mcp_config.json');
    push('gemini-cli', homedir + '/.gemini/settings.json');
  } else if (platform === 'darwin') {
    push('claude-desktop', homedir + '/Library/Application Support/Claude/claude_desktop_config.json');
    push('vscode', homedir + '/Library/Application Support/Code/User/mcp.json');
    push('windsurf', homedir + '/.codeium/windsurf/mcp_config.json');
    push('gemini-cli', homedir + '/.gemini/settings.json');
  } else {
    push('claude-desktop', homedir + '/.config/Claude/claude_desktop_config.json');
    push('vscode', homedir + '/.config/Code/User/mcp.json');
    push('windsurf', homedir + '/.codeium/windsurf/mcp_config.json');
    push('gemini-cli', homedir + '/.gemini/settings.json');
  }
  push('claude-code', homedir + '/.claude.json');
  push('claude-code', homedir + '/.claude/settings.json');
  push('cursor', homedir + '/.cursor/mcp.json');
  push('codex-cli', homedir + '/.codex/config.toml');
  return targets;
}

/** 列出 `<dshHome>/profiles/*` 下的 profile 目录。 */
function listProfileDirs(dshHome) {
  if (!dshHome) return [];
  const root = join(dshHome, 'profiles');
  let names;
  try { names = readdirSync(root); } catch { return []; }
  const out = [];
  for (const name of names) {
    const full = join(root, name);
    const stat = safeStat(full);
    if (stat?.isDirectory()) out.push(full);
  }
  return out;
}

/** loader 条目 → `{ id, name, disabled, config }`（形状防御式读取）。 */
function readLoaderEntries(loader) {
  let entries;
  try {
    entries = typeof loader?.entries === 'function' ? loader.entries() : [];
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];
  return entries.map((entry) => ({
    id: typeof entry?.id === 'string' ? entry.id : (typeof entry?.options?.id === 'string' ? entry.options.id : ''),
    name: entry?.options?.name ?? entry?.name ?? '',
    disabled: entry?.disabled === true || entry?.options?.disabled === true,
    config: entry?.options?.config ?? entry?.config ?? {},
  }));
}

/**
 * 只读扫描本机 DSH 与其他 Agent / IDE 的 MCP 配置。
 *
 * 返回结构里的 `items` 是**内部候选**（含真实配置，供导入时重新解析）；
 * 对外展示必须先过 {@link toPublicExternalCandidate}，不得把内部候选直接序列化给前端。
 *
 * @param {object} [options]
 * @param {string} [options.homedir] 宿主用户目录（测试注入）
 * @param {string} [options.dshHome] DSH 主目录（`$DSH_HOME`）
 * @param {string[]} [options.profileDirs] 额外 profile 目录
 * @param {object[]} [options.workspaces] `workspaceRegistry.list()` 结果
 * @param {object} [options.loader] 宿主 loader（`entries()`）
 * @param {Iterable<object>} [options.managedConnections] 本插件已纳管连接
 * @param {string} [options.managedEntryPrefix] 受管 entry id 前缀
 * @param {(msgid: string, params?: object) => string} [options.t] 翻译函数
 * @returns {Promise<{ items: object[], sources: object[], warnings: string[], hostOwnedCount: number, total: number }>}
 */
export async function discoverExternalMcpServers({
  homedir = osHomedir(),
  dshHome = '',
  profileDirs = [],
  workspaces = [],
  loader,
  managedConnections = [],
  managedEntryPrefix = 'mcp',
  platform = process.platform,
  readFile = readFileSync,
  t = tZh,
} = {}) {
  const warnings = [];
  const sources = [];
  const items = [];
  const seen = new Map();

  const managedNames = new Set();
  const managedKeys = new Set();
  for (const record of managedConnections ?? []) {
    if (!record) continue;
    if (typeof record.serverName === 'string' && record.serverName) managedNames.add(record.serverName.toLowerCase());
    if (typeof record.key === 'string' && record.key) managedKeys.add(record.key);
  }
  const prefix = typeof managedEntryPrefix === 'string' && managedEntryPrefix ? managedEntryPrefix : 'mcp';

  /* 宿主已有挂载：未纳管的 mcp-client 行 / loader 条目 = 同名再挂载会撞工具名。 */
  const hostOwned = new Map();
  const markHostOwned = (serverName, detail) => {
    if (!serverName) return;
    const key = serverName.toLowerCase();
    if (hostOwned.has(key)) return;
    hostOwned.set(key, detail);
  };

  const isManagedEntry = (entry) => {
    if (typeof entry.id === 'string' && entry.id.startsWith(prefix + '-')) {
      if (managedKeys.has(entry.id.slice(prefix.length + 1))) return true;
    }
    if (entry.config && typeof entry.config.serverName === 'string' && managedNames.has(entry.config.serverName.toLowerCase())) return true;
    return false;
  };

  for (const entry of readLoaderEntries(loader)) {
    if (!entry.name || !MCP_CLIENT_ROW_NAMES.has(entry.name)) continue;
    if (isManagedEntry(entry)) continue;
    if (entry.disabled) continue;
    const serverName = typeof entry.config?.serverName === 'string' ? entry.config.serverName : '';
    markHostOwned(serverName, { kind: 'loader', entryId: entry.id, sourceFile: '' });
  }

  const normalize = normalizePathForMatch;
  const workspaceList = Array.isArray(workspaces) ? workspaces.filter((ws) => ws && typeof ws === 'object') : [];

  /** 追加一条内部候选（同一 (sourceId, serverName) 只保留第一条）。 */
  const addCandidate = (name, raw, meta) => {
    const normalized = normalizeScannedServer(name, raw);
    if (!normalized) return;
    if (meta.hasJsExpr === undefined && containsJsExpr(raw)) meta = { ...meta, hasJsExpr: true };
    const serverName = slugServerName(normalized.serverName || name);
    const scanKey = String(meta.sourceId) + '::' + String(name);
    if (seen.has(scanKey)) return;
    const hostEntry = hostOwned.get(serverName.toLowerCase());
    const alreadyManaged = managedNames.has(serverName.toLowerCase()) || managedKeys.has('json-' + serverName);
    let skipReason = '';
    if (meta.hasJsExpr === true) skipReason = EXTERNAL_SKIP_REASONS.jsExpression;
    else if (alreadyManaged) skipReason = EXTERNAL_SKIP_REASONS.alreadyManaged;
    else if (hostEntry) skipReason = EXTERNAL_SKIP_REASONS.hostConflict;
    else if (normalized.transport !== 'stdio' && !isLoopbackUrl(normalized.url)) skipReason = EXTERNAL_SKIP_REASONS.insecureUrl;
    const candidate = {
      scanKey,
      sourceId: meta.sourceId,
      sourceApp: meta.sourceApp,
      sourceLabel: meta.sourceLabel,
      sourceFile: meta.sourceFile,
      name: String(name),
      serverName,
      transport: normalized.transport,
      url: normalized.url,
      command: normalized.command,
      args: normalized.args,
      env: normalized.env,
      headers: normalized.headers,
      cwd: normalized.cwd,
      allowInsecurePrivateNetwork: normalized.allowInsecurePrivateNetwork,
      enabled: normalized.enabled,
      hasJsExpr: meta.hasJsExpr === true,
      hostMounted: meta.hostMounted === true || Boolean(hostEntry),
      hostEntryId: meta.hostEntryId ?? hostEntry?.entryId ?? '',
      hostDisabled: meta.hostDisabled === true,
      alreadyManaged,
      hostConflict: Boolean(hostEntry),
      hostConflictWith: hostEntry ? (hostEntry.kind === 'loader' ? (hostEntry.entryId || 'loader') : (hostEntry.sourceFile || 'cordis')) : '',
      importable: skipReason === '',
      skipReason,
      suggestedScope: meta.suggestedScope ?? 'global',
      suggestedWorkspaceId: meta.suggestedWorkspaceId ?? '',
      suggestedWorkspaceTitle: meta.suggestedWorkspaceTitle ?? '',
      suggestedInjectionMode: meta.suggestedInjectionMode ?? 'session',
      raw,
    };
    seen.set(scanKey, candidate);
    items.push(candidate);
  };

  const recordSource = (id, app, file, extra = {}) => {
    const entry = { id, app, file, status: 'missing', count: 0, ...extra };
    sources.push(entry);
    return entry;
  };

  const readJson = (file) => {
    const text = readTextFile(readFile, file);
    return JSON.parse(text);
  };

  /* 1) DSH 会话级 servers：<dshHome>/mcp-session-servers.json */
  const sessionFile = dshHome ? join(dshHome, 'mcp-session-servers.json') : '';
  {
    const source = recordSource('dsh-session', 'dsh-session', sessionFile);
    if (sessionFile && existsSync(sessionFile)) {
      try {
        const doc = readJson(sessionFile);
        const servers = doc?.servers && typeof doc.servers === 'object' && !Array.isArray(doc.servers)
          ? doc.servers
          : extractJsonServers(doc);
        const names = Object.keys(servers ?? {});
        for (const name of names) {
          addCandidate(name, servers[name], {
            sourceId: 'dsh-session',
            sourceApp: 'dsh-session',
            sourceLabel: t(EXTERNAL_SOURCE_APPS['dsh-session']),
            sourceFile: sessionFile,
            suggestedScope: 'global',
            suggestedInjectionMode: 'session',
          });
        }
        source.status = 'read';
        source.count = names.length;
      } catch (error) {
        source.status = 'error';
        source.error = error.message;
        warnings.push(sessionFile + ': ' + error.message);
      }
    }
  }

  /* 2) 工作区根目录 <ws.path>/.mcp.json：默认推荐项目作用域 */
  for (const workspace of workspaceList) {
    if (typeof workspace.path !== 'string' || !workspace.path) continue;
    const file = join(workspace.path, '.mcp.json');
    const sourceId = 'dsh-workspace:' + String(workspace.id ?? workspace.path);
    const source = recordSource(sourceId, 'dsh-workspace', file, { workspaceId: workspace.id ?? '' });
    if (!existsSync(file)) continue;
    try {
      const servers = extractJsonServers(readJson(file));
      const names = Object.keys(servers);
      for (const name of names) {
        addCandidate(name, servers[name], {
          sourceId,
          sourceApp: 'dsh-workspace',
          sourceLabel: t(EXTERNAL_SOURCE_APPS['dsh-workspace']),
          sourceFile: file,
          suggestedScope: 'project',
          suggestedWorkspaceId: workspace.id ?? '',
          suggestedWorkspaceTitle: workspace.title ?? workspace.id ?? '',
          suggestedInjectionMode: 'session',
        });
      }
      source.status = 'read';
      source.count = names.length;
    } catch (error) {
      source.status = 'error';
      source.error = error.message;
      warnings.push(file + ': ' + error.message);
    }
  }

  /* 3) cordis.patch.yml（dshHome 与其下 profiles/*）：移植 dsh-mcp 的分层读取 */
  {
    const layers = [];
    if (dshHome) layers.push({ kind: 'home', path: join(dshHome, PATCH_FILE_NAME) });
    const profiles = Array.isArray(profileDirs) && profileDirs.length ? profileDirs : listProfileDirs(dshHome);
    for (const dir of profiles) {
      if (typeof dir !== 'string' || !dir) continue;
      layers.push({ kind: 'profile', path: join(dir, PATCH_FILE_NAME) });
    }
    const parser = await loadPatchParser(t);
    if (parser.warning) warnings.push(parser.warning);
    const effective = new Map();
    const declared = [];
    for (const layer of layers) {
      const sourceId = layer.kind === 'home' ? 'dsh-cordis:home' : 'dsh-cordis:' + layer.path;
      const source = recordSource(sourceId, 'dsh-cordis', layer.path, { layering: parser.dialect });
      if (!existsSync(layer.path)) continue;
      let entries;
      try {
        entries = parsePatchEntries(readTextFile(readFile, layer.path), parser);
      } catch (error) {
        source.status = 'error';
        source.error = error.message;
        warnings.push(layer.path + ': ' + error.message);
        continue;
      }
      const mcpRows = entries.filter(isMcpClientRow);
      source.status = 'read';
      source.count = mcpRows.length;
      // 先按 id 重放定向覆盖（后层覆盖前层），再解析声明行的「有效状态」。
      for (const row of entries) {
        if (typeof row.id !== 'string') continue;
        const previous = effective.get(row.id) ?? {};
        const nextConfig = row.config !== null && typeof row.config === 'object' && !Array.isArray(row.config)
          ? { ...(previous.config ?? {}), ...row.config }
          : previous.config;
        effective.set(row.id, { ...previous, ...row, ...(nextConfig === undefined ? {} : { config: nextConfig }) });
      }
      for (const row of mcpRows) declared.push({ row, layer });
    }
    for (const { row, layer } of declared) {
      const id = typeof row.id === 'string' ? row.id : '';
      const merged = id ? effective.get(id) : undefined;
      const config = (merged?.config ?? row.config) !== null && typeof (merged?.config ?? row.config) === 'object'
        ? (merged?.config ?? row.config)
        : {};
      const serverName = typeof config.serverName === 'string' ? config.serverName : '';
      if (!serverName) continue;
      const hasJsExpr = containsJsExpr(config);
      // 有效状态来自分层重放：后层的 disabled:false 可以重新启用前层禁用的行。
      const disabled = merged === undefined ? row.disabled === true : merged.disabled === true;
      const enabled = !disabled;
      if (enabled) markHostOwned(slugServerName(serverName), { kind: 'cordis', entryId: id, sourceFile: layer.path });
      addCandidate(serverName, {
        ...config,
        transport: config.transport === 'stdio' ? 'stdio' : 'streamable-http',
        serverName,
        enabled,
      }, {
        sourceId: layer.kind === 'home' ? 'dsh-cordis:home' : 'dsh-cordis:' + layer.path,
        sourceApp: 'dsh-cordis',
        sourceLabel: EXTERNAL_SOURCE_APPS['dsh-cordis'],
        sourceFile: layer.path,
        hasJsExpr,
        suggestedScope: 'global',
        suggestedInjectionMode: 'always',
        hostMounted: true,
        hostEntryId: id,
        hostDisabled: !enabled,
      });
    }
  }

  /* 4) 运行时 loader：未被本插件纳管的 mcp-client 条目 */
  {
    const source = recordSource('dsh-loader', 'dsh-loader', 'ctx.loader');
    let count = 0;
    for (const entry of readLoaderEntries(loader)) {
      if (!entry.name || !MCP_CLIENT_ROW_NAMES.has(entry.name)) continue;
      if (isManagedEntry(entry)) continue;
      const config = entry.config !== null && typeof entry.config === 'object' && !Array.isArray(entry.config) ? entry.config : {};
      const serverName = typeof config.serverName === 'string' ? config.serverName : '';
      if (!serverName) continue;
      count += 1;
      if (!entry.disabled) markHostOwned(slugServerName(serverName), { kind: 'loader', entryId: entry.id, sourceFile: '' });
      addCandidate(serverName, {
        ...config,
        transport: config.transport === 'stdio' ? 'stdio' : 'streamable-http',
        serverName,
        enabled: entry.disabled !== true,
      }, {
        sourceId: 'dsh-loader',
        sourceApp: 'dsh-loader',
        sourceLabel: t(EXTERNAL_SOURCE_APPS['dsh-loader']),
        sourceFile: entry.id || 'ctx.loader',
        hasJsExpr: containsJsExpr(config),
        suggestedScope: 'global',
        suggestedInjectionMode: 'always',
        hostMounted: true,
        hostEntryId: entry.id,
        hostDisabled: entry.disabled,
      });
    }
    source.status = count > 0 ? 'read' : 'empty';
    source.count = count;
  }

  /* 5) 其他 Agent / IDE：移植 dsh-overall-mcp 的白名单 */
  for (const target of scanHostTargets(homedir, platform)) {
    const source = recordSource('host:' + target.app + ':' + target.file, target.app, target.file);
    if (!existsSync(target.file)) continue;
    try {
      const text = readTextFile(readFile, target.file);
      const servers = target.file.endsWith('.toml') ? extractCodexTomlServers(text) : extractJsonServers(JSON.parse(text));
      const names = Object.keys(servers ?? {});
      for (const name of names) {
        addCandidate(name, servers[name], {
          sourceId: 'host:' + target.app + ':' + target.file,
          sourceApp: target.app,
          sourceLabel: EXTERNAL_SOURCE_APPS[target.app] ?? target.app,
          sourceFile: target.file,
          suggestedScope: 'global',
          suggestedInjectionMode: 'session',
        });
      }
      source.status = 'read';
      source.count = names.length;
      // Claude Code 的 projects.<path>.mcpServers：路径命中工作区时推荐项目作用域。
      if (target.app === 'claude-code' && target.file.endsWith('.claude.json')) {
        for (const project of extractClaudeProjectServers(JSON.parse(text), { normalize, workspaces: workspaceList })) {
          const workspace = project.workspace;
          const sourceId = 'host:claude-code-project:' + (workspace?.id ?? normalize(project.projectPath));
          const projectSource = recordSource(sourceId, 'claude-code', target.file, { projectPath: project.projectPath });
          const projectNames = Object.keys(project.servers);
          for (const name of projectNames) {
            addCandidate(name, project.servers[name], {
              sourceId,
              sourceApp: 'claude-code',
              sourceLabel: EXTERNAL_SOURCE_APPS['claude-code'],
              sourceFile: target.file,
              suggestedScope: workspace ? 'project' : 'global',
              suggestedWorkspaceId: workspace?.id ?? '',
              suggestedWorkspaceTitle: workspace?.title ?? '',
              suggestedInjectionMode: 'session',
            });
          }
          projectSource.status = 'read';
          projectSource.count = projectNames.length;
        }
      }
    } catch (error) {
      source.status = 'error';
      source.error = error.message;
      warnings.push(target.file + ': ' + error.message);
    }
  }

  return {
    items,
    sources,
    warnings,
    hostOwnedCount: hostOwned.size,
    total: items.length,
  };
}
