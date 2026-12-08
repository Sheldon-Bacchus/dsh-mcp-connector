/**
 * Persistent single-tool per-session grants (`session-tool-grants.json`).
 *
 * Independent from legacy TTL `session-injection.js` and bulk `/mcp <server>`:
 * - Grants exactly ONE observed, workspace-visible, governance-allowed, enabled
 *   `publicName` at a time.
 * - Bound strictly to `(sessionId, workspaceId, connectionKey, publicName)`.
 * - No TTL countdown; persists atomically without credentials, URLs, or schemas.
 * - Never inherited by new sessions, forks, or subagents.
 * - Automatically invalidated when scope narrows, connection disables/disconnects,
 *   tool disappears, governance denies, or session is deleted.
 * - Restart recovery only restores grants when Host resolves the same sessionId
 *   and workspaceId, and connection, scope, tool presence, and governance still pass.
 */
import { readFileSync } from 'node:fs';
import { chmod, mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';
import { readHostToolNames, supportsHostToolNames } from './host-tool-names.js';
import { TOOLS_CHANGE_COALESCE_MS, normalizeInjectionMode } from './session-injection.js';
import { isFork, isForkOrSubagent, isSubagent } from './agent-identity.js';
import { quarantineCorruptJsonFile } from './persisted-json.js';
import { isTrustedWebRequest } from './web.js';

// 兼容既有调用方（index.js / slash-mcp.js）：身份判断统一收敛到 agent-identity.js。
export { isFork, isForkOrSubagent, isSubagent };

const tZh = createTranslator(DEFAULT_LOCALE);

export const SESSION_TOOL_GRANTS_VERSION = 1;
export const SESSION_TOOL_GRANTS_SNAPSHOT_NOTE = '下一次请求生效';

const FORBIDDEN_BATCH_KEYS = new Set(['publicNames', 'tools', 'servers', 'batch', 'all', 'group', 'pattern']);
const FORBIDDEN_NAME_CHARS = /[*?,\s[\]{}|;&\0/\\]/;

/** 非浏览器调用方可显式携带的同源标记头（浏览器跨站请求无法自带该头）。 */
export const SESSION_TOOL_REQUEST_HEADER = 'x-mcp-connector-request';
export const SESSION_TOOL_GRANT_MARKER = 'session-tool-grant';
export const SESSION_TOOL_REVOKE_MARKER = 'session-tool-revoke';
/** 休眠连接被唤醒后重新核验授权的最小重试间隔，避免唤醒失败时空转。 */
const DORMANT_WAKE_RETRY_MS = 30_000;

function grantError(code, message, statusCode = 400) {
  return Object.assign(new Error(message), { code, statusCode });
}

function sessionIdForAgent(agent) {
  // fork 同样是“父会话的分支”，不允许持有或继承单工具授权。
  if (!agent || typeof agent !== 'object' || isForkOrSubagent(agent)) return null;
  const id = typeof agent.id === 'string' ? agent.id.trim() : '';
  return id || null;
}

export function validateSinglePublicToolName(value, { t = tZh } = {}) {
  if (Array.isArray(value)) {
    throw grantError('BATCH_GRANT_FORBIDDEN', t('单工具授权一次仅允许启用一个精确工具，不接受数组'), 400);
  }
  if (typeof value !== 'string') {
    throw grantError('INVALID_PUBLIC_NAME', t('publicName 必须是非空字符串'), 400);
  }
  if (value !== value.trim() || !value) {
    throw grantError('INVALID_PUBLIC_NAME', t('publicName 不能为空或包含首尾空白'), 400);
  }
  if (FORBIDDEN_NAME_CHARS.test(value)) {
    throw grantError('INVALID_PUBLIC_NAME', t('publicName 不能包含通配符、空白或分隔符'), 400);
  }
  if (!value.startsWith('mcp__')) {
    throw grantError('INVALID_PUBLIC_NAME', t('publicName 必须是精确的 MCP 公开工具名'), 400);
  }
  const sep = value.indexOf('__', 5);
  if (sep <= 5 || sep + 2 >= value.length) {
    throw grantError('INVALID_PUBLIC_NAME', t('publicName 格式无效: {name}', { name: value }), 400);
  }
  return value;
}

function grantEntryKey(sessionId, connectionKey, publicName) {
  return `${sessionId}\0${connectionKey}\0${publicName}`;
}

function sanitizeStoredGrant(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
  const workspaceId = typeof raw.workspaceId === 'string' ? raw.workspaceId.trim() : '';
  const connectionKey = typeof raw.connectionKey === 'string' ? raw.connectionKey.trim() : '';
  const serverName = typeof raw.serverName === 'string' ? raw.serverName.trim() : '';
  const publicName = typeof raw.publicName === 'string' ? raw.publicName.trim() : '';
  const toolName = typeof raw.toolName === 'string' ? raw.toolName.trim() : '';
  const grantedAt = Number.isFinite(raw.grantedAt) ? raw.grantedAt : 0;
  if (!sessionId || !workspaceId || !connectionKey || !publicName || FORBIDDEN_NAME_CHARS.test(publicName) || !publicName.startsWith('mcp__')) {
    return null;
  }
  return {
    sessionId,
    workspaceId,
    connectionKey,
    serverName,
    publicName,
    toolName: toolName || (serverName && publicName.startsWith(`mcp__${serverName}__`) ? publicName.slice(`mcp__${serverName}__`.length) : publicName),
    grantedAt,
  };
}

function sameNames(left, right) {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

async function writeJsonAtomic(filePath, payload) {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.session-tool-grants-${randomUUID()}.tmp`);
  try {
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, filePath);
    await chmod(filePath, 0o600).catch(() => {});
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

function writeJsonResponse(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 1024 * 1024) throw grantError('REQUEST_TOO_LARGE', '请求体不能超过 1 MiB', 400);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) throw grantError('INVALID_BODY', '请求体不能为空', 400);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw grantError('INVALID_BODY', '请求体不是有效的 JSON', 400);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw grantError('INVALID_BODY', '请求体必须是 JSON 对象', 400);
  }
  return parsed;
}

function headerValue(req, name) {
  const headers = req?.headers;
  if (!headers) return '';
  const lower = name.toLowerCase();
  let raw;
  if (typeof headers.get === 'function') raw = headers.get(lower);
  if (raw === undefined) raw = headers[lower] ?? headers[name];
  if (Array.isArray(raw)) return String(raw[0] ?? '').trim();
  return typeof raw === 'string' ? raw.trim() : '';
}

function sameOrigin(origin, host) {
  if (!origin || !host) return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return parsed.host.toLowerCase() === host.toLowerCase();
}

/** 写路由必须显式声明 application/json，挡住简单表单/文本跨站提交。 */
export function assertJsonContentType(req) {
  const mime = headerValue(req, 'content-type').split(';')[0].trim().toLowerCase();
  if (mime !== 'application/json') {
    throw grantError('INVALID_CONTENT_TYPE', '请求必须使用 Content-Type: application/json', 415);
  }
}

/**
 * 同源校验（CSRF 防护）：
 * - 优先使用浏览器强制的 Sec-Fetch-Site（仅允许 same-origin / none）；
 * - 否则要求 Origin 与 Host 同源；
 * - 非浏览器调用方须显式携带 SESSION_TOOL_REQUEST_HEADER 精确等于本路由标记。
 */
export function assertSameOriginRequest(req, marker) {
  const site = headerValue(req, 'sec-fetch-site').toLowerCase();
  if (site) {
    if (site === 'same-origin' || site === 'none') return;
    throw grantError('CSRF_FORBIDDEN', '拒绝跨站请求（Sec-Fetch-Site 非同源）', 403);
  }
  const origin = headerValue(req, 'origin');
  if (origin) {
    if (sameOrigin(origin, headerValue(req, 'host'))) return;
    throw grantError('CSRF_FORBIDDEN', '拒绝跨站请求（Origin 与 Host 不同源）', 403);
  }
  if (headerValue(req, SESSION_TOOL_REQUEST_HEADER) === marker) return;
  throw grantError(
    'CSRF_FORBIDDEN',
    `缺少同源标记：需要 same-origin 的 Origin/Sec-Fetch-Site，或 ${SESSION_TOOL_REQUEST_HEADER}: ${marker}`,
    403,
  );
}

/**
 * Create the persistent single-tool per-session grant controller.
 *
 * Enforces both per-agent `tools.restrict()` (either directly when `manageRestriction: true`
 * or via `onChange` hook to `sessionInjection.refresh()`) and global `tools.guard()`.
 */
export function createSessionToolGrantsController(ctx, {
  getRecords,
  workspaceIdForAgent,
  isRecordVisible = () => true,
  isToolAllowed = () => true,
  isToolAlwaysOn = () => false,
  getToolName,
  isExternallyActive = () => false,
  isDormant = () => false,
  onChange,
  ensureProvisioned,
  releaseIfIdle,
  manageRestriction,
  dataDir,
  storageFile,
  now = () => Date.now(),
  logger,
  t = tZh,
} = {}) {
  const filePath = storageFile
    ? resolve(storageFile)
    : dataDir
      ? join(resolve(dataDir), 'session-tool-grants.json')
      : null;

  const shouldManageRestriction = manageRestriction !== undefined ? Boolean(manageRestriction) : typeof onChange !== 'function';

  let disposed = false;
  let agentsMounted = false;
  let mountedAgentCtx = null;
  let agentMountDispose = null;
  let stopCtxSessionDeleted = null;
  let syncing = false;
  let writeQueue = Promise.resolve();

  const persistedGrants = new Map();
  const pendingRestoreKeys = new Set();
  const restoredKeys = new Set();
  const notRestoredBySession = new Map();
  const restrictions = new Map();
  /** 已休眠连接上待重新核验的授权（键同 grantEntryKey），唤醒成功后清除。 */
  const dormantPendingKeys = new Map();
  const wakeAttempts = new Map();
  const wakeAttemptedAt = new Map();
  let toolsChangeTimer = null;
  /** 非 ENOENT 读取失败后置位：拒绝一切写入，避免用空状态覆盖可恢复的持久化文件。 */
  let storageBlockedReason = null;

  const records = () => [...(getRecords?.() ?? [])];

  function recordForPublicName(name) {
    if (typeof name !== 'string' || !name.startsWith('mcp__')) return null;
    return records()
      .filter((record) => name.startsWith(`mcp__${record.serverName}__`))
      .sort((a, b) => b.serverName.length - a.serverName.length)[0] ?? null;
  }

  function resolveToolName(publicName, record) {
    if (typeof getToolName === 'function') {
      const resolved = getToolName(publicName, record);
      if (typeof resolved === 'string' && resolved) return resolved;
    }
    const prefix = record?.serverName ? `mcp__${record.serverName}__` : '';
    return prefix && publicName.startsWith(prefix) ? publicName.slice(prefix.length) : publicName;
  }

  function observedPublicNames() {
    try {
      return readHostToolNames(ctx.tools, { t })
        .filter((name) => typeof name === 'string' && recordForPublicName(name))
        .sort();
    } catch (error) {
      logger?.warn?.(`session tool grants read Host tools failed: ${error.message}`);
      return null;
    }
  }

  /**
   * 备份不可读/损坏的授权文件并 fail-closed：
   * 只有 ENOENT 才视为“空状态”；EBUSY/EPERM/JSON 损坏等一律先备份为
   * `<file>.corrupt-<ts>`，此后本次进程拒绝任何写入，避免用空状态覆盖原数据。
   */
  function quarantineStorage(reason) {
    if (storageBlockedReason) return storageBlockedReason;
    const backupPath = quarantineCorruptJsonFile(filePath, { now: now(), logger });
    storageBlockedReason = backupPath
      ? `${reason}（已备份：${backupPath}）`
      : `${reason}（备份失败，已拒绝写入）`;
    logger?.warn?.(`session tool grants storage unreadable, fail closed: ${storageBlockedReason}`);
    return storageBlockedReason;
  }

  function assertWritable() {
    if (!storageBlockedReason) return;
    throw grantError(
      'SESSION_GRANTS_STORAGE_BLOCKED',
      `会话单工具授权存储不可读，已拒绝写入以避免覆盖：${storageBlockedReason}`,
      503,
    );
  }

  function loadSync() {
    persistedGrants.clear();
    pendingRestoreKeys.clear();
    restoredKeys.clear();
    notRestoredBySession.clear();
    dormantPendingKeys.clear();
    if (!filePath) return;
    if (storageBlockedReason) return;
    let rawText;
    try {
      rawText = readFileSync(filePath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      quarantineStorage(`读取失败 ${error?.code ?? 'UNKNOWN'}: ${error?.message ?? String(error)}`);
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (error) {
      quarantineStorage(`JSON 损坏: ${error?.message ?? String(error)}`);
      return;
    }
    if (parsed?.version !== SESSION_TOOL_GRANTS_VERSION || !Array.isArray(parsed.grants)) {
      quarantineStorage('版本或结构不受支持');
      return;
    }
    for (const rawEntry of parsed.grants) {
      const entry = sanitizeStoredGrant(rawEntry);
      if (!entry) continue;
      const key = grantEntryKey(entry.sessionId, entry.connectionKey, entry.publicName);
      persistedGrants.set(key, entry);
      pendingRestoreKeys.add(key);
    }
  }

  loadSync();

  function enqueuePersist() {
    if (!filePath) return Promise.resolve();
    if (storageBlockedReason) {
      return Promise.reject(grantError(
        'SESSION_GRANTS_STORAGE_BLOCKED',
        `会话单工具授权存储不可读，已拒绝写入以避免覆盖：${storageBlockedReason}`,
        503,
      ));
    }
    const snapshot = {
      version: SESSION_TOOL_GRANTS_VERSION,
      updatedAt: now(),
      grants: [...persistedGrants.values()]
        .map((entry) => ({ ...entry }))
        .sort((a, b) => a.sessionId.localeCompare(b.sessionId)
          || a.connectionKey.localeCompare(b.connectionKey)
          || a.publicName.localeCompare(b.publicName)),
    };
    const next = writeQueue.catch(() => {}).then(() => writeJsonAtomic(filePath, snapshot));
    writeQueue = next;
    return next;
  }

  function recordNotRestored(sessionId, entry, reason, message) {
    if (!notRestoredBySession.has(sessionId)) notRestoredBySession.set(sessionId, []);
    const list = notRestoredBySession.get(sessionId);
    const exists = list.some((item) => item.connectionKey === entry.connectionKey && item.publicName === entry.publicName);
    if (!exists) {
      list.push({
        connectionKey: entry.connectionKey,
        serverName: entry.serverName,
        publicName: entry.publicName,
        toolName: entry.toolName,
        workspaceId: entry.workspaceId,
        restoreStatus: 'not_restored',
        reason,
        message,
      });
    }
  }

  function evaluateGrantForAgent(entry, agent, observedSet) {
    if (!agent || isForkOrSubagent(agent)) {
      return { ok: false, reason: 'SUBAGENT_FORBIDDEN', message: '子代理会话不允许恢复或继承单工具授权' };
    }
    const workspaceId = typeof workspaceIdForAgent === 'function' ? workspaceIdForAgent(agent) : undefined;
    if (typeof workspaceId !== 'string' || !workspaceId.trim() || workspaceId !== entry.workspaceId) {
      return { ok: false, reason: 'WORKSPACE_MISMATCH', message: '当前会话工作区与授权记录不一致' };
    }
    const record = records().find((candidate) => candidate.key === entry.connectionKey);
    if (!record) {
      return { ok: false, reason: 'CONNECTION_NOT_FOUND', message: '目标连接不存在或已删除' };
    }
    if (record.enabled === false) {
      return { ok: false, reason: 'CONNECTION_DISABLED', message: '目标连接已停用' };
    }
    if (normalizeInjectionMode(record.injectionMode, { t }) !== 'session') {
      return { ok: false, reason: 'INJECTION_MODE_CHANGED', message: '连接注入模式已变更' };
    }
    if (!isRecordVisible(record, agent)) {
      return { ok: false, reason: 'SCOPE_DENIED', message: '连接作用域已收窄，当前工作区不可见' };
    }
    if (observedSet !== null) {
      const owner = recordForPublicName(entry.publicName);
      if (!observedSet.has(entry.publicName) || !owner || owner.key !== record.key) {
        return { ok: false, reason: 'TOOL_NOT_OBSERVED', message: '工具已从 Host 消失或未观察到' };
      }
    }
    if (!isToolAllowed(entry.publicName, record)) {
      return { ok: false, reason: 'GOVERNANCE_DENIED', message: '工具已被治理策略拒绝' };
    }
    return { ok: true, record };
  }

  function recordForConnectionKey(connectionKey) {
    return records().find((candidate) => candidate.key === connectionKey) ?? null;
  }

  function dormantRecordFor(entry) {
    const record = recordForConnectionKey(entry.connectionKey);
    if (!record) return null;
    try {
      return isDormant(record) ? record : null;
    } catch (error) {
      logger?.warn?.(`session tool grants dormant check failed: ${error.message}`);
      return null;
    }
  }

  /** 休眠连接的唤醒是异步且可能失败的：每个连接单飞，并按最小间隔退避。 */
  function scheduleDormantWake(record) {
    if (disposed || !record?.key || typeof ensureProvisioned !== 'function') return;
    if (wakeAttempts.has(record.key)) return;
    const last = wakeAttemptedAt.get(record.key) ?? 0;
    if (now() - last < DORMANT_WAKE_RETRY_MS) return;
    wakeAttemptedAt.set(record.key, now());
    const attempt = Promise.resolve()
      .then(() => ensureProvisioned(record))
      .then(() => {
        if (disposed) return;
        refresh({ notifyExternal: true });
      })
      .catch((error) => logger?.warn?.(
        `session tool grants dormant wake "${record.key}" failed: ${error?.message ?? String(error)}`,
      ))
      .finally(() => {
        wakeAttempts.delete(record.key);
      });
    wakeAttempts.set(record.key, attempt);
  }

  /**
   * 连接处于休眠（未拉起）时工具必然观察不到，这不是“工具被删除”的证据。
   * 此时保留持久授权并标记 pending，尝试拉起连接，唤醒后再重新核验。
   */
  function keepWhileDormant(key, entry, check) {
    if (check.reason !== 'TOOL_NOT_OBSERVED') return false;
    const record = dormantRecordFor(entry);
    if (!record) return false;
    dormantPendingKeys.set(key, { connectionKey: entry.connectionKey, publicName: entry.publicName });
    scheduleDormantWake(record);
    return true;
  }

  function reconcileAgent(agent, observedSet) {
    const sid = sessionIdForAgent(agent);
    if (!sid) return false;
    let mutated = false;
    for (const [key, entry] of [...persistedGrants.entries()]) {
      if (entry.sessionId !== sid) continue;
      const check = evaluateGrantForAgent(entry, agent, observedSet);
      if (check.ok) {
        dormantPendingKeys.delete(key);
        if (pendingRestoreKeys.has(key)) {
          pendingRestoreKeys.delete(key);
          restoredKeys.add(key);
        }
      } else if (keepWhileDormant(key, entry, check)) {
        if (!pendingRestoreKeys.has(key)) pendingRestoreKeys.add(key);
        restoredKeys.delete(key);
        const diagList = notRestoredBySession.get(sid);
        if (diagList) {
          const nextDiag = diagList.filter((item) => !(item.connectionKey === entry.connectionKey && item.publicName === entry.publicName));
          if (nextDiag.length > 0) notRestoredBySession.set(sid, nextDiag);
          else notRestoredBySession.delete(sid);
        }
      } else {
        persistedGrants.delete(key);
        restoredKeys.delete(key);
        dormantPendingKeys.delete(key);
        if (pendingRestoreKeys.has(key)) {
          pendingRestoreKeys.delete(key);
          recordNotRestored(sid, entry, check.reason, check.message);
        }
        mutated = true;
      }
    }
    if (mutated) {
      void enqueuePersist().catch((err) => logger?.warn?.(`session tool grants persist failed: ${err.message}`));
    }
    return mutated;
  }

  /**
   * 是否持有该精确工具的授权。
   *
   * `forProvision`（T4 冷热）：目标工具此刻可能还没被 Host 观察到——例如连接处于
   * 休眠/冷启动，或正要为先激活再供给做判定。此时只看持久授权本身是否有效，
   * 不把「未观察到」当作「已消失」，否则冷启动链路永远无法自我唤醒。
   */
  function isGranted(agent, publicName, { forProvision = false } = {}) {
    if (disposed || !agent || isForkOrSubagent(agent)) return false;
    const sid = sessionIdForAgent(agent);
    if (!sid) return false;
    const record = recordForPublicName(publicName);
    if (!record || record.enabled === false || normalizeInjectionMode(record.injectionMode, { t }) !== 'session') return false;
    const key = grantEntryKey(sid, record.key, publicName);
    const entry = persistedGrants.get(key);
    if (!entry) return false;
    if (forProvision && isDormant(record)) return evaluateGrantForAgent(entry, agent, null).ok;
    const observed = observedPublicNames();
    if (observed === null) return false;
    const check = evaluateGrantForAgent(entry, agent, new Set(observed));
    if (!check.ok) return false;
    if (pendingRestoreKeys.has(key)) {
      pendingRestoreKeys.delete(key);
      restoredKeys.add(key);
    }
    return true;
  }

  function deniedNames(agent, observed) {
    return observed.filter((name) => {
      const record = recordForPublicName(name);
      return record
        && record.enabled !== false
        && normalizeInjectionMode(record.injectionMode, { t }) === 'session'
        && !(isToolAlwaysOn(name, record) && isRecordVisible(record, agent) && isToolAllowed(name, record))
        && !isGranted(agent, name)
        && !isExternallyActive(agent, name, record);
    });
  }

  function installRestriction(agent, denied) {
    const current = restrictions.get(agent);
    if (current && sameNames(current.denied, denied)) return;
    if (denied.length === 0) {
      current?.dispose?.();
      restrictions.delete(agent);
      return;
    }
    try {
      const dispose = agent.ctx.tools.restrict({ deny: denied });
      restrictions.set(agent, { denied, dispose });
      current?.dispose?.();
    } catch (error) {
      logger?.warn?.(`session tool grants restrict agent "${agent?.id ?? 'unknown'}" failed: ${error.message}`);
    }
  }

  function clearToolsChangeTimer() {
    if (toolsChangeTimer !== null) {
      clearTimeout(toolsChangeTimer);
      toolsChangeTimer = null;
    }
  }

  /**
   * tools/change 在冷启动/批量注册时可能连续触发；与 session-injection 一致，
   * 用固定 50ms 窗口合并为一次全刷，避免 N 次 Host 工具名读取 + 全量 reconcile。
   * 执行守卫本身逐次校验 observed，窗口内已删除的工具仍会立即被拒绝。
   */
  function scheduleToolsChangeRefresh() {
    if (disposed || !agentsMounted) return;
    if (toolsChangeTimer !== null) return;
    toolsChangeTimer = setTimeout(() => {
      toolsChangeTimer = null;
      refresh({ notifyExternal: true });
    }, TOOLS_CHANGE_COALESCE_MS);
    toolsChangeTimer.unref?.();
  }

  function refresh({ notifyExternal = false } = {}) {
    if (disposed) return;
    clearToolsChangeTimer();
    const observed = observedPublicNames();
    const observedSet = observed === null ? null : new Set(observed);
    let anyMutated = false;

    if (agentsMounted && !syncing) {
      syncing = true;
      try {
        const live = new Set(mountedAgentCtx?.agents?.list?.() ?? []);
        for (const agent of live) {
          if (reconcileAgent(agent, observedSet)) anyMutated = true;
          if (shouldManageRestriction && observed !== null) {
            installRestriction(agent, deniedNames(agent, observed));
          }
        }
        for (const agent of [...restrictions.keys()]) {
          if (!live.has(agent)) {
            restrictions.get(agent)?.dispose?.();
            restrictions.delete(agent);
          }
        }
      } finally {
        syncing = false;
      }
    }

    if (notifyExternal || anyMutated) {
      onChange?.();
    }
  }

  const disposeGuard = typeof ctx.tools?.guard === 'function'
    ? ctx.tools.guard((execution) => {
        const record = recordForPublicName(execution.name);
        if (!record || normalizeInjectionMode(record.injectionMode, { t }) !== 'session') return undefined;
        if (record.enabled === false) return t('MCP 工具 {name} 所属连接已停用', { name: execution.name });
        if (!isToolAllowed(execution.name, record)) return t('MCP 工具 {name} 已被治理策略拒绝', { name: execution.name });
        if (!execution.agent) {
          if (isToolAlwaysOn(execution.name, record) && isRecordVisible(record, null)) return undefined;
          return t('MCP 工具 {name} 需要当前会话显式授权', { name: execution.name });
        }
        if (!isRecordVisible(record, execution.agent)) return t('MCP 工具 {name} 不属于当前工作区', { name: execution.name });
        if (isToolAlwaysOn(execution.name, record)) return undefined;
        if (isGranted(execution.agent, execution.name)) return undefined;
        if (isExternallyActive(execution.agent, execution.name, record)) return undefined;
        return t('MCP 工具 {name} 未在当前会话授权或已失效', { name: execution.name });
      })
    : null;

  function capabilities() {
    return {
      executionGuard: Boolean(disposeGuard),
      visibilityRestriction: agentsMounted && typeof ctx.tools?.restrict === 'function' && supportsHostToolNames(ctx.tools),
      persistentStorage: Boolean(filePath) && !storageBlockedReason,
      storageBlockedReason,
    };
  }

  function assertCapabilities() {
    const caps = capabilities();
    if (!caps.executionGuard || !caps.visibilityRestriction) {
      throw grantError('CAPABILITIES_UNAVAILABLE', t('当前 DSH Host 不同时支持 tools.guard 与 Agent tools.restrict，不能安全启用单工具会话授权'), 503);
    }
  }

  function buildStatus(agent) {
    if (!agent) throw grantError('SESSION_UNAVAILABLE', '无法取得当前会话列表', 404);
    const sid = sessionIdForAgent(agent);
    const workspaceId = typeof workspaceIdForAgent === 'function' ? (workspaceIdForAgent(agent) ?? null) : null;
    if (!sid) {
      return {
        ok: true,
        sessionId: String(agent.id ?? ''),
        workspaceId,
        grants: [],
        restoreStatus: 'not_restored',
        notRestored: [{
          connectionKey: null,
          serverName: null,
          publicName: null,
          toolName: null,
          workspaceId,
          restoreStatus: 'not_restored',
          reason: 'SUBAGENT_FORBIDDEN',
          message: '子代理会话不允许继承或使用单工具授权',
        }],
        activeCount: 0,
        snapshotNote: SESSION_TOOL_GRANTS_SNAPSHOT_NOTE,
      };
    }

    const observed = observedPublicNames();
    const observedSet = observed === null ? null : new Set(observed);
    const mutated = reconcileAgent(agent, observedSet);
    if (mutated) onChange?.();

    const grants = [];
    for (const [key, entry] of persistedGrants.entries()) {
      if (entry.sessionId !== sid) continue;
      const pendingDormant = dormantPendingKeys.has(key);
      grants.push({
        ...entry,
        restoreStatus: restoredKeys.has(key) ? 'restored' : pendingDormant ? 'pending' : 'active',
        ...(pendingDormant ? { pendingReason: 'CONNECTION_DORMANT' } : {}),
      });
    }
    grants.sort((a, b) => a.publicName.localeCompare(b.publicName));

    const notRestored = [...(notRestoredBySession.get(sid) ?? [])];
    let restoreStatus = 'none';
    if (notRestored.length > 0) {
      restoreStatus = grants.some((item) => item.restoreStatus === 'restored') ? 'partial' : 'not_restored';
    } else if (grants.some((item) => item.restoreStatus === 'restored')) {
      restoreStatus = 'restored';
    } else if (grants.some((item) => item.restoreStatus === 'pending')) {
      restoreStatus = 'pending';
    } else if (grants.length > 0) {
      restoreStatus = 'active';
    }

    return {
      ok: true,
      sessionId: sid,
      workspaceId,
      grants,
      restoreStatus,
      notRestored,
      activeCount: grants.length,
      snapshotNote: SESSION_TOOL_GRANTS_SNAPSHOT_NOTE,
    };
  }

  async function grant(agent, input = {}) {
    if (disposed) throw grantError('DISPOSED', '控制器已释放', 503);
    assertWritable();
    if (!agent) throw grantError('SESSION_UNAVAILABLE', '无法取得当前会话', 404);
    if (isForkOrSubagent(agent)) throw grantError('SUBAGENT_FORBIDDEN', '子代理会话不允许获取或继承单工具授权', 403);
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw grantError('INVALID_BODY', '授权参数格式无效', 400);
    }
    for (const forbiddenKey of FORBIDDEN_BATCH_KEYS) {
      if (forbiddenKey in input && input[forbiddenKey] !== undefined) {
        throw grantError('BATCH_GRANT_FORBIDDEN', '单工具授权一次仅允许启用一个精确工具', 400);
      }
    }
    assertCapabilities();

    const sid = sessionIdForAgent(agent);
    if (!sid) throw grantError('SESSION_UNAVAILABLE', '无法取得当前会话标识', 404);

    const workspaceId = typeof workspaceIdForAgent === 'function' ? workspaceIdForAgent(agent) : undefined;
    if (typeof workspaceId !== 'string' || !workspaceId.trim()) {
      throw grantError('WORKSPACE_UNAVAILABLE', '无法解析当前会话所属工作区，拒绝授权', 403);
    }

    const connectionKey = typeof input.connectionKey === 'string' ? input.connectionKey.trim() : '';
    if (!connectionKey) throw grantError('INVALID_CONNECTION_KEY', 'connectionKey 必填', 400);

    const publicName = validateSinglePublicToolName(input.publicName, { t });

    const record = records().find((candidate) => candidate.key === connectionKey);
    if (!record) throw grantError('CONNECTION_NOT_FOUND', `连接 "${connectionKey}" 不存在`, 404);
    if (record.enabled === false) throw grantError('CONNECTION_DISABLED', `连接 "${record.name || record.serverName}" 已停用`, 403);
    if (normalizeInjectionMode(record.injectionMode, { t }) !== 'session') {
      throw grantError('CONNECTION_NOT_SESSION_MODE', `连接 "${record.name || record.serverName}" 未设为“按会话启用”`, 400);
    }
    if (!isRecordVisible(record, agent)) {
      throw grantError('SCOPE_DENIED', `连接 "${record.name || record.serverName}" 不属于当前工作区`, 403);
    }

    const owner = recordForPublicName(publicName);
    if (!owner || owner.key !== record.key) {
      throw grantError('TOOL_CONNECTION_MISMATCH', `工具 "${publicName}" 不属于连接 "${record.name || record.serverName}"`, 400);
    }
    if (!isToolAllowed(publicName, record)) {
      throw grantError('GOVERNANCE_DENIED', `工具 "${publicName}" 已被治理策略拒绝`, 403);
    }

    let observed = observedPublicNames();
    if (observed === null) throw grantError('HOST_TOOLS_UNAVAILABLE', 'Host 工具名称读取失败，暂不能授权工具', 503);
    if (!observed.includes(publicName) && typeof ensureProvisioned === 'function') {
      try {
        await ensureProvisioned(record);
      } catch (err) {
        throw grantError('PROVISION_FAILED', `按需拉起连接 "${record.name || record.serverName}" 失败：${err?.message ?? String(err)}`, 503);
      }
      observed = observedPublicNames();
      if (observed === null) throw grantError('HOST_TOOLS_UNAVAILABLE', 'Host 工具名称读取失败，暂不能授权工具', 503);
    }
    if (!observed.includes(publicName)) {
      throw grantError('TOOL_NOT_OBSERVED', `Host 尚未观察到工具 "${publicName}"`, 404);
    }

    const key = grantEntryKey(sid, record.key, publicName);
    const entry = {
      sessionId: sid,
      workspaceId: workspaceId.trim(),
      connectionKey: record.key,
      serverName: String(record.serverName),
      publicName,
      toolName: resolveToolName(publicName, record),
      grantedAt: now(),
    };

    // P2-9: 先记下内存前态，持久化失败时整体回滚，避免内存里留下“重启即失效”的幽灵授权。
    const previousEntry = persistedGrants.get(key);
    const previousPending = pendingRestoreKeys.has(key);
    const previousRestored = restoredKeys.has(key);
    const previousDiag = notRestoredBySession.get(sid);

    persistedGrants.set(key, entry);
    pendingRestoreKeys.delete(key);
    restoredKeys.delete(key);
    const diagList = notRestoredBySession.get(sid);
    if (diagList) {
      const nextDiag = diagList.filter((item) => !(item.connectionKey === record.key && item.publicName === publicName));
      if (nextDiag.length > 0) notRestoredBySession.set(sid, nextDiag);
      else notRestoredBySession.delete(sid);
    }

    try {
      await enqueuePersist();
    } catch (err) {
      if (previousEntry === undefined) persistedGrants.delete(key);
      else persistedGrants.set(key, previousEntry);
      if (previousPending) pendingRestoreKeys.add(key);
      else pendingRestoreKeys.delete(key);
      if (previousRestored) restoredKeys.add(key);
      else restoredKeys.delete(key);
      if (previousDiag === undefined) notRestoredBySession.delete(sid);
      else notRestoredBySession.set(sid, previousDiag);
      throw err;
    }
    refresh({ notifyExternal: true });

    const st = buildStatus(agent);
    return {
      ok: true,
      grant: { ...entry },
      snapshotNote: SESSION_TOOL_GRANTS_SNAPSHOT_NOTE,
      activeCount: st.activeCount,
    };
  }

  async function revoke(agent, input = {}) {
    if (disposed) throw grantError('DISPOSED', '控制器已释放', 503);
    if (!agent) throw grantError('SESSION_UNAVAILABLE', '无法取得当前会话', 404);
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw grantError('INVALID_BODY', '撤销参数格式无效', 400);
    }
    for (const forbiddenKey of FORBIDDEN_BATCH_KEYS) {
      if (forbiddenKey in input && input[forbiddenKey] !== undefined) {
        throw grantError('BATCH_GRANT_FORBIDDEN', '单工具撤销一次仅支持单个精确 publicName', 400);
      }
    }
    const sid = sessionIdForAgent(agent);
    if (!sid) throw grantError('SESSION_UNAVAILABLE', '无法取得当前会话标识', 404);

    const publicName = validateSinglePublicToolName(input.publicName, { t });
    let connectionKey = '';
    if (input.connectionKey !== undefined && input.connectionKey !== null) {
      if (typeof input.connectionKey !== 'string' || !input.connectionKey.trim()) {
        throw grantError('INVALID_CONNECTION_KEY', 'connectionKey 必须是非空字符串', 400);
      }
      connectionKey = input.connectionKey.trim();
    }

    let revoked = false;
    const revokedKeys = new Set();
    for (const [key, entry] of [...persistedGrants.entries()]) {
      if (entry.sessionId !== sid || entry.publicName !== publicName) continue;
      if (connectionKey && entry.connectionKey !== connectionKey) continue;
      persistedGrants.delete(key);
      pendingRestoreKeys.delete(key);
      restoredKeys.delete(key);
      revokedKeys.add(entry.connectionKey);
      revoked = true;
    }

    if (revoked) {
      await enqueuePersist();
      refresh({ notifyExternal: true });
      if (typeof releaseIfIdle === 'function') {
        const allRecords = records();
        for (const rKey of revokedKeys) {
          const rec = allRecords.find((candidate) => candidate.key === rKey);
          if (rec) {
            try { await releaseIfIdle(rec); } catch (err) {
              logger?.warn?.(`session-tool-grants releaseIfIdle "${rKey}" failed: ${err?.message ?? String(err)}`);
            }
          }
        }
      }
    }

    const st = buildStatus(agent);
    return {
      ok: true,
      revoked,
      activeCount: st.activeCount,
      snapshotNote: SESSION_TOOL_GRANTS_SNAPSHOT_NOTE,
    };
  }

  /**
   * 内部批量撤销（供 /mcp drop 使用）：撤销当前会话（可限定连接）的全部单工具授权。
   * HTTP 路由仍只允许单工具精确撤销，批量入口不对外暴露。
   */
  async function revokeGrantsForSession(agent, { connectionKeys } = {}) {
    if (disposed) throw grantError('DISPOSED', '控制器已释放', 503);
    if (!agent) throw grantError('SESSION_UNAVAILABLE', '无法取得当前会话', 404);
    const empty = { ok: true, revoked: [], activeCount: 0, snapshotNote: SESSION_TOOL_GRANTS_SNAPSHOT_NOTE };
    const sid = sessionIdForAgent(agent);
    if (!sid) return empty;
    const scope = connectionKeys === undefined ? null : new Set([...(connectionKeys ?? [])].map(String));
    const matches = (entry) => entry.sessionId === sid && (!scope || scope.has(entry.connectionKey));
    if ([...persistedGrants.values()].some(matches)) assertWritable();

    const revoked = [];
    const revokedKeys = new Set();
    for (const [key, entry] of [...persistedGrants.entries()]) {
      if (!matches(entry)) continue;
      persistedGrants.delete(key);
      pendingRestoreKeys.delete(key);
      restoredKeys.delete(key);
      dormantPendingKeys.delete(key);
      revoked.push({ connectionKey: entry.connectionKey, publicName: entry.publicName });
      revokedKeys.add(entry.connectionKey);
    }

    if (revoked.length > 0) {
      await enqueuePersist();
      refresh({ notifyExternal: true });
      if (typeof releaseIfIdle === 'function') {
        for (const rKey of revokedKeys) {
          const rec = recordForConnectionKey(rKey);
          if (!rec) continue;
          try {
            await releaseIfIdle(rec);
          } catch (err) {
            logger?.warn?.(`session tool grants releaseIfIdle "${rKey}" failed: ${err?.message ?? String(err)}`);
          }
        }
      }
    }

    const st = buildStatus(agent);
    return { ok: true, revoked, activeCount: st.activeCount, snapshotNote: SESSION_TOOL_GRANTS_SNAPSHOT_NOTE };
  }

  async function getSessionGrants(agent) {
    const st = buildStatus(agent);
    await writeQueue.catch(() => {});
    return st;
  }

  function grantedSetForAgent(agent) {
    const sid = sessionIdForAgent(agent);
    if (!sid || isForkOrSubagent(agent)) return new Set();
    const st = buildStatus(agent);
    return new Set(st.grants.map((item) => item.publicName));
  }

  function hasActiveGrantForConnection(agent, connectionKey) {
    if (!agent || !connectionKey || isForkOrSubagent(agent)) return false;
    const sid = sessionIdForAgent(agent);
    if (!sid) return false;
    for (const entry of persistedGrants.values()) {
      if (entry.sessionId === sid && entry.connectionKey === connectionKey && isGranted(agent, entry.publicName)) {
        return true;
      }
    }
    return false;
  }

  function hasPersistedGrantsForConnection(connectionKey) {
    if (!connectionKey) return false;
    for (const entry of persistedGrants.values()) {
      if (entry.connectionKey === connectionKey) return true;
    }
    return false;
  }

  function forgetConnection(connectionKey) {
    if (!connectionKey) return false;
    let changed = false;
    for (const [key, entry] of [...persistedGrants.entries()]) {
      if (entry.connectionKey !== connectionKey) continue;
      persistedGrants.delete(key);
      restoredKeys.delete(key);
      dormantPendingKeys.delete(key);
      if (pendingRestoreKeys.has(key)) {
        pendingRestoreKeys.delete(key);
        recordNotRestored(entry.sessionId, entry, 'CONNECTION_DISCONNECTED', '连接已移除或变更模式');
      }
      changed = true;
    }
    if (changed) {
      void enqueuePersist().catch((err) => logger?.warn?.(`session tool grants persist failed: ${err.message}`));
      refresh({ notifyExternal: true });
    }
    return changed;
  }

  function forgetSession(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return false;
    let changed = false;
    for (const [key, entry] of [...persistedGrants.entries()]) {
      if (entry.sessionId !== sid) continue;
      persistedGrants.delete(key);
      pendingRestoreKeys.delete(key);
      restoredKeys.delete(key);
      dormantPendingKeys.delete(key);
      changed = true;
    }
    notRestoredBySession.delete(sid);
    if (changed) {
      void enqueuePersist().catch((err) => logger?.warn?.(`session tool grants persist failed: ${err.message}`));
      refresh({ notifyExternal: true });
    }
    return changed;
  }

  function mountAgents(agentCtx) {
    agentMountDispose?.();
    agentsMounted = true;
    mountedAgentCtx = agentCtx;
    const stopCreated = agentCtx.on?.('agent/created', () => refresh({ notifyExternal: true }));
    const stopDisposed = agentCtx.on?.('agent/disposed', ({ agent }) => {
      restrictions.get(agent)?.dispose?.();
      restrictions.delete(agent);
    });
    const stopToolsChange = agentCtx.on?.('tools/change', () => scheduleToolsChangeRefresh());
    const stopSessionDeleted = agentCtx.on?.('session/deleted', (payload) => {
      forgetSession(payload?.sessionId ?? payload?.id ?? payload);
    });
    stopCtxSessionDeleted?.();
    stopCtxSessionDeleted = ctx.on?.('session/deleted', (payload) => {
      forgetSession(payload?.sessionId ?? payload?.id ?? payload);
    }) ?? null;

    refresh({ notifyExternal: true });

    agentMountDispose = () => {
      agentsMounted = false;
      mountedAgentCtx = null;
      stopCreated?.();
      stopDisposed?.();
      stopToolsChange?.();
      stopSessionDeleted?.();
      stopCtxSessionDeleted?.();
      stopCtxSessionDeleted = null;
      for (const entry of restrictions.values()) entry.dispose?.();
      restrictions.clear();
      agentMountDispose = null;
    };
    return agentMountDispose;
  }

  async function load() {
    loadSync();
    refresh({ notifyExternal: true });
  }

  async function flush() {
    await writeQueue;
    await Promise.allSettled([...wakeAttempts.values()]);
    await writeQueue.catch(() => {});
  }

  return {
    load,
    flush,
    refresh,
    mountAgents,
    capabilities,
    isGranted,
    grantedSetForAgent,
    hasActiveGrantForConnection,
    hasPersistedGrantsForConnection,
    status: buildStatus,
    getSessionGrants,
    grant,
    revoke,
    revokeGrantsForSession,
    forgetConnection,
    forgetSession,
    dispose() {
      if (disposed) return;
      disposed = true;
      clearToolsChangeTimer();
      for (const attempt of wakeAttempts.values()) attempt.catch?.(() => {});
      wakeAttempts.clear();
      agentMountDispose?.();
      disposeGuard?.();
    },
  };
}

/**
 * Mount owner-authenticated HTTP routes for single-tool persistent session grants:
 * - POST /mcp-connector/session-tool-grant
 * - POST /mcp-connector/session-tool-revoke
 * - GET  /mcp-connector/session-tool-grants?sessionId=<id>
 */
export function registerSessionToolGrantRoutes(ctx, { sessionToolGrants, findAgent, trustedHosts = [], logger } = {}) {
  if (typeof ctx?.inject !== 'function' || !sessionToolGrants) return;

  let agentsService = null;
  try {
    ctx.inject(['agents'], (aCtx) => aCtx.effect(() => {
      agentsService = aCtx.agents;
      return () => { if (agentsService === aCtx.agents) agentsService = null; };
    }, 'mcp-connector.session-tool-grants-agents'));
  } catch {}

  function resolveAgent(sessionId) {
    if (!sessionId) return null;
    if (typeof findAgent === 'function') return findAgent(sessionId) ?? null;
    const byGet = agentsService?.get?.(sessionId);
    if (byGet && !isForkOrSubagent(byGet)) return byGet;
    const list = agentsService?.list?.() ?? [];
    return list.find((a) => a.id === sessionId)
      ?? list.find((a) => !isForkOrSubagent(a) && a.session?.id === sessionId)
      ?? null;
  }

  /** 与 /mcp-connector/api 同等的主机信任栅栏：回环或部署声明的可信 Host，且非跨站。 */
  function assertTrustedHost(req) {
    if (isTrustedWebRequest(req, trustedHosts)) return;
    throw grantError('CSRF_FORBIDDEN', '拒绝不受信任的 Host 或跨站请求', 403);
  }

  function admitOwner(wctx, req, res) {
    const admission = wctx.connection?.admit?.(req);
    if (!admission || typeof admission !== 'object' || 'rejection' in admission) {
      const status = Number.isInteger(admission?.rejection) ? admission.rejection : 401;
      writeJsonResponse(res, status, { ok: false, message: status === 401 ? 'unauthorized' : 'forbidden' });
      return false;
    }
    if (admission.peer?.signal?.aborted || admission.peer?.principal?.kind !== 'owner') {
      writeJsonResponse(res, 403, { ok: false, message: 'forbidden' });
      return false;
    }
    return true;
  }

  ctx.inject(['webServer', 'connection'], (wctx) => wctx.effect(() => {
    const stopGrant = wctx.webServer.register({
      kind: 'exact',
      path: '/mcp-connector/session-tool-grant',
      handler: async (req, res) => {
        if (!admitOwner(wctx, req, res)) return;
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' });
          res.end();
          return;
        }
        try {
          assertJsonContentType(req);
          assertTrustedHost(req);
          assertSameOriginRequest(req, SESSION_TOOL_GRANT_MARKER);
          const body = await readJsonBody(req);
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
          if (!sessionId) {
            return writeJsonResponse(res, 400, { ok: false, code: 'SESSION_UNAVAILABLE', message: '缺少 sessionId，无法取得当前会话' });
          }
          const agent = resolveAgent(sessionId);
          if (!agent) {
            return writeJsonResponse(res, 404, { ok: false, code: 'SESSION_UNAVAILABLE', message: '无法取得当前会话', sessionId });
          }
          const result = await sessionToolGrants.grant(agent, body);
          return writeJsonResponse(res, 200, result);
        } catch (error) {
          const status = Number.isInteger(error?.statusCode) ? error.statusCode : 400;
          const code = error?.code ?? 'GRANT_FAILED';
          logger?.warn?.(`session-tool-grant rejected (${code}): ${error.message}`);
          return writeJsonResponse(res, status, { ok: false, code, message: error.message });
        }
      },
    });

    const stopRevoke = wctx.webServer.register({
      kind: 'exact',
      path: '/mcp-connector/session-tool-revoke',
      handler: async (req, res) => {
        if (!admitOwner(wctx, req, res)) return;
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' });
          res.end();
          return;
        }
        try {
          assertJsonContentType(req);
          assertTrustedHost(req);
          assertSameOriginRequest(req, SESSION_TOOL_REVOKE_MARKER);
          const body = await readJsonBody(req);
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
          if (!sessionId) {
            return writeJsonResponse(res, 400, { ok: false, code: 'SESSION_UNAVAILABLE', message: '缺少 sessionId，无法取得当前会话' });
          }
          const agent = resolveAgent(sessionId);
          if (!agent) {
            return writeJsonResponse(res, 404, { ok: false, code: 'SESSION_UNAVAILABLE', message: '无法取得当前会话', sessionId });
          }
          const result = await sessionToolGrants.revoke(agent, body);
          return writeJsonResponse(res, 200, result);
        } catch (error) {
          const status = Number.isInteger(error?.statusCode) ? error.statusCode : 400;
          const code = error?.code ?? 'REVOKE_FAILED';
          logger?.warn?.(`session-tool-revoke rejected (${code}): ${error.message}`);
          return writeJsonResponse(res, status, { ok: false, code, message: error.message });
        }
      },
    });

    const stopList = wctx.webServer.register({
      kind: 'exact',
      path: '/mcp-connector/session-tool-grants',
      handler: async (req, res) => {
        if (!admitOwner(wctx, req, res)) return;
        if (req.method !== 'GET') {
          res.writeHead(405, { allow: 'GET' });
          res.end();
          return;
        }
        const sessionId = new URL(req.url ?? '/', 'http://localhost').searchParams.get('sessionId')?.trim() || '';
        if (!sessionId) {
          return writeJsonResponse(res, 400, {
            ok: false,
            code: 'SESSION_UNAVAILABLE',
            message: '无法取得当前会话列表',
            sessionId: null,
            grants: [],
            restoreStatus: 'not_restored',
            snapshotNote: SESSION_TOOL_GRANTS_SNAPSHOT_NOTE,
          });
        }
        const agent = resolveAgent(sessionId);
        if (!agent) {
          return writeJsonResponse(res, 404, {
            ok: false,
            code: 'SESSION_UNAVAILABLE',
            message: '无法取得当前会话列表',
            sessionId,
            grants: [],
            restoreStatus: 'not_restored',
            snapshotNote: SESSION_TOOL_GRANTS_SNAPSHOT_NOTE,
          });
        }
        try {
          const result = await sessionToolGrants.getSessionGrants(agent);
          return writeJsonResponse(res, 200, result);
        } catch (error) {
          const status = Number.isInteger(error?.statusCode) ? error.statusCode : 400;
          return writeJsonResponse(res, status, {
            ok: false,
            code: error?.code ?? 'SESSION_GRANTS_FAILED',
            message: error.message,
            sessionId,
            grants: [],
            restoreStatus: 'not_restored',
            snapshotNote: SESSION_TOOL_GRANTS_SNAPSHOT_NOTE,
          });
        }
      },
    });

    return () => {
      stopGrant?.();
      stopRevoke?.();
      stopList?.();
    };
  }, 'mcp-connector: session-tool-grants'));
}
