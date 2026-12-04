/**
 * 实时工作区解析（P1）。
 *
 * 宿主切换工作目录走的是 `agent.session.append('working-directory/change', { cwd })`，
 * 并在 ctx 上广播 `session/event (session, event)`；新版宿主改用
 * `workspace-root/change`（语义等价，且可能**不带** cwd）。两者都**不会**重写
 * session.header.cwd，也**不会**迁移 `WorkspaceEntity.sessionIds`（后者只在建会话时写入一次）。
 *
 * 因此本模块把“实时事实”和“创建期事实”分开收集：
 *   实时：session/event 的 working-directory/change 与 workspace-root/change →
 *         agent.session 事件日志 → session projections.workingDirectory →
 *         ctx.workingDirectory 服务 → agent.workingDirectory / agent.cwd
 *   创建期：workspace.sessionIds、session.header.cwd
 *
 * 解析顺序（resolveWorkspaceId）：
 *   1) 有实时事实且已离开创建期 header.cwd → 只按实时路径解析；解析不到就返回
 *      undefined（绑定未知），绝不回退创建期 sessionIds，否则 cd 之后仍被锁在旧项目。
 *   2) 会话发生过目录变更事件、但实时 cwd 完全读不到（服务缺失 / 为空 / 读取抛错 /
 *      新版事件不带 cwd）→ 同样返回 undefined（fail closed）：变更之后不得再用创建期
 *      sessionIds 重新授权。
 *   3) 无实时事实（或未离开 header.cwd）→ workspace.sessionIds → header.cwd →
 *      父会话 sessionIds → 父 Agent 链。
 *
 * 路径身份：注册路径比较只归一化分隔符与 Windows 盘符大小写，不 trim、不整体小写，
 * 否则仅以首尾空白或大小写区分的两个已注册工作区会被合并成同一个绑定。
 */

import { normalize, resolve, sep } from 'node:path';

/** `working-directory/change` 的 session 事件类型。 */
export const WORKING_DIRECTORY_EVENT = 'working-directory/change';

/** 新版宿主的根目录变更事件类型（语义等价，事件里可能不带 cwd）。 */
export const WORKSPACE_ROOT_CHANGE_EVENT = 'workspace-root/change';

/** 事件日志回溯上限：cd 之后大多数会话的最新事件就在尾部。 */
const MAX_EVENT_SCAN = 64;

/** 所有“会话根目录变更”事件类型（新旧宿主）。 */
const ROOT_CHANGE_EVENTS = [WORKING_DIRECTORY_EVENT, WORKSPACE_ROOT_CHANGE_EVENT];

function pickString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** 会话标识候选（对象取 id/sessionId，字符串原样）。 */
function sessionKeysOf(value) {
  const keys = [];
  const push = (candidate) => {
    const id = pickString(candidate);
    if (id) keys.push(id);
  };
  if (typeof value === 'string') {
    push(value);
    return keys;
  }
  push(member(value, 'id'));
  push(member(value, 'sessionId'));
  return keys;
}

function member(target, key) {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return undefined;
  try {
    return target[key];
  } catch {
    return undefined;
  }
}

/** 平台的路径比较键：正反斜杠归一 + 仅 Windows 盘符小写（保留首尾空白与其余大小写）。 */
export function defaultNormalizePath(target) {
  if (typeof target !== 'string' || !target.length) return '';
  try {
    const normalized = normalize(resolve(target));
    return process.platform === 'win32' ? normalized.replace(/^[A-Z]:/, (drive) => drive.toLowerCase()) : normalized;
  } catch {
    return '';
  }
}

/** 是否为“会话根目录变更”事件（working-directory/change 或 workspace-root/change）。 */
export function isWorkspaceRootChangeEvent(event) {
  if (!event || typeof event !== 'object') return false;
  return ROOT_CHANGE_EVENTS.includes(member(event, 'type'));
}

/** 根目录变更事件的 data.cwd；新版 workspace-root/change 允许不带 cwd（返回 ''）。 */
export function rootChangeEventCwd(event) {
  if (!isWorkspaceRootChangeEvent(event)) return '';
  return pickString(member(member(event, 'data'), 'cwd'));
}

/** 非空 data.cwd of a working-directory/change session event. */
export function workingDirectoryEventCwd(event) {
  if (!event || typeof event !== 'object') return '';
  if (member(event, 'type') !== WORKING_DIRECTORY_EVENT) return '';
  return pickString(member(member(event, 'data'), 'cwd'));
}

