/**
 * Per-Agent MCP tool visibility.
 *
 * Connections remain provisioned; this controller only narrows the Host tool
 * view and dispatch boundary for records explicitly configured as `session`.
 * State is memory-only and keyed by the live Agent object, so it cannot leak to
 * another conversation or survive a DSH restart.
 */

import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';

/** 缺省译文：中文（既有调用点与测试无需改动）。 */
const tZh = createTranslator(DEFAULT_LOCALE);
import { readHostToolNames, supportsHostToolNames } from './host-tool-names.js';

export const INJECTION_MODES = ['always', 'session'];
export const DEFAULT_SESSION_TOOL_TTL_MINUTES = 30;
export const MAX_SESSION_TOOL_TTL_MINUTES = 30;

/** 枚举值（`always` / `session`）本身不翻译，只翻译错误文案。 */
export function normalizeInjectionMode(value, { t = tZh } = {}) {
  if (value === undefined || value === null || value === '') return 'always';
  if (!INJECTION_MODES.includes(value)) throw new Error(t('不支持的工具注入模式: {value}', { value }));
  return value;
}

function normalizeTtlMinutes(value, { t = tZh } = {}) {
  if (value === undefined || value === null) return DEFAULT_SESSION_TOOL_TTL_MINUTES;
  const ttl = Number(value);
  if (!Number.isFinite(ttl) || ttl < 1 || ttl > MAX_SESSION_TOOL_TTL_MINUTES) {
    throw new Error(t('ttlMinutes 必须介于 1 与 {max} 之间', { max: MAX_SESSION_TOOL_TTL_MINUTES }));
  }
  return ttl;
}

/** tools/change 合并窗口：冷启动期 syncTools() 逐个注册工具，每次都会同步触发
 * tools/change；固定窗口合并把一次突发合并为一次 refresh，避免平方级开销。
 * 固定窗口（而非 trailing debounce）：窗口内新事件不重置计时器，避免持续
 * 突发导致刷新饥饿。显式变更（activate / deactivate / forgetConnection /
 * agent/created / 初次挂载）仍同步 refresh()，不走该窗口。 */
export const TOOLS_CHANGE_COALESCE_MS = 50;

function uniqueNames(values) {
  return [...new Set((Array.isArray(values) ? values : [])
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => value.trim()))].sort();
}

