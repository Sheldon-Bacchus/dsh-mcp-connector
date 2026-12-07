/**
 * Lazy-spawn lifecycle controller for `injectionMode === 'session'` MCP connections.
 *
 * - Skips spawning `session` connections at startup (and disables stale enabled loader entries).
 * - Deduplicates concurrent on-demand `provision()` calls per connection key (single-flight).
 * - Polls `readHostToolNames(ctx.tools)` for `mcp__<serverName>__*` availability up to timeout.
 * - Releases idle `session` connections via `disable()` after `idleGraceMs` when cross-session
 *   `refCount === 0`, avoiding premature teardown when multiple agents share a connection.
 * - Recycles `always` connections through an idle TTL (`idleTtlMs`, 0 = off) instead of keeping
 *   their process forever: provision and every settled tool call reset the timer, expiry disables
 *   the loader entry and marks it dormant, and the next activity wakes it again.
 * - Never truncates a call: a release is deferred while `getInFlightCount(key) > 0` and re-checked
 *   by `notifyCallSettled()` once the last call settles.
 */
import { performance } from 'node:perf_hooks';
import { readHostToolNames } from './host-tool-names.js';
import { MAX_STARTUP_REQUEST_TIMEOUT_MS } from './constants.js';
import { normalizeInjectionMode } from './session-injection.js';