/**
 * 事件日志里最新一条根目录变更事件。
 * 返回 `{ found, cwd }`：found 表示“会话变更过”，cwd 为空表示变更后路径未知
 * （新版 workspace-root/change 不带 cwd）——调用方必须据此 fail closed，
 * 不能回退到更早的 cwd。
 */
function scanLatestRootChange(container) {
  if (!container) return { found: false, cwd: '' };
  const events = member(container, 'events');
  if (Array.isArray(events)) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (!isWorkspaceRootChangeEvent(events[i])) continue;
      return { found: true, cwd: rootChangeEventCwd(events[i]) };
    }
  }
  const eventAt = member(container, 'eventAt');
  const seq = member(container, 'seq');
  if (typeof eventAt === 'function' && typeof seq === 'number' && Number.isFinite(seq) && seq > 0) {
    const lower = Math.max(0, seq - MAX_EVENT_SCAN);
    for (let i = seq - 1; i >= lower; i -= 1) {
      let event;
      try {
        event = eventAt.call(container, i);
      } catch {
        break;
      }
      if (!isWorkspaceRootChangeEvent(event)) continue;
      return { found: true, cwd: rootChangeEventCwd(event) };
    }
  }
  return { found: false, cwd: '' };
}

/** 最新一条 working-directory/change 的 cwd（向后兼容：只看旧事件类型）。 */
export function latestWorkingDirectoryEvent(container) {
  if (!container) return '';
  const events = member(container, 'events');
  if (Array.isArray(events)) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const cwd = workingDirectoryEventCwd(events[i]);
      if (cwd) return cwd;
    }
  }
  const eventAt = member(container, 'eventAt');
  const seq = member(container, 'seq');
  if (typeof eventAt === 'function' && typeof seq === 'number' && Number.isFinite(seq) && seq > 0) {
    const lower = Math.max(0, seq - MAX_EVENT_SCAN);
    for (let i = seq - 1; i >= lower; i -= 1) {
      let event;
      try {
        event = eventAt.call(container, i);
      } catch {
        break;
      }
      const cwd = workingDirectoryEventCwd(event);
      if (cwd) return cwd;
    }
  }
  return '';
}

/** 最新一条根目录变更事件的 cwd（新旧事件类型都看；事件不带 cwd 时返回 ''）。 */
export function latestRootChangeEventCwd(container) {
  return scanLatestRootChange(container).cwd;
}

/** 事件日志里是否出现过根目录变更事件（含不带 cwd 的新版事件）。 */
export function sessionRootChanged(container) {
  return scanLatestRootChange(container).found;
}

/** runtime 投影里的工作目录（projections.values.workingDirectory / projections.workingDirectory）。 */
function projectionWorkingDirectory(record) {
  const projections = member(record, 'projections');
  const values = member(projections, 'values');
  return pickString(member(values, 'workingDirectory'), member(projections, 'workingDirectory'));
}

/** 已注册工作区按路径匹配：精确命中优先，否则取最长前缀（子目录归到最近的根）。 */
export function workspaceIdForPath(workspaces, cwd, normalizePath = defaultNormalizePath) {
  const key = normalizePath(cwd);
  if (!key) return undefined;
  let best = null;
  let bestLen = -1;
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    const wsKey = normalizePath(member(workspace, 'path'));
    if (!wsKey) continue;
    if (wsKey === key) return String(member(workspace, 'id'));
    const prefix = wsKey.endsWith(sep) ? wsKey : `${wsKey}${sep}`;
    if (key.startsWith(prefix) && wsKey.length > bestLen) {
      best = workspace;
      bestLen = wsKey.length;
    }
  }
  return best ? String(member(best, 'id')) : undefined;
}

/**
 * 实时工作区跟踪器。
 *
 * @param {object} ctx Host 上下文（只用到可选的 `on` / `workingDirectory`）
 * @param {object} [options]
 * @param {(message: string) => void} [options.logger] 仅用于 warn
 * @param {(event: { sessionId: string, cwd: string }) => void} [options.onDirectoryChange]
 *   目录变更回调：上层在此立刻重算工作区可见性与工具守卫。
 * @param {(target: string) => string} [options.normalizePath] 路径比较键（默认平台归一）
 */