function sameNames(left, right) {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

function agentLabel(agent) {
  return String(agent?.id ?? 'unknown');
}

/** Host-enforced, memory-only session visibility for MCP business tools. */
export function createSessionToolInjectionController(ctx, {
  getRecords,
  workspaceIdForAgent,
  isRecordVisible = () => true,
  isToolAllowed = () => true,
  now = () => Date.now(),
  logger,
  t = tZh,
} = {}) {
  let disposed = false;
  let agentsMounted = false;
  let mountedAgentCtx = null;
  let agentMountDispose = null;
  let expiryTimer = null;
  let toolsChangeTimer = null;
  let syncing = false;
  let refreshPending = false;
  const restrictions = new Map();
  const installing = new Set();
  const installingNames = new Map();
  const dirtyRestrictions = new Set();
  const retiredRestrictions = new Map();
  let toolsGeneration = 0;
  let lastObservedNames = null;
  const states = new Map();
  // 收紧掩码失败（宿主 tools.restrict 抛错）时保留待收紧的 denied 名称，
  // 供下一次观察重试；授权本身已从 states 撤销，执行守卫仍 fail closed。
  const pendingDenied = new Map();
  // tools/change 合并窗口内因工具消失而失效的激活名：窗口内不立即改掩码
  // （保持既有批量刷新行为），但名称不能丢；窗口到期/显式 refresh 时并入 pending。
  const deferredDenied = new Map();

  const records = () => [...(getRecords?.() ?? [])];

  function recordForPublicName(name) {
    if (typeof name !== 'string' || !name.startsWith('mcp__')) return null;
    return records()
      .filter((record) => name.startsWith(`mcp__${record.serverName}__`))
      .sort((a, b) => b.serverName.length - a.serverName.length)[0] ?? null;
  }

  function observedPublicNames() {
    try {
      const names = readHostToolNames(ctx.tools, { t })
        .filter((name) => typeof name === 'string' && recordForPublicName(name))
        .sort();
      lastObservedNames = names;
      return names;
    } catch (error) {
      lastObservedNames = null;
      logger?.warn?.(`session injection read Host tools failed: ${error.message}`);
      return null;
    }
  }

  function rememberPending(agent, names) {
    if (!names || names.length === 0) return;
    let pending = pendingDenied.get(agent);
    if (!pending) {
      pending = new Set();
      pendingDenied.set(agent, pending);
    }
    for (const name of names) pending.add(name);
  }

  function rememberDeferred(agent, names) {
    if (!names || names.length === 0) return;
    let deferred = deferredDenied.get(agent);
    if (!deferred) {
      deferred = new Set();
      deferredDenied.set(agent, deferred);
    }
    for (const name of names) deferred.add(name);
  }

  function promoteDeferred() {
    if (deferredDenied.size === 0) return;
    for (const [agent, names] of deferredDenied) rememberPending(agent, [...names]);
    deferredDenied.clear();
  }

  function stateFor(agent, create = false) {
    let state = states.get(agent);
    if (!state && create) {
      state = { revision: 0, activations: new Map() };
      states.set(agent, state);
    }
    return state;
  }

  function originOf(definition) {
    let current = definition;
    const seen = new Set();
    while (current && typeof current === 'object' && current.origin && typeof current.origin === 'object' && !seen.has(current)) {
      seen.add(current);
      current = current.origin;
    }
    return current;
  }

  function activationValid(agent, publicName, at = now(), definition) {
    const activation = stateFor(agent)?.activations.get(publicName);
    if (!activation || activation.expiresAt <= at) return false;
    const record = recordForPublicName(publicName);
    if (!record || record.key !== activation.connectionKey) return false;
    if (activation.identityTracked) {
      if (definition !== undefined && originOf(definition) !== activation.identity) return false;
      try {
        const visible = ctx.tools.visible();
        return visible instanceof Map && visible.get(publicName) === activation.identity;
      } catch { return false; }
    }
    return true;
  }

  function purgeState(agent, observedSet, at = now(), { defer = false } = {}) {
    const state = stateFor(agent);
    if (!state) return [];
    let changed = false;
    const removed = [];
    for (const [publicName, activation] of [...state.activations]) {
      const record = recordForPublicName(publicName);
      if (activation.expiresAt <= at
          || (activation.identityTracked && !activationValid(agent, publicName, at))
          || (observedSet && !observedSet.has(publicName))
          || !record
          || record.key !== activation.connectionKey
          || record.enabled === false
          || normalizeInjectionMode(record.injectionMode, { t }) !== 'session') {
        state.activations.delete(publicName);
        removed.push(publicName);
        changed = true;
      }
    }
    if (changed) state.revision += 1;
    if (state.activations.size === 0 && state.revision === 0) states.delete(agent);
    if (defer) rememberDeferred(agent, removed);
    else rememberPending(agent, removed);
    return removed;
  }

  function scheduleExpiry() {
    clearTimeout(expiryTimer);
    expiryTimer = null;
    if (disposed) return;
    let nextExpiry = Number.POSITIVE_INFINITY;
    for (const state of states.values()) {
      for (const activation of state.activations.values()) nextExpiry = Math.min(nextExpiry, activation.expiresAt);
    }
    if (!Number.isFinite(nextExpiry)) return;
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      refresh();
    }, Math.max(0, nextExpiry - now()) + 1);
    expiryTimer.unref?.();
  }

  function clearToolsChangeTimer() {
    if (toolsChangeTimer !== null) {
      clearTimeout(toolsChangeTimer);
      toolsChangeTimer = null;
    }
  }

  function invalidateAbsentActivations() {
    // 工具一旦被注销就立即失效旧激活：执行守卫直接读激活状态，等合并窗口
    // 到期再清理会让已注销工具在 50ms 内仍可执行。只清理激活状态，不重装
    // 可见性 restriction——可见性刷新仍按窗口批量进行。
    // 只有存在已激活工具时才需要采样：冷启动期尚未有任何激活，不做逐事件
    // 名称读取，合并窗口的收益不受影响；读取失败时不清理，由 refresh() 的
    // 失败路径保留原状态（与主分支行为一致）。
    let hasActivation = false;
    for (const state of states.values()) {
      if (state.activations.size > 0) { hasActivation = true; break; }
    }
    if (!hasActivation) return;
    const observed = observedPublicNames();
    if (observed === null) return;
    const observedSet = new Set(observed);
    for (const agent of [...states.keys()]) purgeState(agent, observedSet, now(), { defer: true });
  }

  function scheduleToolsChangeRefresh() {
    if (disposed || !agentsMounted) return;
    // Host restrict/dispose 也会同步广播 tools/change。逐事件核对全局注册名，
    // 而不是忽略重入事件：真实注销（即使随后同名重注册）仍会使快照失效。
    const observed = installingNames.size ? observedPublicNames() : null;
    if (!installingNames.size || observed === null
        || [...installingNames.values()].some((names) => names === null || !sameNames(names, observed))) {
      toolsGeneration += 1;
    }
    // 窗口内的每一次事件都要处理：注销可能发生在窗口内的任意一次事件上，
    // 只在窗口开始时处理一次会漏掉中途消失又重注册的工具。
    invalidateAbsentActivations();
    if (toolsChangeTimer !== null) return;
    toolsChangeTimer = setTimeout(() => {
      toolsChangeTimer = null;
      refresh();
    }, TOOLS_CHANGE_COALESCE_MS);
    toolsChangeTimer.unref?.();
  }

  function deniedNames(agent, observed, visibleKeys) {
    const at = now();
    return observed.filter((name) => {
      const record = recordForPublicName(name);
      return record
        && (!visibleKeys || visibleKeys.has(record.key))
        && record.enabled !== false
        && normalizeInjectionMode(record.injectionMode, { t }) === 'session'
        && !activationValid(agent, name, at);
    });
  }

  function restrictionSyncState(agent, observed, { isLive = false } = {}) {
    const restrictionPending = Boolean(
      pendingDenied.get(agent)?.size || deferredDenied.get(agent)?.size || dirtyRestrictions.has(agent),
    );
    const expected = deniedNames(agent, observed);
    const tracked = Boolean(
      states.get(agent) || restrictions.get(agent) || restrictionPending || (isLive && expected.length > 0),
    );
    if (!tracked) return { restrictionPending: false, maskSynchronized: true, partial: false };
    const current = restrictions.get(agent);
    const maskSynchronized = expected.length === 0
      ? !current || current.denied.length === 0
      : Boolean(current && sameNames(current.denied, expected));
    return {
      restrictionPending,
      maskSynchronized: maskSynchronized && !restrictionPending,
      partial: restrictionPending || !maskSynchronized,
    };
  }

  function installRestriction(agent, denied) {
    if (installing.has(agent)) {
      dirtyRestrictions.add(agent);
      return false;
    }
    installing.add(agent);
    installingNames.set(agent, lastObservedNames);
    const generation = toolsGeneration;
    const state = states.get(agent);
    const revision = state?.revision;
    let success = false;
    try {
      dirtyRestrictions.delete(agent);
      const retired = retiredRestrictions.get(agent);
      if (retired) {
        retryRetired(agent);
        if (retiredRestrictions.has(agent)) return false;
      }
      if (dirtyRestrictions.has(agent) || generation !== toolsGeneration
          || states.get(agent) !== state || state?.revision !== revision) return false;
      success = installRestrictionOnce(agent, denied, generation) && !dirtyRestrictions.has(agent) && generation === toolsGeneration;
      return success;
    } finally {
      const stillTracked = states.has(agent) || restrictions.has(agent) || pendingDenied.has(agent)
        || deferredDenied.has(agent) || retiredRestrictions.has(agent)
        || Boolean(readLiveAgents()?.includes(agent));
      if (!success && stillTracked) dirtyRestrictions.add(agent);
      installingNames.delete(agent);
      installing.delete(agent);
    }
  }

  function retireRestriction(agent, entry) {
    if (!entry) return true;
    try {
      entry.dispose?.();
      return true;
    } catch (error) {
      let retired = retiredRestrictions.get(agent);
      if (!retired) retiredRestrictions.set(agent, retired = new Set());
      retired.add(entry);
      logger?.warn?.(`session injection dispose agent "${agentLabel(agent)}" failed: ${error.message}`);
      return false;
    }
  }

  function retryRetired(agent) {
    const entries = retiredRestrictions.get(agent);
    if (!entries) return;
    retiredRestrictions.delete(agent);
    for (const entry of [...entries]) {
      retireRestriction(agent, entry);
    }
  }

  function installRestrictionOnce(agent, denied, generation) {
    const current = restrictions.get(agent);
    if (current && sameNames(current.denied, denied)) return true;
    const state = states.get(agent);
    const revision = state?.revision;
    const stateUnchanged = () => states.get(agent) === state && state?.revision === revision;
    if (denied.length === 0) {
      // 先移除记录：dispose 可同步重入并安装新掩码，不能再将其删除。
      restrictions.delete(agent);
      return retireRestriction(agent, current) && stateUnchanged() && !restrictions.has(agent);
    }
    try {
      // Install the new, equally-or-more-current restriction before releasing
      // the prior layer. This keeps schema/lookup/dispatch fail closed while
      // tools/change is racing with an activation update.
      const dispose = agent.ctx.tools.restrict({ deny: denied });
      // 宿主回调可以同步修改授权或安装新掩码；旧快照绝不能覆盖新记录。
      if (!stateUnchanged() || restrictions.get(agent) !== current || generation !== toolsGeneration) {
        retireRestriction(agent, { denied, dispose });
        return false;
      }
      const installed = { denied, dispose };
      restrictions.set(agent, installed);
      return retireRestriction(agent, current) && stateUnchanged() && restrictions.get(agent) === installed;
    } catch (error) {
      logger?.warn?.(`session injection restrict agent "${agentLabel(agent)}" failed: ${error.message}`);
      return false;
    }
  }

  // live 列表或工具清单不可确认时，任何已跟踪 Agent 都不能继续暴露会话工具：
  // 先回收已过期/失效的激活，再按“旧掩码 ∪ 被回收名 ∪ 剩余激活 ∪ 已观察会话工具”
  // 收紧 schema。即使本次定时器回调里 list 读取失败，也不能留下过期工具可见。
  // 未过期的授权状态仍保留在内存中，待列表恢复后由 refresh 依据当前状态重新核对。
  function hideAllTrackedAgents(observedSession) {
    const at = now();
    const observedSet = observedSession === null ? null : new Set(observedSession);
    const tracked = new Set([
      ...states.keys(), ...restrictions.keys(), ...pendingDenied.keys(), ...deferredDenied.keys(),
    ]);
    for (const agent of tracked) {
      const removed = purgeState(agent, observedSet, at);
      const current = restrictions.get(agent);
      const state = states.get(agent);
      const pending = pendingDenied.get(agent);
      const deferred = deferredDenied.get(agent);
      const denied = uniqueNames([
        ...(current?.denied ?? []),
        ...(pending ?? []),
        ...(deferred ?? []),
        ...removed,
        ...(state ? state.activations.keys() : []),
        ...(observedSession ?? []),
      ]);
      const installed = denied.length === 0 || installRestriction(agent, denied);
      if (installed) {
        pendingDenied.delete(agent);
        deferredDenied.delete(agent);
      } else {
        pendingDenied.set(agent, new Set(denied));
        deferredDenied.delete(agent);
      }
    }
    scheduleExpiry();
  }

  const MAX_REFRESH_PASSES = 4;

  function refresh() {
    if (disposed || !agentsMounted) return;
    if (syncing) {
      refreshPending = true;
      return;
    }
    // 显式同步刷新已覆盖待触发的合并窗口，避免窗口到期后重复刷新。
    clearToolsChangeTimer();
    syncing = true;
    try {
      for (let pass = 0; pass < MAX_REFRESH_PASSES; pass += 1) {
        refreshPending = false;
        promoteDeferred();
        const liveList = readLiveAgents();
        if (liveList === null) {
          hideAllTrackedAgents(sessionPublicNames());
          if (!refreshPending) return;
          continue;
        }
        const live = new Set(liveList);
        // Legacy/default always-on connections need no session visibility mask.
        // Still reconcile empty masks and purge activations when the mode changes.
        const needsRestriction = records().some((record) => (
          record.enabled !== false && normalizeInjectionMode(record.injectionMode) === 'session'
        ));
        // live.size === 0 时仍可能有暂不在 live 列表中的已跟踪 Agent 需要完整掩码；
        // 此时必须枚举当前工具名，否则离开 live 后新出现的会话工具不会被屏蔽。
        const hasTrackedNonLive = [...restrictions.keys(), ...states.keys(), ...pendingDenied.keys()]
          .some((agent) => !live.has(agent));
        const observed = needsRestriction && (live.size > 0 || hasTrackedNonLive)
          ? observedPublicNames()
          : [];
        if (observed === null) {
          hideAllTrackedAgents(null);
          if (!refreshPending) return;
          continue;
        }
        const loopGeneration = toolsGeneration;
        const observedSet = new Set(observed);
        let interrupted = false;
        for (const agent of live) {
          if (toolsGeneration !== loopGeneration || refreshPending) {
            interrupted = true;
            break;
          }
          purgeState(agent, observedSet);
          const denied = deniedNames(agent, observed);
          if (installRestriction(agent, denied)) {
            pendingDenied.delete(agent);
            deferredDenied.delete(agent);
          } else {
            // 首次安装/收紧失败也必须留下完整 denied 集合，供后续 refresh/status 重试。
            rememberPending(agent, denied);
          }
          if (toolsGeneration !== loopGeneration || refreshPending) {
            interrupted = true;
            break;
          }
        }
        if (interrupted) {
          clearToolsChangeTimer();
          continue;
        }
        const sessionObserved = sessionNamesFrom(observed);
        for (const agent of new Set([...restrictions.keys(), ...states.keys(), ...pendingDenied.keys()])) {
          if (live.has(agent)) continue;
          if (!needsRestriction) {
            dropAgent(agent);
            continue;
          }
          dropResidue(agent, sessionObserved);
        }
        if (toolsGeneration === loopGeneration && !refreshPending) break;
        clearToolsChangeTimer();
      }
      scheduleExpiry();
    } finally {
      refreshPending = false;
      syncing = false;
    }
  }

  const disposeGuard = typeof ctx.tools?.guard === 'function'
    ? ctx.tools.guard((execution) => {
        const record = recordForPublicName(execution.name);
        if (!record || normalizeInjectionMode(record.injectionMode, { t }) !== 'session') return undefined;
        if (record.enabled === false) return t('MCP 工具 {name} 所属连接已停用', { name: execution.name });
        if (!execution.agent) return t('MCP 工具 {name} 需要当前会话显式激活', { name: execution.name });
        // 执行者必须是 live Agent 实例：即使 disposal 事件尚未送达或已丢失、
        // 残留激活状态仍在内存中，也不允许非 live 会话继续消费授权。
        if (!isLiveAgent(execution.agent)) return t('MCP 工具 {name} 未在当前会话激活或已过期', { name: execution.name });
        if (!isRecordVisible(record, execution.agent)) return t('MCP 工具 {name} 不属于当前工作区', { name: execution.name });
        if (!isToolAllowed(execution.name, record)) return t('MCP 工具 {name} 已被治理策略拒绝', { name: execution.name });
        if (!activationValid(execution.agent, execution.name, now(), execution.definition)) return t('MCP 工具 {name} 未在当前会话激活或已过期', { name: execution.name });
        return undefined;
      })
    : null;

  function assertAvailable() {
    const { unavailableReason } = capabilities();
    if (unavailableReason) throw new Error(unavailableReason);
  }

  function assertAgent(agent) {
    if (!agent) throw new Error(t('缺少 Agent 会话上下文'));
  }

  // 读取 live Agent 列表；list 同步抛错或返回非数组时按“不可确认”返回 null，
  // 由调用方 fail closed 处理，且不得让异常冒出 guard / refresh 等宿主回调。
  function readLiveAgents() {
    if (!agentsMounted || !mountedAgentCtx) return null;
    try {
      const live = mountedAgentCtx.agents?.list?.();
      return Array.isArray(live) ? live : null;
    } catch (error) {
      logger?.warn?.(`session injection read live agents failed: ${error.message}`);
      return null;
    }
  }

  function dropAgent(agent) {
    toolsGeneration += 1;
    const current = restrictions.get(agent);
    restrictions.delete(agent);
    retireRestriction(agent, current);
    retryRetired(agent);
    states.delete(agent);
    pendingDenied.delete(agent);
    deferredDenied.delete(agent);
    if (!retiredRestrictions.has(agent)) dirtyRestrictions.delete(agent);
    scheduleExpiry();
  }

  function isSessionToolName(name) {
    const record = recordForPublicName(name);
    return Boolean(record)
      && record.enabled !== false
      && normalizeInjectionMode(record.injectionMode, { t }) === 'session';
  }

  function sessionNamesFrom(names) {
    return names.filter((name) => isSessionToolName(name));
  }

  function sessionPublicNames() {
    const names = observedPublicNames();
    if (names === null) return null;
    return sessionNamesFrom(names);
  }

  // 观察到 Agent 不在 live 列表时，撤销残留授权但不得释放 schema 屏蔽：
  // 暂时离开列表但仍存活的 Agent 若重新出现，不能因为撤权就先看到会话工具。
  // 掩码收紧为“隐藏当前全部按会话启用的工具”；只有 disposed 事件
  // 才能由 dropAgent 完整释放 restriction（暂时离开 live 列表不等于对象销毁）。
  function dropResidue(agent, observedSession) {
    const state = states.get(agent);
    const current = restrictions.get(agent);
    const pending = pendingDenied.get(agent);
    const deferred = deferredDenied.get(agent);
    if (!state && !current && !pending && !deferred) return;
    const observed = observedSession === undefined ? sessionPublicNames() : observedSession;
    const denied = uniqueNames([
      ...(current?.denied ?? []),
      ...(pending ?? []),
      ...(deferred ?? []),
      ...(state ? state.activations.keys() : []),
      ...(observed ?? []),
    ]);
    states.delete(agent);
    if (installRestriction(agent, denied)) {
      pendingDenied.delete(agent);
      deferredDenied.delete(agent);
    } else {
      pendingDenied.set(agent, new Set(denied));
      deferredDenied.delete(agent);
    }
    scheduleExpiry();
  }

  // 授权只对“当前 live 的 Agent 实例”成立：恢复/派生会话是以同一 session id
  // 新建 Agent 对象，销毁后的引用也可能被 UI 或旧任务继续持有。对象身份隔离
  // 只能挡住别的 Agent，必须再确认这个实例仍在 live 列表中，才能防止把授权
  // 发给已销毁/尚未创建的会话，或在 guard 上放过已不在 live 列表中的执行者。
  // 一旦明确观察到实例不在 live 列表，就立即撤销其内存授权与限制；否则同一
  // 对象在下一次 refresh 前被重新加入列表时会“自复活”残留授权。撤权时保留并
  // 收紧 deny 掩码（见 dropResidue），不能为了防复活而暴露工具 schema。
  function isLiveAgent(agent) {
    const live = readLiveAgents();
    if (live === null) return false;
    if (live.includes(agent)) return true;
    dropResidue(agent);
    return false;
  }

  function activationPlan(agent, input = {}) {
    assertAgent(agent);
    assertAvailable();
    if (!isLiveAgent(agent)) throw new Error(t('缺少 Agent 会话上下文'));
    const connectionKey = typeof input.connectionKey === 'string' ? input.connectionKey.trim() : '';
    if (!connectionKey) throw new Error(t('connectionKey 必填'));
    const record = records().find((candidate) => candidate.key === connectionKey);
    if (!record) throw new Error(t('连接 "{key}" 不存在', { key: connectionKey }));
    if (record.enabled === false) throw new Error(t('连接 "{name}" 已停用', { name: record.name }));
    if (normalizeInjectionMode(record.injectionMode, { t }) !== 'session') {
      throw new Error(t('连接 "{name}" 未设为“按会话启用”', { name: record.name }));
    }
    if (!isRecordVisible(record, agent)) throw new Error(t('连接 "{name}" 不属于当前工作区', { name: record.name }));
    const requested = uniqueNames(input.publicNames);
    if (requested.length === 0) throw new Error(t('必须指定至少一个精确 public tool name'));
    const names = observedPublicNames();
    if (names === null) throw new Error(t('Host 工具名称读取失败，暂不能激活工具'));
    const observed = new Set(names);
    for (const publicName of requested) {
      if (!observed.has(publicName)) throw new Error(t('Host 尚未观察到工具 "{name}"', { name: publicName }));
      const owner = recordForPublicName(publicName);
      if (!owner || owner.key !== record.key) throw new Error(t('工具 "{tool}" 不属于连接 "{name}"', { tool: publicName, name: record.name }));
      if (!isToolAllowed(publicName, record)) throw new Error(t('工具 "{tool}" 已被治理策略拒绝', { tool: publicName }));
    }
    const ttlMinutes = normalizeTtlMinutes(input.ttlMinutes, { t });
    const state = stateFor(agent);
    return {
      baseRevision: state?.revision ?? 0,
      connectionKey: record.key,
      connectionName: record.name,
      serverName: record.serverName,
      publicNames: requested,
      newPublicNames: requested.filter((name) => !activationValid(agent, name)),
      ttlMinutes,
      expiresAt: now() + ttlMinutes * 60_000,
      risk: 'unclassified',
      requiresConfirmation: true,
      nextInferenceBoundary: true,
    };
  }

  function status(agent, scope) {
    assertAgent(agent);
    const live = readLiveAgents();
    if (live !== null && !live.includes(agent)) dropResidue(agent);
    let names = observedPublicNames();
    if (names === null) throw new Error(t("Host 工具名称读取失败，暂不能读取会话工具状态"));
    let observed = new Set(names);
    const removed = purgeState(agent, observed);
    const current = restrictions.get(agent);
    const remaining = states.get(agent);
    const pending = pendingDenied.get(agent);
    const hasDeferred = Boolean(deferredDenied.get(agent)?.size);
    const isLive = live !== null && live.includes(agent);
    let desiredDenied = null;
    if (live === null) {
      // live 不可确认时维持全屏蔽，同时回收过期/失效的激活；未过期状态先保留。
      desiredDenied = uniqueNames([
        ...(current?.denied ?? []),
        ...(pending ?? []),
        ...(deferredDenied.get(agent) ?? []),
        ...removed,
        ...(remaining ? remaining.activations.keys() : []),
        ...sessionNamesFrom([...observed]),
      ]);
    } else if (isLive && (removed.length > 0 || pending || dirtyRestrictions.has(agent))) {
      // 状态过期、工具消失或上次收紧失败：status 立即重试按当前激活计算掩码。
      desiredDenied = deniedNames(agent, [...observed]);
    } else if (isLive && (current || !hasDeferred)) {
      // 列表恢复后按当前授权核对整个掩码，包括所有被遮罩工具均已激活或尚未安装掩码的情况；
      // 若仅有合并窗口内的 deferredDenied 且无旧掩码，则仍保持窗口批量刷新。
      const expected = deniedNames(agent, [...observed]);
      const matchesCurrent = current
        ? sameNames(current.denied, expected)
        : expected.length === 0;
      if (!matchesCurrent) desiredDenied = expected;
    }
    if (desiredDenied !== null) {
      if (installRestriction(agent, desiredDenied)) {
        pendingDenied.delete(agent);
        deferredDenied.delete(agent);
      } else {
        rememberPending(agent, desiredDenied);
        // 同步重入可能改变授权；外层完成后用最新状态再尝试一次。
        if (!installing.has(agent) && !syncing) {
          refresh();
          names = observedPublicNames();
          if (names === null) throw new Error(t("Host 工具名称读取失败，暂不能读取会话工具状态"));
          observed = new Set(names);
        }
      }
    }
    const state = stateFor(agent);
    // A search can hide an activation without revoking it when the Agent changes workspace.
    const active = [...(state?.activations ?? new Map()).entries()]
      .filter(([, activation]) => !scope || scope.visibleKeys.has(activation.connectionKey))
      .map(([publicName, activation]) => ({
        publicName,
        connectionKey: activation.connectionKey,
        source: activation.source,
        activatedAt: activation.activatedAt,
        expiresAt: activation.expiresAt,
      })).sort((a, b) => a.publicName.localeCompare(b.publicName));
    const hiddenCount = deniedNames(agent, [...observed], scope?.visibleKeys).length;
    const syncState = restrictionSyncState(agent, [...observed], { isLive });
    scheduleExpiry();
    return {
      agentId: agentLabel(agent),
      workspaceId: (scope ? scope.workspaceId : workspaceIdForAgent?.(agent)) ?? null,
      revision: state?.revision ?? 0,
      active,
      activeCount: active.length,
      hiddenCount,
      capabilities: capabilities(),
      persisted: false,
      ...syncState,
    };
  }

  function previewActivation(agent, input) {
    return activationPlan(agent, input);
  }

  function activate(agent, input = {}) {
    if (input.confirmed !== true) throw new Error(t('激活必须来自用户明确确认'));
    const plan = activationPlan(agent, input);
    const state = stateFor(agent, true);
    if (!Number.isInteger(input.expectedRevision) || input.expectedRevision !== state.revision) {
      throw new Error(t('会话工具状态已变化（当前 revision={revision}），请重新预览', { revision: state.revision }));
    }
    const activatedAt = now();
    const expiresAt = activatedAt + plan.ttlMinutes * 60_000;
    let identities = null;
    if (typeof ctx.tools?.visible === 'function') {
      identities = ctx.tools.visible();
      if (!(identities instanceof Map) || plan.publicNames.some((name) => {
        const entry = identities.get(name);
        return !entry || (typeof entry === 'object' && Array.isArray(entry.definitions) && entry.name !== name);
      })) {
        throw new Error(t('Host 工具名称读取失败，暂不能激活工具'));
      }
    }
    for (const publicName of plan.publicNames) {
      state.activations.set(publicName, {
        connectionKey: plan.connectionKey,
        source: 'user-confirmed',
        activatedAt,
        expiresAt,
        identityTracked: identities !== null,
        identity: identities?.get(publicName),
      });
    }
    state.revision += 1;
    const mutationRevision = state.revision;
    try {
      refresh();
      return { ...status(agent), activated: plan.publicNames, nextInferenceBoundary: true };
    } catch (error) {
      logger?.warn?.(`session injection post-activation reconciliation failed: ${error.message}`);
      return { activated: plan.publicNames, mutationRevision, partial: true, statusUnavailable: true, maskSynchronized: null };
    }
  }

  function deactivate(agent, input = {}) {
    assertAgent(agent);
    const state = stateFor(agent, true);
    if (!Number.isInteger(input.expectedRevision) || input.expectedRevision !== state.revision) {
      throw new Error(t('会话工具状态已变化（当前 revision={revision}），请重新读取', { revision: state.revision }));
    }
    const requested = uniqueNames(input.publicNames);
    const connectionKey = typeof input.connectionKey === 'string' ? input.connectionKey.trim() : '';
    let changed = false;
    const removed = [];
    for (const [publicName, activation] of [...state.activations]) {
      const remove = requested.length > 0
        ? requested.includes(publicName)
        : connectionKey ? activation.connectionKey === connectionKey : true;
      if (remove) {
        state.activations.delete(publicName);
        removed.push(publicName);
        changed = true;
      }
    }
    if (changed) state.revision += 1;
    // 先记录撤销名再 refresh：若随后 live 列表与工具清单都读不到，
    // 掩码收紧仍必须包含这些刚被撤销的工具，不能因激活已删而丢失。
    rememberPending(agent, removed);
    const mutationRevision = state.revision;
    try {
      refresh();
      const detail = status(agent);
      return {
        ...detail,
        changed,
        // 不把掩码未同步说成全量成功。
        partial: detail.partial || (changed && detail.restrictionPending),
      };
    } catch (error) {
      logger?.warn?.(`session injection post-deactivation reconciliation failed: ${error.message}`);
      return { changed, mutationRevision, partial: true, statusUnavailable: true, maskSynchronized: null };
    }
  }

  function forgetConnection(connectionKey) {
    let changed = false;
    for (const [agent, state] of states.entries()) {
      let stateChanged = false;
      const removed = [];
      for (const [publicName, activation] of [...state.activations]) {
        if (activation.connectionKey === connectionKey) {
          state.activations.delete(publicName);
          removed.push(publicName);
          stateChanged = true;
        }
      }
      if (stateChanged) {
        state.revision += 1;
        rememberPending(agent, removed);
        changed = true;
      }
    }
    if (changed) refresh();
    return changed;
  }

  function disposeAgent(agent) {
    dropAgent(agent);
  }

  function mountAgents(agentCtx) {
    agentMountDispose?.();
    agentsMounted = true;
    mountedAgentCtx = agentCtx;
    const stopCreated = agentCtx.on?.('agent/created', refresh);
    const stopDisposed = agentCtx.on?.('agent/disposed', ({ agent }) => disposeAgent(agent));
    const stopToolsChange = agentCtx.on?.('tools/change', scheduleToolsChangeRefresh);
    refresh();
    agentMountDispose = () => {
      toolsGeneration += 1;
      agentsMounted = false;
      mountedAgentCtx = null;
      stopCreated?.();
      stopDisposed?.();
      stopToolsChange?.();
      const oldRestrictions = [...restrictions];
      restrictions.clear();
      for (const [agent, entry] of oldRestrictions) retireRestriction(agent, entry);
      for (const agent of [...retiredRestrictions.keys()]) retryRetired(agent);
      states.clear();
      pendingDenied.clear();
      deferredDenied.clear();
      for (const agent of [...dirtyRestrictions]) {
        if (!retiredRestrictions.has(agent)) dirtyRestrictions.delete(agent);
      }
      clearToolsChangeTimer();
      clearTimeout(expiryTimer);
      expiryTimer = null;
      agentMountDispose = null;
    };
    return agentMountDispose;
  }

  function capabilities() {
    const executionGuard = Boolean(disposeGuard);
    const canRestrict = typeof ctx.tools?.restrict === 'function';
    const canReadNames = supportsHostToolNames(ctx.tools);
    const missing = [
      !executionGuard && { id: 'executionGuard', label: 'tools.guard()' },
      !agentsMounted && { id: 'agentSessionService', label: t('Agent 会话服务') },
      !canRestrict && { id: 'agentRestriction', label: 'Agent tools.restrict()' },
      !canReadNames && { id: 'toolNames', label: t('工具名读取接口（tools.visible() 与 tools.names()，或旧版 tools.definitions()/tools.view()）') },
    ].filter(Boolean);
    return {
      executionGuard,
      visibilityRestriction: agentsMounted && canRestrict && canReadNames,
      missingCapabilities: missing.map(({ id }) => id),
      unavailableReason: missing.length
        ? t('当前 DSH Host 无法按会话启用工具，缺少 {capabilities}。可切换到始终注入，或使用兼容的 DSH 版本。', {
          capabilities: missing.map(({ label }) => label).join(' / '),
        })
        : null,
      activeAgents: readLiveAgents()?.length ?? 0,
      restrictedAgents: restrictions.size,
      maxTtlMinutes: MAX_SESSION_TOOL_TTL_MINUTES,
      statePersistence: 'memory-only',
    };
  }

  return {
    refresh,
    mountAgents,
    capabilities,
    assertAvailable,
    status,
    previewActivation,
    activate,
    deactivate,
    forgetConnection,
    inspect(name, agent) {
      const record = recordForPublicName(name);
      if (!record) return null;
      return {
        record,
        injectionMode: normalizeInjectionMode(record.injectionMode, { t }),
        active: Boolean(agent && isLiveAgent(agent) && activationValid(agent, name)),
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      agentMountDispose?.();
      clearToolsChangeTimer();
      clearTimeout(expiryTimer);
      disposeGuard?.();
    },
  };
}