export function createLazySpawnController(ctx, {
  provision,
  disable,
  sessionInjection,
  sessionToolGrants,
  hasAlwaysToolOverride = () => false,
  isEligibleAtStartup = () => true,
  isGovernedByScope = () => false,
  /** 在途工具调用数探针（O(1)）：真实调用未结算时绝不截断连接。 */
  getInFlightCount = () => 0,
  onProvisioned,
  onDormant,
  verifyZeroToolReady,
  metrics: metricsCollector = null,
  requestTimeoutMs = 15000,
  idleGraceMs = 3000,
  /** `always` 连接的空闲 TTL（ms）；`<= 0` 关闭回收，默认 0 保持既有常驻语义。 */
  idleTtlMs = 0,
  pollIntervalMs = 100,
  logger,
} = {}) {
  let disposed = false;
  let agentsService = null;
  let stopAgentsInject = null;
  const dormantKeys = new Set();
  // `always` 连接因「没有任何会话能看见它」被延迟加载时记在这里。它与 session 的
  // dormant 区分开：session 本来就该懒起，always 只是这一轮不值得起。
  const deferredKeys = new Set();
  const inflight = new Map();
  const idleTimers = new Map();
  // `always` 连接的空闲 TTL 计时器，以及「因空闲 TTL 而休眠」的键集合（唤醒路径据此判断）。
  const idleTtlTimers = new Map();
  const idleDormantKeys = new Set();
  // 在途调用期间被暂缓的释放：key -> reason，等最后一个调用结算后复查。
  const pendingReleases = new Map();
  const pollWaiters = new Set();

  if (typeof ctx?.inject === 'function') {
    try {
      stopAgentsInject = ctx.inject(['agents'], (aCtx) => aCtx.effect(() => {
        agentsService = aCtx.agents;
        return () => {
          if (agentsService === aCtx.agents) agentsService = null;
        };
      }, 'mcp-connector.lazy-spawn-agents'));
    } catch (err) {
      logger?.warn?.(`lazy-spawn agents inject unavailable: ${err?.message ?? String(err)}`);
    }
  }

  const defaultTimeoutMs = Math.max(1000, Math.min(15000, Number(requestTimeoutMs) || 15000));
  const pollStepMs = Number.isFinite(Number(pollIntervalMs)) && Number(pollIntervalMs) > 0
    ? Number(pollIntervalMs)
    : 100;
  const graceMs = Number.isFinite(Number(idleGraceMs))
    ? Math.max(0, Number(idleGraceMs))
    : 3000;

  function cancelIdleTimer(key) {
    const timer = idleTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      idleTimers.delete(key);
    }
  }

  function cancelIdleTtlTimer(key) {
    const timer = idleTtlTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      idleTtlTimers.delete(key);
    }
  }

  const activityTtlMs = Number.isFinite(Number(idleTtlMs)) ? Math.max(0, Number(idleTtlMs)) : 0;

  /**
   * O(1) 读取在途调用数。探针异常时按「仍有在途」处理（fail closed）：
   * 宁可晚一点回收，也不能截断正在执行的工具调用。
   */
  function readInFlight(key) {
    if (!key) return 0;
    try {
      const value = Number(getInFlightCount(key));
      return Number.isFinite(value) && value > 0 ? value : 0;
    } catch (err) {
      logger?.warn?.(`lazy-spawn in-flight probe "${key}" failed: ${err?.message ?? String(err)}`);
      return 1;
    }
  }

  /**
   * 启动/重置一条 `always` 连接的空闲 TTL 计时器。
   *
   * 供给完成、真实工具调用结束、切回 `always` 时调用；调用开始时用
   * `suspendActivity` 取消计时，结算后由 `notifyCallSettled` 重新开始。
   * `session` 连接走引用计数与 grace 回收，不参与空闲 TTL。
   */
  function touchActivity(record) {
    if (!record?.key || disposed) return;
    if (normalizeInjectionMode(record.injectionMode) === 'session') return;
    if (record.enabled === false || !(activityTtlMs > 0) || hasAlwaysToolOverride?.(record)) {
      cancelIdleTtlTimer(record.key);
      return;
    }
    cancelIdleTtlTimer(record.key);
    const key = record.key;
    const timer = setTimeout(() => {
      idleTtlTimers.delete(key);
      void onActivityExpired(record, key);
    }, activityTtlMs);
    timer.unref?.();
    idleTtlTimers.set(key, timer);
  }

  /** 真实调用开始时暂停空闲 TTL：计时只在「没有调用在跑」的区间累积。 */
  function suspendActivity(recordOrKey) {
    const key = typeof recordOrKey === 'object' && recordOrKey !== null ? recordOrKey.key : recordOrKey;
    if (key) cancelIdleTtlTimer(key);
  }

  /** 供给成功后的统一状态收敛：清休眠标记、清 grace 计时、开始空闲 TTL。 */
  function markProvisioned(record) {
    if (!record?.key) return;
    dormantKeys.delete(record.key);
    idleDormantKeys.delete(record.key);
    pendingReleases.delete(record.key);
    cancelIdleTimer(record.key);
    touchActivity(record);
  }

  /**
   * 真正的释放动作（session 引用归零 / 受管 always 失格 / 空闲 TTL 到期共用）：
   * 在 `disable` 之前做在途调用硬保护，绝不截断正在跑的工具调用。
   */
  async function disableIfNoInFlight(record, reason, { manage = true } = {}) {
    const key = record.key;
    const inFlight = readInFlight(key);
    if (inFlight > 0) {
      pendingReleases.set(key, reason);
      safeMetric(() => metricsCollector?.recordRelease?.(key, 'inflight-call'));
      logger?.info?.(`lazy-spawn defer release "${key}" (${reason}): ${inFlight} call(s) in flight`);
      return { released: false, reason: 'inflight', inFlight };
    }
    await disable?.(record);
    dormantKeys.add(key);
    cancelIdleTtlTimer(key);
    if (normalizeInjectionMode(record.injectionMode) !== 'session') {
      idleDormantKeys.add(key);
      if (manage) deferredKeys.add(key);
    }
    safeMetric(() => metricsCollector?.recordRelease?.(key, reason));
    await notifyDormant(record);
    return { released: true, refCount: 0 };
  }

  /** 空闲 TTL 到期：没有在途调用就释放，否则挂起等结算后复查。 */
  async function onActivityExpired(record, key) {
    if (disposed || !record?.key) return;
    if (record.enabled === false) return;
    if (normalizeInjectionMode(record.injectionMode) === 'session') return;
    if (isDormant(record)) return;
    if (hasAlwaysToolOverride?.(record)) {
      safeMetric(() => metricsCollector?.recordRelease?.(key, 'always-tool-override'));
      return;
    }
    try {
      const result = await disableIfNoInFlight(record, 'idle-ttl', { manage: false });
      if (result?.released) logger?.info?.(`lazy-spawn idle-ttl release "${key}" after ${activityTtlMs}ms without calls`);
    } catch (err) {
      logger?.warn?.(`lazy-spawn idle-ttl disable "${key}" failed: ${err?.message ?? String(err)}`);
      safeMetric(() => metricsCollector?.recordRelease?.(key, 'idle-ttl-failed'));
    }
  }

  /**
   * 真实工具调用结算后的复查入口（由 lib/index.js 的 `tools/execute` finally 调用）：
   * 在途归零后先兑现被暂缓的释放，否则重置该 `always` 连接的空闲 TTL。
   */
  async function notifyCallSettled(recordOrKey) {
    const key = typeof recordOrKey === 'object' && recordOrKey !== null ? recordOrKey.key : recordOrKey;
    if (!key) return { released: false, reason: 'invalid' };
    if (disposed) return { released: false, reason: 'disposed' };
    const inFlight = readInFlight(key);
    if (inFlight > 0) return { released: false, reason: 'inflight', inFlight };
    const record = typeof recordOrKey === 'object' && recordOrKey?.serverName ? recordOrKey : null;
    const pending = pendingReleases.get(key);
    if (pending !== undefined) {
      pendingReleases.delete(key);
      if (!record) return { released: false, reason: 'missing-record' };
      if (pending === 'idle-ttl') {
        await onActivityExpired(record, key);
        if (isDormant(record)) return { released: true, reason: pending };
      } else {
        try {
          const result = await releaseIfIdle(record, { immediate: true, reason: pending });
          if (result?.released) return result;
        } catch (err) {
          logger?.warn?.(`lazy-spawn deferred release "${key}" failed: ${err?.message ?? String(err)}`);
          return { released: false, reason: 'error' };
        }
      }
    }
    if (record) touchActivity(record);
    return { released: false, reason: 'settled' };
  }

  /** 这条 `always` 连接是否是被空闲 TTL 回收（因而可由会话活动唤醒）的。 */
  function isIdleDormant(record) {
    if (!record?.key) return false;
    return idleDormantKeys.has(record.key) && dormantKeys.has(record.key);
  }

  function safeMetric(fn) {
    if (!metricsCollector) return;
    try {
      fn();
    } catch {
      // 观测埋点不能把生命周期控制搞崩。
    }
  }

  function monoNow() {
    if (typeof metricsCollector?.monotonicNow === 'function') {
      try {
        return metricsCollector.monotonicNow();
      } catch {}
    }
    return performance.now();
  }

  function countServerTools(serverName) {
    if (!serverName || !ctx?.tools) return 0;
    const prefix = `mcp__${serverName}__`;
    try {
      const names = readHostToolNames(ctx.tools);
      let count = 0;
      for (const name of names) {
        if (typeof name === 'string' && name.startsWith(prefix)) count += 1;
      }
      return count;
    } catch {
      return 0;
    }
  }

  function countActiveRefs(recordOrKey) {
    const connectionKey = typeof recordOrKey === 'object' ? recordOrKey?.key : recordOrKey;
    if (!connectionKey) return 0;
    const recordObj = typeof recordOrKey === 'object' ? recordOrKey : { key: connectionKey };
    let refCount = 0;
    // 持久化单工具授权同样是跨会话引用：只要仍有授权记录，就不得空闲释放，
    // 否则连接会休眠、工具从 Host 消失，进而被误判为 TOOL_NOT_OBSERVED 并删除授权。
    try {
      if (sessionToolGrants?.hasPersistedGrantsForConnection?.(connectionKey)) refCount += 1;
    } catch (err) {
      logger?.warn?.(`lazy-spawn persisted grants check failed: ${err?.message ?? String(err)}`);
    }
    if (hasAlwaysToolOverride?.(recordObj)) refCount += 1;
    let agents = [];
    try {
      agents = [...(agentsService?.list?.() ?? [])];
    } catch (err) {
      logger?.warn?.(`lazy-spawn list agents failed: ${err?.message ?? String(err)}`);
      return refCount;
    }
    for (const agent of agents) {
      try {
        const inheritedOrActive = typeof sessionInjection?.hasActiveForConnection === 'function'
          ? Boolean(sessionInjection.hasActiveForConnection(agent, connectionKey))
          : false;
        const st = inheritedOrActive ? null : sessionInjection?.status?.(agent);
        const ttlActive = inheritedOrActive
          || (Array.isArray(st?.active) && st.active.some((item) => item?.connectionKey === connectionKey));
        const grantedActive = Boolean(sessionToolGrants?.hasActiveGrantForConnection?.(agent, connectionKey));
        if (ttlActive || grantedActive) {
          refCount += 1;
        }
      } catch (err) {
        logger?.warn?.(`lazy-spawn status check failed: ${err?.message ?? String(err)}`);
      }
    }
    return refCount;
  }

  function waitPollStep(ms) {
    return new Promise((resolve) => {
      const waiter = { timer: null, resolve };
      const done = () => {
        pollWaiters.delete(waiter);
        resolve();
      };
      waiter.resolve = done;
      waiter.timer = setTimeout(done, ms);
      waiter.timer.unref?.();
      pollWaiters.add(waiter);
    });
  }

  async function notifyProvisioned(record, info) {
    if (disposed || typeof onProvisioned !== 'function') return;
    try {
      await onProvisioned(record, info);
    } catch (err) {
      logger?.warn?.(`lazy-spawn onProvisioned "${record?.key}" failed: ${err?.message ?? String(err)}`);
    }
  }

  async function notifyDormant(record) {
    if (disposed || typeof onDormant !== 'function') return;
    try {
      await onDormant(record);
    } catch (err) {
      logger?.warn?.(`lazy-spawn onDormant "${record?.key}" failed: ${err?.message ?? String(err)}`);
    }
  }

  /**
   * Startup provisioning gate.
   *
   * `session` keeps its semantics: dormant unless a per-tool override asks for
   * an early spawn. `always` used to spawn unconditionally, so every
   * project-only connection paid its full process cost on a Host where no agent
   * could reach it. It now passes the eligibility gate first and stays dormant
   * otherwise; {@link ensureProvisioned} brings it back once a session lands on
   * its workspace.
   */
  function shouldProvisionAtStartup(record) {
    if (normalizeInjectionMode(record?.injectionMode) === 'session') {
      return Boolean(record?.key && hasAlwaysToolOverride?.(record));
    }
    if (record?.enabled === false) return false;
    // 受管是**策略状态**：只要这条 \`always\` 绑在具体项目上就登记，与本次是否
    // 放行无关。启动时恰好有会话而放行，不代表解管——否则一旦醒来就永久常驻。
    if (record?.key && isGovernedByScope(record) === true) deferredKeys.add(record.key);
    let eligible = true;
    try {
      eligible = isEligibleAtStartup(record) !== false;
    } catch (err) {
      logger?.warn?.(`lazy-spawn startup eligibility "${record?.key}" failed: ${err?.message ?? String(err)}`);
      eligible = true;
    }
    if (eligible) {
      // 供给放行即开始空闲 TTL 计时：常驻语义不再是「永久占进程」。
      touchActivity(record);
      return true;
    }
    logger?.info?.(`lazy-spawn defer "${record?.key}" at startup: no live session resolves to its workspace`);
    return false;
  }

  async function ensureDormantAtStartup(record) {
    if (!record?.key) return;
    dormantKeys.add(record.key);
    cancelIdleTimer(record.key);
    cancelIdleTtlTimer(record.key);
    pendingReleases.delete(record.key);
    try {
      await disable?.(record);
    } catch (err) {
      logger?.warn?.(`lazy-spawn startup disable "${record.key}" failed: ${err?.message ?? String(err)}`);
    }
  }

  function isDormant(record) {
    if (!record || record.enabled === false) return false;
    return Boolean(record.key && dormantKeys.has(record.key));
  }

  /** 这条 `always` 连接是否由资格门管辖（因此可以随合格会话退场而回收）。 */
  function isDeferred(record) {
    return Boolean(record?.key && deferredKeys.has(record.key));
  }

  function markActive(record) {
    if (!record?.key) return;
    markProvisioned(record);
  }

  // 注：lazy-spawn 只管进程供给/回收，没有工具调用钩子；真实调用的 recordCallStart /
  // recordCallEnd 挂载在 lib/index.js 的 Host 事件层（tools/execute 与 tools/result）。
  async function ensureProvisioned(record, { timeoutMs, reason = 'on-demand' } = {}) {
    if (disposed) throw new Error('Lazy spawn controller is disposed');
    if (!record?.key || !record?.serverName) throw new Error('Invalid MCP connection record');

    const wasDormant = dormantKeys.has(record.key);
    const existingCount = countServerTools(record.serverName);
    if (existingCount > 0) {
      markProvisioned(record);
      const result = { provisioned: false, toolCount: existingCount };
      if (wasDormant) await notifyProvisioned(record, result);
      return result;
    }

    const pending = inflight.get(record.key);
    if (pending) return pending;

    const effectiveTimeoutMs = timeoutMs !== undefined
      ? Math.max(1, Number(timeoutMs) || defaultTimeoutMs)
      : defaultTimeoutMs;
    const startupRequestTimeoutMs = Math.max(100, Math.min(MAX_STARTUP_REQUEST_TIMEOUT_MS, Math.trunc(effectiveTimeoutMs)));

    const task = (async () => {
      cancelIdleTimer(record.key);
      const startedAt = monoNow();
      let zeroToolChecked = false;
      try {
        await provision?.(record, { startupRequestTimeoutMs });
        safeMetric(() => metricsCollector?.recordProvisionLoader?.(record.key, {
          ok: true,
          durationMs: Math.max(0, monoNow() - startedAt),
          reason,
        }));
        while (true) {
          if (disposed) {
            throw new Error(`Lazy spawn controller disposed while waiting for "${record.serverName}"`);
          }
          const toolCount = countServerTools(record.serverName);
          if (toolCount > 0) {
            markProvisioned(record);
            safeMetric(() => metricsCollector?.recordProvision?.(record.key, {
              ok: true,
              durationMs: Math.max(0, monoNow() - startedAt),
              reason,
            }));
            const result = { provisioned: true, toolCount };
            await notifyProvisioned(record, result);
            return result;
          }
          if (!zeroToolChecked && record.transport === 'stdio' && typeof verifyZeroToolReady === 'function') {
            zeroToolChecked = true;
            if (await verifyZeroToolReady(record)) {
              markProvisioned(record);
              safeMetric(() => metricsCollector?.recordProvision?.(record.key, {
                ok: true,
                durationMs: Math.max(0, monoNow() - startedAt),
                reason,
              }));
              const result = { provisioned: true, toolCount: 0, initialized: true };
              await notifyProvisioned(record, result);
              return result;
            }
          }
          const elapsed = Math.max(0, monoNow() - startedAt);
          if (elapsed >= effectiveTimeoutMs) {
            dormantKeys.add(record.key);
            throw new Error(`Timed out after ${effectiveTimeoutMs}ms waiting for tools of "${record.serverName}"`);
          }
          const waitMs = Math.max(1, Math.min(pollStepMs, effectiveTimeoutMs - elapsed));
          await waitPollStep(waitMs);
        }
      } catch (err) {
        dormantKeys.add(record.key);
        idleDormantKeys.delete(record.key);
        cancelIdleTtlTimer(record.key);
        safeMetric(() => metricsCollector?.recordProvision?.(record.key, {
          ok: false,
          durationMs: Math.max(0, monoNow() - startedAt),
          reason,
        }));
        throw err;
      } finally {
        if (inflight.get(record.key) === task) {
          inflight.delete(record.key);
        }
      }
    })();

    inflight.set(record.key, task);
    return task;
  }

  async function releaseIfIdle(record, { immediate = false, reason = 'idle' } = {}) {
    if (!record?.key) return { released: false, reason: 'invalid' };
    // `session` 按引用计数释放。被资格门延迟过的 `always` 同样可回收——它这会儿
    // 在跑，就是因为有合格会话在用；会话走了它就该退回去。其余 `always` 保持常驻。
    const reclaimable = normalizeInjectionMode(record.injectionMode) === 'session'
      || deferredKeys.has(record.key);
    if (!reclaimable) {
      safeMetric(() => metricsCollector?.recordRelease?.(record.key, 'always'));
      return { released: false, reason: 'always' };
    }

    const refCount = countActiveRefs(record);
    if (refCount > 0) {
      cancelIdleTimer(record.key);
      safeMetric(() => metricsCollector?.recordRelease?.(record.key, 'refcount'));
      return { released: false, refCount };
    }

    cancelIdleTimer(record.key);
    if (immediate) {
      // 供给还在途中时不能同时 disable：等它自己收尾，或让它在 finally 里再判一次。
      if (inflight.has(record.key)) {
        safeMetric(() => metricsCollector?.recordRelease?.(record.key, 'inflight-skip'));
        return { released: false, reason: 'inflight' };
      }
      // 在途工具调用同样不能截断：暂缓到最后一个调用结算后由 notifyCallSettled 复查。
      return disableIfNoInFlight(record, reason);
    }

    const timer = setTimeout(async () => {
      idleTimers.delete(record.key);
      if (disposed) {
        safeMetric(() => metricsCollector?.recordRelease?.(record.key, 'disposed'));
        return;
      }
      if (inflight.has(record.key)) {
        safeMetric(() => metricsCollector?.recordRelease?.(record.key, 'inflight-skip'));
        return;
      }
      if (normalizeInjectionMode(record.injectionMode) !== 'session' && !deferredKeys.has(record.key)) {
        safeMetric(() => metricsCollector?.recordRelease?.(record.key, 'always'));
        return;
      }
      if (countActiveRefs(record) > 0) {
        safeMetric(() => metricsCollector?.recordRelease?.(record.key, 'refcount'));
        return;
      }
      try {
        await disableIfNoInFlight(record, reason);
      } catch (err) {
        logger?.warn?.(`lazy-spawn idle disable "${record.key}" failed: ${err?.message ?? String(err)}`);
      }
    }, graceMs);
    timer.unref?.();
    idleTimers.set(record.key, timer);
    safeMetric(() => metricsCollector?.recordRelease?.(record.key, 'scheduled'));
    return { released: false, scheduled: true, refCount: 0 };
  }

  async function onModeChanged(record) {
    if (!record?.key || disposed) return;
    const mode = normalizeInjectionMode(record.injectionMode);
    if (mode === 'always') {
      cancelIdleTimer(record.key);
      let provisionStartedAt = null;
      if (record.enabled !== false) {
        const startupRequestTimeoutMs = Math.max(100, Math.min(MAX_STARTUP_REQUEST_TIMEOUT_MS, Math.trunc(defaultTimeoutMs)));
        provisionStartedAt = monoNow();
        try {
          await provision?.(record, { startupRequestTimeoutMs });
          safeMetric(() => metricsCollector?.recordProvisionLoader?.(record.key, {
            ok: true,
            durationMs: Math.max(0, monoNow() - provisionStartedAt),
            reason: 'mode-change',
          }));
        } catch (err) {
          safeMetric(() => metricsCollector?.recordProvision?.(record.key, {
            ok: false,
            durationMs: Math.max(0, monoNow() - provisionStartedAt),
            reason: 'mode-change',
          }));
          throw err;
        }
      }
      markProvisioned(record);
      // 切回 always 不等于解除受管：绑在具体项目上的连接仍然受管，会话退场后
      // 照样回收。只有全局/无绑定的连接才在这里真正解管。
      if (isGovernedByScope(record) !== true) deferredKeys.delete(record.key);
      if (record.enabled !== false) {
        const toolCount = countServerTools(record.serverName);
        if (toolCount > 0) {
          safeMetric(() => metricsCollector?.recordProvision?.(record.key, {
            ok: true,
            durationMs: Math.max(0, monoNow() - provisionStartedAt),
            reason: 'mode-change',
          }));
        }
        await notifyProvisioned(record, {
          provisioned: true,
          toolCount,
          modeChanged: true,
          provisionStartedAt,
        });
      }
      return { mode: 'always', provisioned: record.enabled !== false };
    }
    idleDormantKeys.delete(record.key);
    return releaseIfIdle(record, { immediate: true });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const timer of idleTimers.values()) clearTimeout(timer);
    idleTimers.clear();
    for (const timer of idleTtlTimers.values()) clearTimeout(timer);
    idleTtlTimers.clear();
    idleDormantKeys.clear();
    pendingReleases.clear();
    for (const waiter of [...pollWaiters]) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
    pollWaiters.clear();
    inflight.clear();
    dormantKeys.clear();
    deferredKeys.clear();
    if (typeof stopAgentsInject === 'function') {
      try { stopAgentsInject(); } catch {}
    }
    agentsService = null;
  }

  return {
    shouldProvisionAtStartup,
    ensureDormantAtStartup,
    isDormant,
    isDeferred,
    isIdleDormant,
    markActive,
    ensureProvisioned,
    releaseIfIdle,
    onModeChanged,
    touchActivity,
    suspendActivity,
    notifyCallSettled,
    dispose,
  };
}