export function createLiveWorkspaceTracker(ctx, {
  logger,
  onDirectoryChange,
  normalizePath = defaultNormalizePath,
} = {}) {
  const liveCwdBySession = new Map();
  // 发生过目录变更事件的会话：事件到达即变更，之后若实时 cwd 不可读必须 fail closed。
  const changedSessions = new Set();
  const stops = [];
  let disposed = false;
  let offSessionEvent = null;
  let workingDirectoryProbed = false;
  let workingDirectoryService = null;

  /** Agent 侧的会话标识候选（agent.id / agent.session / agent.sessionId）。 */
  function agentSessionKeys(agent) {
    return [
      ...sessionKeysOf(member(agent, 'session')),
      ...sessionKeysOf(member(agent, 'id')),
      ...sessionKeysOf(member(agent, 'sessionId')),
    ];
  }

  function liveCwdForSession(sessionId) {
    const id = pickString(sessionId);
    return id ? (liveCwdBySession.get(id) ?? '') : '';
  }

  /** 记录一条实时 cwd；返回是否发生变化（重复事件不触发刷新）。 */
  function note(sessionId, cwd) {
    if (disposed) return false;
    const id = pickString(sessionId);
    const next = pickString(cwd);
    if (!id || !next) return false;
    if (liveCwdBySession.get(id) === next) return false;
    liveCwdBySession.set(id, next);
    return true;
  }

  /**
   * 标记会话“发生过根目录变更”：事件到达即变更，即使事件本身不带 cwd。
   * 之后若实时 cwd 读不到，resolveWorkspaceId 必须 fail closed。
   */
  function markChanged(...values) {
    if (disposed) return false;
    let added = false;
    for (const value of values) {
      for (const key of sessionKeysOf(value)) {
        if (!changedSessions.has(key)) {
          changedSessions.add(key);
          added = true;
        }
      }
    }
    return added;
  }

  function hasChanged(...values) {
    return values.some((value) => sessionKeysOf(value).some((key) => changedSessions.has(key)));
  }

  /** 会话销毁：丢掉它的实时路径与变更标记，避免 id 复用时带着旧事实。 */
  function forgetSession(...values) {
    for (const value of values) {
      for (const key of sessionKeysOf(value)) {
        liveCwdBySession.delete(key);
        changedSessions.delete(key);
      }
    }
  }

  function workingDirectoryFromService(agent, session) {
    if (!workingDirectoryProbed) {
      workingDirectoryProbed = true;
      try {
        workingDirectoryService = ctx?.workingDirectory ?? null;
      } catch {
        // Cordis 对未注入的服务访问会抛错（可选链拦不住）：当作服务不存在。
        workingDirectoryService = null;
      }
    }
    if (!workingDirectoryService) return '';
    const subject = session ?? agent ?? undefined;
    for (const name of ['get', 'pathOf', 'of']) {
      const fn = member(workingDirectoryService, name);
      if (typeof fn !== 'function') continue;
      let value;
      try {
        value = fn.call(workingDirectoryService, subject);
      } catch {
        continue;
      }
      if (typeof value === 'string' && value.trim()) return value.trim();
      if (value && typeof value.then === 'function') Promise.resolve(value).catch(() => {});
    }
    return '';
  }

  /** Agent 的实时工作目录；无实时事实时返回 ''。 */
  function liveCwdForAgent(agent) {
    if (!agent || (typeof agent !== 'object' && typeof agent !== 'function')) return '';
    const session = member(agent, 'session');
    const sessionKey = pickString(member(session, 'id'), member(session, 'sessionId'), member(agent, 'sessionId'), member(agent, 'id'));
    for (const id of [member(session, 'id'), member(session, 'sessionId'), member(agent, 'sessionId'), member(agent, 'id')]) {
      const cached = liveCwdForSession(id);
      if (cached) return cached;
    }
    const scanned = scanLatestRootChange(session);
    if (scanned.cwd) {
      // 已挂上 session/event 时把事件日志结论落进内存映射，后续调用不再重复扫描；
      // 未挂上监听（宿主不给 ctx.on）时绝不写映射，否则 cd 之后会读到过期值。
      if (offSessionEvent) note(sessionKey, scanned.cwd);
      return scanned.cwd;
    }
    if (scanned.found) {
      // 最新变更事件不带 cwd：记下“已变更”继续找其它实时来源；都读不到时
      // 由 resolveWorkspaceId 的 fail-closed 分支接手。
      markChanged(session, sessionKey);
    }
    const projected = projectionWorkingDirectory(session) || projectionWorkingDirectory(agent);
    if (projected) return projected;
    const fromService = workingDirectoryFromService(agent, session);
    if (fromService) return fromService;
    return pickString(member(agent, 'workingDirectory'), member(agent, 'cwd'));
  }

  /** 实时目录是否已经离开创建期 header.cwd（无 header 时仍以实时事实为准）。 */
  function movedFromCreation(agent, cwd = liveCwdForAgent(agent)) {
    if (!cwd) return false;
    const headerCwd = pickString(member(member(member(agent, 'session'), 'header'), 'cwd'));
    if (!headerCwd) return true;
    return normalizePath(cwd) !== normalizePath(headerCwd);
  }

  function resolveWorkspaceId(agent, options = {}, depth = Number.isInteger(options.depth) ? options.depth : 0) {
    if (!agent || (typeof agent !== 'object' && typeof agent !== 'function') || depth > 4) return undefined;
    const workspaces = Array.isArray(options.workspaces) ? options.workspaces : [];
    const liveCwd = options.liveCwd ?? liveCwdForAgent(agent);
    if (liveCwd && movedFromCreation(agent, liveCwd)) {
      const byLive = workspaceIdForPath(workspaces, liveCwd, normalizePath);
      if (byLive) return byLive;
      // 实时目录不属于任何已注册工作区：绑定未知。回退 sessionIds 会把人锁在旧项目，
      // 因此这里 fail closed 返回 undefined（项目作用域连接一律不可见）。
      return undefined;
    }
    if (!liveCwd && hasChanged(...agentSessionKeys(agent))) {
      // 已切换目录但实时 cwd 不可读（服务缺失 / 为空 / 抛错 / 新版事件不带 cwd）：同样
      // fail closed，不能用创建期 sessionIds 重新授予工具访问。
      return undefined;
    }
    const sessionId = pickString(member(agent, 'id'), member(member(agent, 'session'), 'id'));
    if (sessionId) {
      const bySession = workspaces.find((workspace) => member(workspace, 'sessionIds')?.includes?.(sessionId));
      if (bySession) return String(member(bySession, 'id'));
    }
    const cwd = pickString(member(member(member(agent, 'session'), 'header'), 'cwd'), member(agent, 'cwd'), member(agent, 'workingDirectory'));
    if (cwd) {
      const byPath = workspaceIdForPath(workspaces, cwd, normalizePath);
      if (byPath) return byPath;
    }
    if (typeof options.isSubagent === 'function' && options.isSubagent(agent)) {
      const parentSessionId = options.parentSessionIdFor?.(agent);
      if (parentSessionId) {
        const byParentSession = workspaces.find((workspace) => member(workspace, 'sessionIds')?.includes?.(parentSessionId));
        if (byParentSession) return String(member(byParentSession, 'id'));
      }
      const parent = options.parentAgentFor?.(agent);
      if (parent) return resolveWorkspaceId(parent, options, depth + 1);
    }
    return undefined;
  }

  /**
   * `session/event` 监听：新旧两种根目录变更事件都走这里。
   * 事件到达即“已变更”；带 cwd 时才更新实时路径并通知上层刷新。
   */
  function handleSessionEvent(session, event) {
    if (disposed || !isWorkspaceRootChangeEvent(event)) return;
    const eventSessionId = pickString(member(event, 'sessionId'), member(member(event, 'data'), 'sessionId'));
    const sessionId = pickString(member(session, 'id'), member(session, 'sessionId'), eventSessionId);
    markChanged(session, sessionId, eventSessionId);
    const cwd = rootChangeEventCwd(event);
    if (!cwd) return;
    if (!note(sessionId, cwd)) return;
    try {
      onDirectoryChange?.({ sessionId, cwd });
    } catch (error) {
      logger?.warn?.( `live workspace listener failed: ${error?.message ?? error}` );
    }
  }

  try {
    const stop = ctx?.on?.('session/event', handleSessionEvent);
    if (typeof stop === 'function') {
      offSessionEvent = stop;
      stops.push(stop);
    }
  } catch (error) {
    logger?.warn?.(`live workspace listener unavailable: ${error?.message ?? error}`);
  }

  try {
    const stop = ctx?.on?.('session/disposed', (session) => {
      if (disposed) return;
      forgetSession(session);
    });
    if (typeof stop === 'function') stops.push(stop);
  } catch (error) {
    logger?.warn?.(`live workspace dispose listener unavailable: ${error?.message ?? error}`);
  }

  return {
    note,
    markChanged,
    hasChanged,
    liveCwdForSession,
    liveCwdForAgent,
    movedFromCreation,
    workspaceIdForPath: (workspaces, cwd) => workspaceIdForPath(workspaces, cwd, normalizePath),
    resolveWorkspaceId,
    snapshot: () => new Map(liveCwdBySession),
    changedSessionKeys: () => new Set(changedSessions),
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const stop of stops) {
        try {
          if (typeof stop === 'function') stop();
        } catch {
          // 宿主已卸载：忽略。
        }
      }
      stops.length = 0;
      offSessionEvent = null;
      liveCwdBySession.clear();
      changedSessions.clear();
    },
  };
}
