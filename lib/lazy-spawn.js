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
import { coldFailure } from './cold-warm.js';
import { createCallLifecycle } from './call-lifecycle.js';

export function createLazySpawnController(ctx, {
  provision,
  disable,
  sessionInjection,
  sessionToolGrants,
  hasAlwaysToolOverride = () => false,
  isEligibleAtStartup = () => true,
  isGovernedByScope = () => false,
  /** 读取最新连接记录（避免在途结算/延迟重试用到旧模式或已删除记录）。 */
  getRecord = null,
  /** 在途工具调用数探针（O(1)）：真实调用未结算时绝不截断连接。 */
  getInFlightCount = () => 0,
  onProvisioned,
  onDormant,
  verifyZeroToolReady,
  isCurrentConfig = () => true,
  canBeginCall = () => true,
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
  // 在途调用期间被暂缓的释放：key -> { reason, epoch }，等最后一个调用结算后复查。
  const pendingReleases = new Map();
  // 供给在途期间收到的释放请求：key -> { reason, epoch, immediate }，供给收尾后立即复查。
  const pendingProvisionReleases = new Map();
  // 外部供给（commitConnectionRecords / replaceConnectionSet / reconnect / modeChanged）占位与屏障：
  // 避免旧 TTL、退场释放或按需唤醒与外部重配并发操作同一 Host loader 条目。
  const externalProvisions = new Map();
  // 每条连接的单调代次号：模式切换、重新供给或启动休眠时递增，让旧定时器/旧释放失效。
  const epochs = new Map();
  // 每条连接的串行释放队列：合并并发的 agent/disposed、session/disposed、deactivate 与 TTL。
  const releaseQueues = new Map();
  // 已入队但尚未开始执行的 `idle-ttl` 释放计数（覆盖 pendingReleases 删除到进入 activeDisables 之间的微任务窗口）。
  const queuedIdleTtl = new Map();
  // 正在执行异步 `disable` 的连接（`disable` 已开始但尚未写入 `dormantKeys`）：key -> reason。
  const activeDisables = new Map();
  const pollWaiters = new Set();
  const targetFlights = new Map();
  // 目标级供给已触发真实 `provision`、但尚未通过停用或完整唤醒校验的连接键，
  // 防止「前序 flight 收尾删除映射 → 延迟停用撞上新 flight 入队跳过 → 新 flight 在供给前取消」时漏掉清理。
  const unreconciledTargetMounts = new Set();
  // 精确激活（sessionTools activate）事务尚未提交或回滚前的临时引用：key -> Set<symbol>
  const activationHolds = new Map();
  const transitions = new Map();
  const calls = createCallLifecycle({ canBeginCall: (key) => !transitions.has(key) && canBeginCall(key), logger });
  const evidence = new Map();
  const disposing = new AbortController();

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
    let metricsCount = 0;
    try {
      const value = Number(getInFlightCount(key));
      if (Number.isFinite(value) && value > 0) metricsCount = value;
    } catch (err) {
      logger?.warn?.(`lazy-spawn in-flight probe "${key}" failed: ${err?.message ?? String(err)}`);
      metricsCount = 1;
    }
    const leaseCount = Number(calls.getCallLifecycle(key).inFlightCalls);
    return Math.max(metricsCount, Number.isFinite(leaseCount) && leaseCount > 0 ? leaseCount : 0);
  }

  function currentEpoch(key) {
    return epochs.get(key) ?? 0;
  }

  function bumpEpoch(key) {
    if (!key) return 0;
    const next = currentEpoch(key) + 1;
    epochs.set(key, next);
    return next;
  }

  function latestRecord(recordOrKey) {
    const key = typeof recordOrKey === 'object' && recordOrKey !== null ? recordOrKey.key : recordOrKey;
    if (!key) return null;
    if (typeof getRecord === 'function') {
      try {
        return getRecord(key) ?? null;
      } catch (err) {
        logger?.warn?.(`lazy-spawn getRecord "${key}" failed: ${err?.message ?? String(err)}`);
        return null;
      }
    }
    return typeof recordOrKey === 'object' && recordOrKey?.serverName ? recordOrKey : null;
  }

  function enqueueRelease(key, task) {
    const prev = releaseQueues.get(key) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(task);
    const tail = run.catch(() => {}).finally(() => {
      if (releaseQueues.get(key) === tail) releaseQueues.delete(key);
    });
    releaseQueues.set(key, tail);
    return run;
  }

  function isProvisioningKey(key) {
    // T4 冷热：目标级供给（targetFlights）同样算「供给在途」，避免释放把正在唤醒的连接截断。
    return Boolean(key && (inflight.has(key) || targetFlights.has(key) || (externalProvisions.get(key)?.count ?? 0) > 0));
  }

  function queuePendingProvisionRelease(key, reason, epoch, immediate) {
    const prev = pendingProvisionReleases.get(key);
    // 同代次内若已有 immediate:true 待释放，不得被后续 grace 请求降级成延迟释放。
    if (prev && prev.epoch === epoch && prev.immediate === true && immediate !== true) {
      return;
    }
    pendingProvisionReleases.set(key, { reason, epoch, immediate: immediate === true });
  }

  function flushPendingProvisionRelease(recordOrKey, { reconcileOnKeep = false } = {}) {
    const key = typeof recordOrKey === 'object' && recordOrKey !== null ? recordOrKey.key : recordOrKey;
    if (!key || disposed) return false;
    const deferredRelease = pendingProvisionReleases.get(key);
    if (!deferredRelease || deferredRelease.epoch !== currentEpoch(key)) return false;
    pendingProvisionReleases.delete(key);
    const current = latestRecord(recordOrKey);
    if (!current) return false;
    void releaseIfIdle(current, {
      immediate: deferredRelease.immediate === true,
      reason: deferredRelease.reason,
      verifyEligibility: true,
      deferIfProvisioning: true,
    }).then((res) => {
      if (reconcileOnKeep && !res?.released && !res?.scheduled) {
        reconcileActivity(current);
      }
    }).catch((releaseErr) => {
      logger?.warn?.(`lazy-spawn post-provision release "${key}" failed: ${releaseErr?.message ?? String(releaseErr)}`);
    });
    return true;
  }

  /**
   * 启动/重置一条 `always` 连接的空闲 TTL 计时器。
   *
   * 供给完成、真实工具调用结束、切回 `always`、或最后一个单工具常驻覆写取消时调用；
   * 调用开始时用 `suspendActivity` 取消计时，结算后由 `notifyCallSettled` 重新开始。
   * `session` 连接走引用计数与 grace 回收，不参与空闲 TTL。
   */
  function touchActivity(record) {
    const rawKey = typeof record === 'object' && record !== null ? record.key : record;
    const live = latestRecord(record);
    if (!live?.key || disposed) {
      if (rawKey) cancelIdleTtlTimer(rawKey);
      return;
    }
    if (normalizeInjectionMode(live.injectionMode) === 'session') return;
    if (live.enabled === false || !(activityTtlMs > 0) || hasAlwaysToolOverride?.(live) || isProvisioningKey(live.key)) {
      cancelIdleTtlTimer(live.key);
      return;
    }
    cancelIdleTtlTimer(live.key);
    const key = live.key;
    const epoch = currentEpoch(key);
    const timer = setTimeout(() => {
      idleTtlTimers.delete(key);
      void onActivityExpired(live, key, epoch);
    }, activityTtlMs);
    timer.unref?.();
    idleTtlTimers.set(key, timer);
  }

  /** 真实调用开始时暂停空闲 TTL：计时只在「没有调用在跑」的区间累积。 */
  function suspendActivity(recordOrKey) {
    const key = typeof recordOrKey === 'object' && recordOrKey !== null ? recordOrKey.key : recordOrKey;
    if (key) cancelIdleTtlTimer(key);
  }

  function syncScopeGovernance(record) {
    if (!record?.key) return;
    if (normalizeInjectionMode(record.injectionMode) === 'session') {
      deferredKeys.delete(record.key);
      return;
    }
    if (isGovernedByScope(record) === true) deferredKeys.add(record.key);
    else deferredKeys.delete(record.key);
  }

  /**
   * 外部供给（如重配 / 启用 / 重连 / 快照恢复 / 切模式）开始前递增代次、清理旧 TTL、
   * 标记外部供给在途并等待已启动的内部供给与异步 `disable` 完成，防止并发操作同一 Host 条目。
   */
  async function beginExternalProvision(recordOrKey, { timeoutMs } = {}) {
    const key = typeof recordOrKey === 'object' && recordOrKey !== null ? recordOrKey.key : recordOrKey;
    if (!key) return;
    if (typeof recordOrKey === 'object' && recordOrKey !== null) {
      syncScopeGovernance(recordOrKey);
    }
    bumpEpoch(key);
    cancelIdleTimer(key);
    cancelIdleTtlTimer(key);
    pendingReleases.delete(key);
    pendingProvisionReleases.delete(key);
    const existing = externalProvisions.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      let resolveBarrier;
      const promise = new Promise((resolve) => { resolveBarrier = resolve; });
      externalProvisions.set(key, { count: 1, promise, resolve: resolveBarrier });
    }
    const waitLimitMs = timeoutMs !== undefined && Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Math.max(1, Number(timeoutMs))
      : null;
    let waitTimer;
    const waitDeadline = waitLimitMs !== null
      ? new Promise((_, reject) => {
          waitTimer = setTimeout(() => {
            reject(new Error(`Timed out after ${waitLimitMs}ms waiting for external provision barrier of "${key}"`));
          }, waitLimitMs);
          waitTimer.unref?.();
        })
      : null;
    try {
      while (inflight.has(key) || releaseQueues.has(key)) {
        const activeInflight = inflight.get(key);
        if (activeInflight) {
          const p = activeInflight.catch(() => {});
          await (waitDeadline ? Promise.race([p, waitDeadline]) : p);
        }
        const activeRelease = releaseQueues.get(key);
        if (activeRelease) {
          const p = activeRelease.catch(() => {});
          await (waitDeadline ? Promise.race([p, waitDeadline]) : p);
        }
      }
      cancelIdleTimer(key);
      cancelIdleTtlTimer(key);
      pendingReleases.delete(key);
    } catch (err) {
      const currentEntry = externalProvisions.get(key);
      if (currentEntry) {
        if (currentEntry.count > 1) {
          currentEntry.count -= 1;
        } else {
          externalProvisions.delete(key);
          currentEntry.resolve?.();
        }
      }
      throw err;
    } finally {
      if (waitTimer) clearTimeout(waitTimer);
    }
  }

  /** 结束一次外部供给占位；最外层退出时解除屏障，按需冲刷暂缓释放或重启空闲 TTL。 */
  function endExternalProvision(recordOrKey, { flushRelease = false } = {}) {
    const key = typeof recordOrKey === 'object' && recordOrKey !== null ? recordOrKey.key : recordOrKey;
    if (!key) return;
    const entry = externalProvisions.get(key);
    if (!entry) return;
    if (entry.count > 1) {
      entry.count -= 1;
      return;
    }
    externalProvisions.delete(key);
    entry.resolve?.();
    if (!flushRelease) {
      pendingProvisionReleases.delete(key);
      return;
    }
    const flushed = flushPendingProvisionRelease(recordOrKey, { reconcileOnKeep: true });
    if (!flushed) {
      reconcileActivity(recordOrKey);
    }
  }

  /** 单工具覆写等策略变化后，同步更新运行中 `always` 连接的空闲 TTL 状态。 */
  function reconcileActivity(recordOrKey) {
    const live = latestRecord(recordOrKey);
    if (!live?.key || disposed) return;
    if (normalizeInjectionMode(live.injectionMode) === 'session') return;
    if (isDormant(live) || live.enabled === false) {
      cancelIdleTtlTimer(live.key);
      return;
    }
    touchActivity(live);
  }

  /** 供给成功后的统一状态收敛：清休眠标记、清 grace 计时、开始空闲 TTL。 */
  function markProvisioned(record, { preservePendingProvision = false } = {}) {
    if (!record?.key) return;
    if (!preservePendingProvision) {
      bumpEpoch(record.key);
      pendingProvisionReleases.delete(record.key);
    }
    // T4：宿主已注册该连接工具 → 调用生命周期进入 ready，旧的冷启动证明失效。
    calls.markReady(record.key);
    dormantKeys.delete(record.key);
    idleDormantKeys.delete(record.key);
    unreconciledTargetMounts.delete(record.key);
    pendingReleases.delete(record.key);
    syncScopeGovernance(record);
    cancelIdleTimer(record.key);
    touchActivity(record);
  }

  /**
   * 真正的释放动作（session 引用归零 / 受管 always 失格 / 空闲 TTL 到期共用）：
   * 按 key 串行化、重读最新连接记录与代次，并在 `disable` 之前做在途调用硬保护。
   */
  async function disableIfNoInFlight(
    record,
    reason,
    {
      manage = true,
      epoch = currentEpoch(record?.key),
      verifyEligibility = false,
      deferIfProvisioning = false,
    } = {},
  ) {
    const key = record?.key;
    if (!key) return { released: false, reason: 'invalid' };
    if (reason === 'idle-ttl') {
      queuedIdleTtl.set(key, (queuedIdleTtl.get(key) ?? 0) + 1);
    }
    let releasedQueuedIdleTtl = false;
    const clearQueuedIdleTtl = () => {
      if (releasedQueuedIdleTtl || reason !== 'idle-ttl') return;
      releasedQueuedIdleTtl = true;
      const next = (queuedIdleTtl.get(key) ?? 0) - 1;
      if (next > 0) queuedIdleTtl.set(key, next);
      else queuedIdleTtl.delete(key);
    };
    return enqueueRelease(key, async () => {
      try {
        if (disposed) return { released: false, reason: 'disposed' };
        if (epoch !== currentEpoch(key)) {
          return { released: false, reason: 'stale-epoch' };
        }
        const current = latestRecord(record);
        if (!current || current.enabled === false) {
          return { released: false, reason: 'missing-or-disabled' };
        }
        if (isDormant(current)) {
          return { released: false, reason: 'already-dormant' };
        }
        const mode = normalizeInjectionMode(current.injectionMode);
        if (reason === 'idle-ttl') {
          if (mode === 'session') return { released: false, reason: 'mode-changed' };
          if (!(activityTtlMs > 0)) return { released: false, reason: 'ttl-disabled' };
          if (hasAlwaysToolOverride?.(current)) {
            safeMetric(() => metricsCollector?.recordRelease?.(key, 'always-tool-override'));
            return { released: false, reason: 'always-tool-override' };
          }
        } else {
          const reclaimable = mode === 'session' || deferredKeys.has(key) || isGovernedByScope(current) === true;
          if (!reclaimable) {
            safeMetric(() => metricsCollector?.recordRelease?.(key, 'always'));
            return { released: false, reason: 'always' };
          }
          const refCount = countActiveRefs(current);
          if (refCount > 0) {
            safeMetric(() => metricsCollector?.recordRelease?.(key, 'refcount'));
            return { released: false, refCount };
          }
          if (verifyEligibility && mode !== 'session') {
            let eligible = false;
            try {
              eligible = isEligibleAtStartup(current) === true;
            } catch {
              eligible = true;
            }
            if (eligible) {
              safeMetric(() => metricsCollector?.recordRelease?.(key, 'eligible'));
              return { released: false, reason: 'eligible' };
            }
          }
        }
        if (isProvisioningKey(key)) {
          if (deferIfProvisioning) {
            queuePendingProvisionRelease(key, reason, epoch, true);
          }
          safeMetric(() => metricsCollector?.recordRelease?.(key, 'inflight-skip'));
          return { released: false, reason: 'inflight' };
        }
        const inFlight = readInFlight(key);
        if (inFlight > 0) {
          pendingReleases.set(key, { reason, epoch });
          safeMetric(() => metricsCollector?.recordRelease?.(key, 'inflight-call'));
          logger?.info?.(`lazy-spawn defer release "${key}" (${reason}): ${inFlight} call(s) in flight`);
          return { released: false, reason: 'inflight', inFlight };
        }
        activeDisables.set(key, reason);
        try {
          await disable?.(current);
          dormantKeys.add(key);
          unreconciledTargetMounts.delete(key);
          cancelIdleTtlTimer(key);
          if (mode !== 'session') {
            if (reason === 'idle-ttl') idleDormantKeys.add(key);
            else idleDormantKeys.delete(key);
            if (manage) deferredKeys.add(key);
          } else {
            idleDormantKeys.delete(key);
            deferredKeys.delete(key);
          }
        } finally {
          activeDisables.delete(key);
        }
        safeMetric(() => metricsCollector?.recordRelease?.(key, reason));
        await notifyDormant(current);
        return { released: true, refCount: 0 };
      } finally {
        clearQueuedIdleTtl();
      }
    });
  }

  /** 空闲 TTL 到期：没有在途调用就释放，否则挂起等结算后复查。 */
  async function onActivityExpired(record, key, epoch = currentEpoch(key)) {
    if (disposed || !key || epoch !== currentEpoch(key)) return;
    const current = latestRecord(record);
    if (!current || current.enabled === false) return;
    if (normalizeInjectionMode(current.injectionMode) === 'session') return;
    if (isDormant(current)) return;
    if (hasAlwaysToolOverride?.(current)) {
      safeMetric(() => metricsCollector?.recordRelease?.(key, 'always-tool-override'));
      return;
    }
    try {
      const result = await disableIfNoInFlight(current, 'idle-ttl', { manage: false, epoch });
      if (result?.released) logger?.info?.(`lazy-spawn idle-ttl release "${key}" after ${activityTtlMs}ms without calls`);
    } catch (err) {
      logger?.warn?.(`lazy-spawn idle-ttl disable "${key}" failed: ${err?.message ?? String(err)}`);
      safeMetric(() => metricsCollector?.recordRelease?.(key, 'idle-ttl-failed'));
    }
  }

  /**
   * 真实工具调用结算后的复查入口（由 lib/index.js 的 `tools/execute` finally 调用）：
   * 在途归零后校验代次与当前连接记录，兑现仍有效的暂缓释放，否则重置空闲 TTL。
   */
  async function notifyCallSettled(recordOrKey) {
    const key = typeof recordOrKey === 'object' && recordOrKey !== null ? recordOrKey.key : recordOrKey;
    if (!key) return { released: false, reason: 'invalid' };
    if (disposed) return { released: false, reason: 'disposed' };
    const inFlight = readInFlight(key);
    if (inFlight > 0) return { released: false, reason: 'inflight', inFlight };
    const record = latestRecord(recordOrKey);
    const pending = pendingReleases.get(key);
    if (pending !== undefined) {
      pendingReleases.delete(key);
      if (!record) return { released: false, reason: 'missing-record' };
      if (pending.epoch !== currentEpoch(key)) {
        touchActivity(record);
        return { released: false, reason: 'stale-epoch' };
      }
      if (pending.reason === 'idle-ttl') {
        await onActivityExpired(record, key, pending.epoch);
        if (isDormant(record)) return { released: true, reason: pending.reason };
      } else {
        try {
          const result = await disableIfNoInFlight(record, pending.reason, {
            epoch: pending.epoch,
            verifyEligibility: true,
          });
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
    // 持久化单工具授权在定义尚未注册时仍是跨会话引用。
    try {
      if (sessionToolGrants?.hasPersistedGrantsForConnection?.(connectionKey)) refCount += 1;
    } catch (err) {
      logger?.warn?.(`lazy-spawn persisted grants check failed: ${err?.message ?? String(err)}`);
    }
    // 并发精确激活（activate）准备至提交/回滚前的临时事务引用，防止先失败批次在另一并发批次提交前回收共享连接。
    const heldCount = activationHolds.get(connectionKey)?.size ?? 0;
    if (heldCount > 0) refCount += heldCount;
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
    syncScopeGovernance(record);
    if (normalizeInjectionMode(record?.injectionMode) === 'session') {
      return Boolean(record?.key && hasAlwaysToolOverride?.(record));
    }
    if (record?.enabled === false) return false;
    // 受管是**策略状态**：只要这条 \`always\` 绑在具体项目上就登记，与本次是否
    // 放行无关。启动时恰好有会话而放行，不代表解管——否则一旦醒来就永久常驻。
    let eligible = true;
    try {
      eligible = isEligibleAtStartup(record) !== false;
    } catch (err) {
      logger?.warn?.(`lazy-spawn startup eligibility "${record?.key}" failed: ${err?.message ?? String(err)}`);
      eligible = true;
    }
    if (eligible) {
      // 只做启动资格放行判断；TTL 在真实供给完成后由 markActive() 启动，避免慢启动吞掉窗口。
      return true;
    }
    logger?.info?.(`lazy-spawn defer "${record?.key}" at startup: no live session resolves to its workspace`);
    return false;
  }

  async function ensureDormantAtStartup(record, { idleDormant = false } = {}) {
    if (!record?.key) return;
    syncScopeGovernance(record);
    bumpEpoch(record.key);
    dormantKeys.add(record.key);
    unreconciledTargetMounts.delete(record.key);
    if (idleDormant) idleDormantKeys.add(record.key);
    else idleDormantKeys.delete(record.key);
    cancelIdleTimer(record.key);
    cancelIdleTtlTimer(record.key);
    pendingReleases.delete(record.key);
    pendingProvisionReleases.delete(record.key);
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

  /** 这条连接当前是否正处于异步 `disable` 过程中（尚未写入 `dormantKeys`）；返回释放原因或 null。 */
  function releasingReason(record) {
    if (!record || record.enabled === false) return null;
    return record.key ? (activeDisables.get(record.key) ?? null) : null;
  }

  /** 新一轮会话活动到来时，若已有待决的 `idle-ttl` 释放（因在途调用暂缓），则取消该释放并续期 TTL。 */
  function noteTurnActivity(record) {
    const live = latestRecord(record);
    if (!live?.key || disposed) return;
    if (normalizeInjectionMode(live.injectionMode) === 'session') return;
    if (live.enabled === false || isDormant(live) || activeDisables.has(live.key)) return;
    const pending = pendingReleases.get(live.key);
    const hasQueuedIdleTtl = (queuedIdleTtl.get(live.key) ?? 0) > 0;
    if (pending?.reason === 'idle-ttl' || hasQueuedIdleTtl) {
      if (pending?.reason === 'idle-ttl') pendingReleases.delete(live.key);
      bumpEpoch(live.key);
    }
    touchActivity(live);
  }

  /** 这条连接当前是否正处于供给途中（控制器内部或外部重配/恢复）。 */
  function isProvisioning(record) {
    return Boolean(record?.key && isProvisioningKey(record.key));
  }

  function markActive(record, options) {
    if (!record?.key) return;
    markProvisioned(record, options);
  }

  function configEpoch(key) { return calls.getCallLifecycle(key).configEpoch; }
  function provisionEpoch(key) { return calls.getCallLifecycle(key).provisionEpoch; }

  function invalidateConfig(key) {
    evidence.delete(key);
    calls.setEpoch(key, configEpoch(key) + 1, provisionEpoch(key));
  }

  function noteProvision(key) {
    evidence.delete(key);
    calls.setEpoch(key, configEpoch(key), provisionEpoch(key) + 1);
  }

  function waitForActiveCallsToSettle(key) {
    if (disposed || calls.getCallLifecycle(key).inFlightCalls <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      let unsub = null;
      const finish = () => {
        unsub?.();
        unsub = null;
        disposing.signal.removeEventListener('abort', finish);
        resolve();
      };
      disposing.signal.addEventListener('abort', finish, { once: true });
      unsub = calls.subscribeLifecycle((changedKey, snapshot) => {
        if (changedKey === key && snapshot.inFlightCalls <= 0) finish();
      });
      if (disposed || calls.getCallLifecycle(key).inFlightCalls <= 0) finish();
    });
  }

  function runConnectionTransition(key, action) {
    if (disposed) return Promise.reject(new Error('Lazy spawn controller is disposed'));
    const previous = transitions.get(key) ?? Promise.resolve();
    const run = async () => {
      if (disposed) throw new Error('Lazy spawn controller is disposed');
      await waitForActiveCallsToSettle(key);
      if (disposed) throw new Error('Lazy spawn controller is disposed');
      return action();
    };
    const task = previous.then(run, run);
    transitions.set(key, task);
    const settled = () => { if (transitions.get(key) === task) transitions.delete(key); };
    void task.then(settled, settled);
    return task;
  }

  function definitions() {
    return new Map(ctx.tools.definitions().map((definition) => [definition.name, definition]));
  }

  function invalidateObservedTools(key) {
    evidence.delete(key);
  }

  function beginActivationHold(recordOrKey) {
    const key = typeof recordOrKey === 'object' && recordOrKey !== null ? recordOrKey.key : recordOrKey;
    if (!key || disposed) return () => {};
    let holds = activationHolds.get(key);
    if (!holds) {
      holds = new Set();
      activationHolds.set(key, holds);
    }
    const token = Symbol('activationHold');
    holds.add(token);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = activationHolds.get(key);
      if (!current) return;
      current.delete(token);
      if (current.size === 0) activationHolds.delete(key);
    };
  }

  function targetFlight(record, options) {
    const { generation, reason } = options;
    const { key } = record;
    const pending = targetFlights.get(key);
    if (
      pending?.generation === generation
      && !pending.cancelled
      && !pending.failed
      && (pending.verifiedVersion === undefined || pending.verifiedVersion === provisionEpoch(key))
    ) {
      return pending;
    }
    const priorFlight = pending ?? null;
    const flight = {
      generation,
      callers: new Set(),
      cancelled: false,
      failed: false,
      finished: false,
      provisionCompleted: false,
      startedDormant: false,
      verified: false,
      loadDeadline: 0,
      verifiedVersion: undefined,
      hasUnreconciledMount() {
        if (this.verified) return false;
        return this.provisionCompleted || unreconciledTargetMounts.has(key) || Boolean(priorFlight?.hasUnreconciledMount?.());
      },
      hasStartedDormant() {
        return this.startedDormant || Boolean(priorFlight?.hasStartedDormant?.());
      },
    };
    let flightCleanedUp = false;
    const finishFlight = () => {
      if (flightCleanedUp) return;
      if (targetFlights.get(key) !== flight) return;
      flightCleanedUp = true;
      targetFlights.delete(key);
      const releaseTarget = latestRecord(record) ?? record;
      if (flight.verified) {
        const flushed = flushPendingProvisionRelease(releaseTarget, { reconcileOnKeep: true });
        if (!flushed) {
          reconcileActivity(releaseTarget);
        }
        return;
      }
      if (flight.hasUnreconciledMount() && (flight.hasStartedDormant() || dormantKeys.has(key) || pendingProvisionReleases.has(key))) {
        if (pendingProvisionReleases.has(key)) {
          dormantKeys.delete(key);
          const flushed = flushPendingProvisionRelease(releaseTarget, { reconcileOnKeep: false });
          if (!flushed) {
            dormantKeys.add(key);
            scheduleLateProvisionDisable(releaseTarget);
          }
        } else {
          dormantKeys.add(key);
          scheduleLateProvisionDisable(releaseTarget);
        }
        return;
      }
      flushPendingProvisionRelease(releaseTarget, { reconcileOnKeep: false });
    };
    flight.finish = finishFlight;
    const maxCallerDeadline = () => {
      let max = 0;
      for (const call of flight.callers) {
        if (call.deadline > max) max = call.deadline;
      }
      return max;
    };
    const load = async () => {
      const current = () => !disposed && !flight.cancelled && configEpoch(key) === generation && isCurrentConfig(record);
      const authorize = () => current() && [...flight.callers].some((call) => call.check());
      if (!authorize()) {
        flight.failed = true;
        return null;
      }
      const loadDeadline = maxCallerDeadline();
      const remaining = Math.ceil(loadDeadline - performance.now());
      if (remaining <= 0) {
        flight.failed = true;
        return null;
      }
      flight.loadDeadline = loadDeadline;
      cancelIdleTimer(key);
      flight.startedDormant = dormantKeys.has(key);
      const startedAt = monoNow();
      let previous, version;
      try {
        // The loader callback takes this sample inside the per-key transition,
        // just before it starts replacing the host registration generation.
        await provision(record, {
          startupRequestTimeoutMs: Math.max(100, Math.min(MAX_STARTUP_REQUEST_TIMEOUT_MS, remaining)),
          fresh: true,
          authorize,
          capturePrevious: (epoch) => { version = epoch; previous = definitions(); },
        });
        flight.provisionCompleted = true;
        unreconciledTargetMounts.add(key);
        safeMetric(() => metricsCollector?.recordProvisionLoader?.(key, {
          ok: true, durationMs: Math.max(0, monoNow() - startedAt), reason,
        }));
        if (!authorize() || version !== provisionEpoch(key)) {
          flight.failed = true;
          return null;
        }
        flight.verifiedVersion = version;
        safeMetric(() => metricsCollector?.recordProvision?.(key, {
          ok: true, durationMs: Math.max(0, monoNow() - startedAt), reason,
        }));
        return { generation, version, previous, proofs: new Map() };
      } catch (error) {
        flight.failed = true;
        safeMetric(() => metricsCollector?.recordProvision?.(key, {
          ok: false, durationMs: Math.max(0, monoNow() - startedAt), reason,
        }));
        throw error;
      }
    };
    flight.promise = Promise.resolve(pending?.promise ?? inflight.get(key)).then(load, load);
    targetFlights.set(key, flight);
    const settled = () => {
      flight.finished = true;
      if (!flight.callers.size) finishFlight();
    };
    void flight.promise.then(settled, settled);
    return flight;
  }

  async function waitForCurrentTarget(record, publicName, generation, {
    timeoutMs, signal, check, reason,
  }) {
    const connectionKey = record.key;
    const target = { connectionKey, publicName };
    const deadline = performance.now() + timeoutMs;
    let observedAt = null;
    const observeTarget = () => {
      const next = definitions().get(publicName);
      observedAt = Date.now();
      return next;
    };
    const timeout = () => coldFailure('PROVISION_TIMEOUT', target, {
      timeoutMs, source: 'host-registered', observedAt, unobserved: true,
    });
    const changed = () => coldFailure('GENERATION_CHANGED', target);
    const revalidate = () => {
      const gate = check();
      if (!gate.ok) return gate;
      if (disposed || signal?.aborted) return coldFailure('PROVISION_FAILED', target, { cause: 'cancelled' });
      if (configEpoch(connectionKey) !== generation || !isCurrentConfig(gate.record)) return changed();
      if (performance.now() >= deadline) return timeout();
      return gate;
    };
    const initial = revalidate();
    if (!initial.ok) return initial;
    const ready = (next, verified) => ({ ok: true, recheck() {
      const current = revalidate();
      if (!current.ok) return current;
      return verified.version === provisionEpoch(connectionKey)
        && evidence.get(connectionKey) === verified
        && observeTarget() === next ? current : changed();
    } });
    const cached = evidence.get(connectionKey);
    const currentDefinition = observeTarget();
    if (cached?.generation === generation && cached.version === provisionEpoch(connectionKey)) {
      const next = cached.proofs.get(publicName);
      if (next && currentDefinition === next) return ready(next, cached);
    }

    let flight = targetFlight(record, { generation, reason });
    const caller = { check: () => revalidate().ok, deadline };
    flight.callers.add(caller);
    const cancel = signal ? AbortSignal.any([signal, disposing.signal]) : disposing.signal;
    let timer;
    let onAbort;
    let done = false;
    const stop = new Promise((resolve) => {
      timer = setTimeout(() => resolve(timeout()), timeoutMs);
      onAbort = () => resolve(coldFailure('PROVISION_FAILED', target, { cause: 'cancelled' }));
      cancel.addEventListener('abort', onAbort, { once: true });
    });
    const work = async () => {
      let verified;
      while (true) {
        try {
          verified = await flight.promise;
          break;
        } catch (error) {
          if (done) return timeout();
          const current = revalidate();
          if (!current.ok) return current;
          const isTimeoutError = error?.code === 'ETIMEDOUT' || error?.kind === 'timeout';
          if (isTimeoutError && (flight.loadDeadline ?? deadline) < deadline) {
            flight.callers.delete(caller);
            flight = targetFlight(record, { generation, reason });
            flight.callers.add(caller);
            continue;
          }
          return isTimeoutError ? timeout()
            : coldFailure('PROVISION_FAILED', target, { cause: 'startup' });
        }
      }
      while (!done) {
        const current = revalidate();
        if (!current.ok) return current;
        if (!verified || verified.version !== provisionEpoch(connectionKey)) return changed();
        const next = observeTarget();
        if (next && next !== verified.previous.get(publicName)) {
          flight.verified = true;
          unreconciledTargetMounts.delete(connectionKey);
          dormantKeys.delete(connectionKey);
          idleDormantKeys.delete(connectionKey);
          syncScopeGovernance(current.record);
          verified.proofs.set(publicName, next);
          evidence.set(connectionKey, verified);
          calls.markReady(connectionKey);
          return ready(next, verified);
        }
        await waitPollStep(Math.max(1, Math.min(pollStepMs, deadline - performance.now())));
      }
      return timeout();
    };
    try { return await Promise.race([work(), stop]); }
    finally {
      done = true;
      flight.callers.delete(caller);
      if (!flight.callers.size) {
        if (!flight.finished) flight.cancelled = true;
        else flight.finish?.();
      }
      clearTimeout(timer);
      cancel.removeEventListener('abort', onAbort);
    }
  }

  // 注：lazy-spawn 只管进程供给/回收，没有工具调用钩子；真实调用的 recordCallStart /
  // recordCallEnd 挂载在 lib/index.js 的 Host 事件层（tools/execute 与 tools/result）。
  function scheduleLateProvisionDisable(record) {
    if (!record?.key || disposed || !dormantKeys.has(record.key) || isProvisioningKey(record.key)) return;
    const key = record.key;
    const epoch = currentEpoch(key);
    void enqueueRelease(key, async () => {
      if (disposed || epoch !== currentEpoch(key)) return;
      if (!dormantKeys.has(key) || isProvisioningKey(key)) return;
      const live = latestRecord(record) ?? record;
      await disable?.(live);
      unreconciledTargetMounts.delete(key);
    }).catch(() => {});
  }

  async function ensureProvisioned(record, {
    timeoutMs,
    releaseTimeoutMs,
    reason = 'on-demand',
    followSuperseded = false,
    verifyEligibility = false,
    targetPublicName,
    generation,
    check,
    signal,
  } = {}) {
    // T4 冷热：按「精确目标工具」唤醒（warm / 激活前置供给）。该路径返回结构化结果而非抛错。
    if (targetPublicName !== undefined) {
      return waitForCurrentTarget(record, targetPublicName, generation, {
        timeoutMs: timeoutMs ?? defaultTimeoutMs, reason, check, signal,
      });
    }
    if (disposed) throw new Error('Lazy spawn controller is disposed');
    if (!record?.key || !record?.serverName) throw new Error('Invalid MCP connection record');

    const effectiveTimeoutMs = timeoutMs !== undefined
      ? Math.max(1, Number(timeoutMs) || defaultTimeoutMs)
      : defaultTimeoutMs;
    const releaseWaitTimeoutMs = releaseTimeoutMs !== undefined
      ? Math.max(1, Number(releaseTimeoutMs) || defaultTimeoutMs)
      : Math.max(effectiveTimeoutMs, defaultTimeoutMs);
    const startupRequestTimeoutMs = Math.max(100, Math.min(MAX_STARTUP_REQUEST_TIMEOUT_MS, Math.trunc(effectiveTimeoutMs)));

    const preWaitStartedAt = monoNow();
    const maxSupersededRetries = followSuperseded ? 4 : 0;

    for (let attempt = 0; attempt <= maxSupersededRetries; attempt += 1) {
      const shouldCheckEligibility = verifyEligibility || attempt > 0;
      const isWakeEligible = (candidate) => {
        if (!shouldCheckEligibility) return true;
        if (!candidate || normalizeInjectionMode(candidate.injectionMode) === 'session') return true;
        if (!deferredKeys.has(candidate.key) && isGovernedByScope(candidate) !== true) return true;
        try {
          return isEligibleAtStartup(candidate) === true;
        } catch {
          return true;
        }
      };

      if (externalProvisions.has(record.key)) {
        const remainingExtWaitMs = Math.max(1, releaseWaitTimeoutMs - Math.max(0, monoNow() - preWaitStartedAt));
        let extTimer;
        const extDeadline = new Promise((_, reject) => {
          extTimer = setTimeout(() => {
            reject(new Error(`Timed out after ${releaseWaitTimeoutMs}ms waiting for release of "${record.serverName}"`));
          }, remainingExtWaitMs);
          extTimer.unref?.();
        });
        try {
          while (externalProvisions.has(record.key)) {
            const barrier = externalProvisions.get(record.key)?.promise;
            if (!barrier) break;
            await Promise.race([barrier, extDeadline]);
            if (disposed) throw new Error('Lazy spawn controller is disposed');
          }
        } finally {
          clearTimeout(extTimer);
        }
      }

      const activeRecord = latestRecord(record);
      if (!activeRecord || activeRecord.enabled === false) {
        return { provisioned: false, toolCount: 0, skipped: true };
      }
      if (!isWakeEligible(activeRecord)) {
        if (dormantKeys.has(activeRecord.key)) {
          pendingProvisionReleases.delete(activeRecord.key);
        } else {
          flushPendingProvisionRelease(activeRecord, { reconcileOnKeep: false });
        }
        return { provisioned: false, toolCount: 0, skipped: true, reason: 'ineligible' };
      }

      const wasDormant = dormantKeys.has(activeRecord.key);
      const existingCount = countServerTools(activeRecord.serverName);
      if (existingCount > 0 && !releaseQueues.has(activeRecord.key) && !isProvisioningKey(activeRecord.key)) {
        markProvisioned(activeRecord);
        const result = { provisioned: false, toolCount: existingCount };
        if (wasDormant) await notifyProvisioned(activeRecord, result);
        return result;
      }

      let pending = inflight.get(activeRecord.key);
      if (!pending) {
        const remainingReleaseWaitMs = Math.max(1, releaseWaitTimeoutMs - Math.max(0, monoNow() - preWaitStartedAt));

        const task = (async () => {
          bumpEpoch(activeRecord.key);
          cancelIdleTimer(activeRecord.key);
          cancelIdleTtlTimer(activeRecord.key);
          let zeroToolChecked = false;
          let provisionSucceeded = false;
          let targetRecord = activeRecord;
          let provisionStartedAt = null;
          try {
            if (releaseQueues.has(activeRecord.key)) {
              let releaseTimer;
              const releaseWaitDeadline = new Promise((_, reject) => {
                releaseTimer = setTimeout(() => {
                  reject(new Error(`Timed out after ${releaseWaitTimeoutMs}ms waiting for release of "${activeRecord.serverName}"`));
                }, remainingReleaseWaitMs);
                releaseTimer.unref?.();
              });
              try {
                while (releaseQueues.has(activeRecord.key)) {
                  const activeRelease = releaseQueues.get(activeRecord.key);
                  if (!activeRelease) break;
                  await Promise.race([activeRelease.catch(() => {}), releaseWaitDeadline]);
                  if (disposed) {
                    throw new Error(`Lazy spawn controller disposed while waiting for "${activeRecord.serverName}"`);
                  }
                }
              } finally {
                clearTimeout(releaseTimer);
              }
            }
            if (disposed) {
              throw new Error(`Lazy spawn controller disposed while waiting for "${activeRecord.serverName}"`);
            }
            if (externalProvisions.has(activeRecord.key)) {
              return { provisioned: false, toolCount: countServerTools(activeRecord.serverName), superseded: true };
            }
            targetRecord = latestRecord(activeRecord);
            if (!targetRecord || targetRecord.enabled === false) {
              return { provisioned: false, toolCount: 0, skipped: true };
            }
            if (!isWakeEligible(targetRecord)) {
              if (dormantKeys.has(targetRecord.key)) pendingProvisionReleases.delete(targetRecord.key);
              return { provisioned: false, toolCount: 0, skipped: true, reason: 'ineligible' };
            }
            pendingProvisionReleases.delete(targetRecord.key);
            // 等待同键停用队列完成后再启动本次供给计时，避免慢 disable 耗光后续唤醒的 loader/轮询预算。
            provisionStartedAt = monoNow();
            let provisionTimer;
            let provisionTimedOut = false;
            const provisionTask = Promise.resolve(provision?.(targetRecord, { startupRequestTimeoutMs }));
            const provisionDeadline = new Promise((_, reject) => {
              provisionTimer = setTimeout(() => {
                provisionTimedOut = true;
                reject(new Error(`Timed out after ${effectiveTimeoutMs}ms provisioning "${targetRecord.serverName}"`));
              }, effectiveTimeoutMs);
              provisionTimer.unref?.();
            });
            // 若被放弃的 loader 供给稍后迟到完成，且连接已转入休眠、无新的供给在途，则经 releaseQueues 补做停用，
            // 避免绕过供给/重配互斥直接并发调用 disable。
            provisionTask.then(
              () => {
                if (provisionTimedOut) scheduleLateProvisionDisable(targetRecord);
              },
              () => {},
            );
            try {
              await Promise.race([provisionTask, provisionDeadline]);
            } finally {
              clearTimeout(provisionTimer);
            }
            safeMetric(() => metricsCollector?.recordProvisionLoader?.(targetRecord.key, {
              ok: true,
              durationMs: Math.max(0, monoNow() - provisionStartedAt),
              reason,
            }));
            while (true) {
              if (disposed) {
                throw new Error(`Lazy spawn controller disposed while waiting for "${targetRecord.serverName}"`);
              }
              const toolCount = countServerTools(targetRecord.serverName);
              if (toolCount > 0) {
                markProvisioned(targetRecord, { preservePendingProvision: true });
                provisionSucceeded = true;
                safeMetric(() => metricsCollector?.recordProvision?.(targetRecord.key, {
                  ok: true,
                  durationMs: Math.max(0, monoNow() - provisionStartedAt),
                  reason,
                }));
                const result = { provisioned: true, toolCount };
                await notifyProvisioned(targetRecord, result);
                return result;
              }
              if (!zeroToolChecked && targetRecord.transport === 'stdio' && typeof verifyZeroToolReady === 'function') {
                zeroToolChecked = true;
                if (await verifyZeroToolReady(targetRecord)) {
                  markProvisioned(targetRecord, { preservePendingProvision: true });
                  provisionSucceeded = true;
                  safeMetric(() => metricsCollector?.recordProvision?.(targetRecord.key, {
                    ok: true,
                    durationMs: Math.max(0, monoNow() - provisionStartedAt),
                    reason,
                  }));
                  const result = { provisioned: true, toolCount: 0, initialized: true };
                  await notifyProvisioned(targetRecord, result);
                  return result;
                }
              }
              const elapsed = Math.max(0, monoNow() - provisionStartedAt);
              if (elapsed >= effectiveTimeoutMs) {
                dormantKeys.add(targetRecord.key);
                throw new Error(`Timed out after ${effectiveTimeoutMs}ms waiting for tools of "${targetRecord.serverName}"`);
              }
              const waitMs = Math.max(1, Math.min(pollStepMs, effectiveTimeoutMs - elapsed));
              await waitPollStep(waitMs);
            }
          } catch (err) {
            if (targetRecord?.key) {
              dormantKeys.add(targetRecord.key);
              idleDormantKeys.delete(targetRecord.key);
              cancelIdleTtlTimer(targetRecord.key);
              if (provisionStartedAt !== null) {
                safeMetric(() => metricsCollector?.recordProvision?.(targetRecord.key, {
                  ok: false,
                  durationMs: Math.max(0, monoNow() - provisionStartedAt),
                  reason,
                }));
              }
            }
            throw err;
          } finally {
            if (inflight.get(activeRecord.key) === task) {
              inflight.delete(activeRecord.key);
            }
            const releaseTarget = targetRecord ?? activeRecord;
            const flushed = flushPendingProvisionRelease(releaseTarget, { reconcileOnKeep: provisionSucceeded });
            if (provisionSucceeded && !flushed) {
              reconcileActivity(releaseTarget);
            }
          }
        })();

        inflight.set(activeRecord.key, task);
        pending = task;
      }

      const outcome = await pending;
      if (!outcome?.superseded || attempt === maxSupersededRetries) {
        return outcome;
      }
    }
  }

  async function releaseIfIdle(
    record,
    {
      immediate = false,
      reason = 'idle',
      verifyEligibility = false,
      deferIfProvisioning = false,
    } = {},
  ) {
    if (!record?.key) return { released: false, reason: 'invalid' };
    const current = latestRecord(record);
    if (!current) return { released: false, reason: 'missing-record' };
    // `session` 按引用计数释放。项目作用域受管的 `always` 同样可回收——它这会儿
    // 在跑，就是因为有合格会话在用；会话走了它就该退回去。其余 `always` 保持常驻。
    const reclaimable = normalizeInjectionMode(current.injectionMode) === 'session'
      || deferredKeys.has(current.key)
      || isGovernedByScope(current) === true;
    if (!reclaimable) {
      safeMetric(() => metricsCollector?.recordRelease?.(current.key, 'always'));
      return { released: false, reason: 'always' };
    }

    const refCount = countActiveRefs(current);
    if (refCount > 0) {
      cancelIdleTimer(current.key);
      safeMetric(() => metricsCollector?.recordRelease?.(current.key, 'refcount'));
      return { released: false, refCount };
    }

    const epoch = currentEpoch(current.key);
    cancelIdleTimer(current.key);
    if (immediate) {
      // 供给还在途中时不能同时 disable；生产侧入口传 deferIfProvisioning=true 登记
      // 待释放，供给收尾后自动复查，避免最后会话退出时漏释。
      if (isProvisioningKey(current.key)) {
        if (deferIfProvisioning) {
          queuePendingProvisionRelease(current.key, reason, epoch, true);
        }
        safeMetric(() => metricsCollector?.recordRelease?.(current.key, 'inflight-skip'));
        return { released: false, reason: 'inflight' };
      }
      // 在途工具调用同样不能截断：暂缓到最后一个调用结算后由 notifyCallSettled 复查。
      return disableIfNoInFlight(current, reason, { epoch, verifyEligibility, deferIfProvisioning });
    }

    // 非 immediate（grace）入口若撞上供给在途：不能只起 idleTimer（会被供给成功时的
    // markProvisioned 清掉），必须登记待释放并在供给收尾后重排 grace。
    if (deferIfProvisioning && isProvisioningKey(current.key)) {
      queuePendingProvisionRelease(current.key, reason, epoch, false);
      safeMetric(() => metricsCollector?.recordRelease?.(current.key, 'inflight-skip'));
      return { released: false, reason: 'inflight' };
    }

    const timer = setTimeout(async () => {
      idleTimers.delete(current.key);
      if (disposed) {
        safeMetric(() => metricsCollector?.recordRelease?.(current.key, 'disposed'));
        return;
      }
      if (epoch !== currentEpoch(current.key)) return;
      const live = latestRecord(current);
      if (!live) return;
      if (isProvisioningKey(live.key)) {
        if (deferIfProvisioning) {
          queuePendingProvisionRelease(live.key, reason, epoch, false);
        }
        safeMetric(() => metricsCollector?.recordRelease?.(live.key, 'inflight-skip'));
        return;
      }
      if (normalizeInjectionMode(live.injectionMode) !== 'session'
          && !deferredKeys.has(live.key)
          && isGovernedByScope(live) !== true) {
        safeMetric(() => metricsCollector?.recordRelease?.(live.key, 'always'));
        return;
      }
      if (countActiveRefs(live) > 0) {
        safeMetric(() => metricsCollector?.recordRelease?.(live.key, 'refcount'));
        return;
      }
      try {
        await disableIfNoInFlight(live, reason, { epoch, verifyEligibility, deferIfProvisioning });
      } catch (err) {
        logger?.warn?.(`lazy-spawn idle disable "${live.key}" failed: ${err?.message ?? String(err)}`);
      }
    }, graceMs);
    timer.unref?.();
    idleTimers.set(current.key, timer);
    safeMetric(() => metricsCollector?.recordRelease?.(current.key, 'scheduled'));
    return { released: false, scheduled: true, refCount: 0 };
  }

  async function onModeChanged(record) {
    if (!record?.key || disposed) return;
    // 模式切换立刻递增代次并清旧 TTL/待释放，避免旧 timer 串台覆盖新模式。
    bumpEpoch(record.key);
    cancelIdleTimer(record.key);
    cancelIdleTtlTimer(record.key);
    pendingReleases.delete(record.key);
    pendingProvisionReleases.delete(record.key);
    syncScopeGovernance(record);
    const mode = normalizeInjectionMode(record.injectionMode);
    if (mode === 'always') {
      cancelIdleTimer(record.key);
      // 必须在 await beginExternalProvision / provision 之前就登记受管资格，
      // 否则供给等待期间最后一个会话离开时，releaseIfIdle 会因尚未入集而直接返回 always 丢弃释放。
      let provisionStartedAt = null;
      let provisionOk = false;
      await beginExternalProvision(record);
      try {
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
        markProvisioned(record, { preservePendingProvision: true });
        provisionOk = true;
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
      } finally {
        endExternalProvision(record, { flushRelease: provisionOk });
      }
    }
    idleDormantKeys.delete(record.key);
    return releaseIfIdle(record, { immediate: true, deferIfProvisioning: true });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    disposing.abort();
    calls.dispose();
    evidence.clear();
    targetFlights.clear();
    unreconciledTargetMounts.clear();
    activationHolds.clear();
    for (const timer of idleTimers.values()) clearTimeout(timer);
    idleTimers.clear();
    for (const timer of idleTtlTimers.values()) clearTimeout(timer);
    idleTtlTimers.clear();
    idleDormantKeys.clear();
    pendingReleases.clear();
    pendingProvisionReleases.clear();
    for (const entry of externalProvisions.values()) {
      entry.resolve?.();
    }
    externalProvisions.clear();
    epochs.clear();
    releaseQueues.clear();
    queuedIdleTtl.clear();
    activeDisables.clear();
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
    getCallLifecycle: calls.getCallLifecycle,
    beginCall: calls.beginCall,
    endCall: calls.endCall,
    subscribeLifecycle: calls.subscribeLifecycle,
    markReady: calls.markReady,
    configEpoch,
    provisionEpoch,
    invalidateConfig,
    noteProvision,
    runConnectionTransition,
    invalidateObservedTools,
    beginActivationHold,
    shouldProvisionAtStartup,
    ensureDormantAtStartup,
    isDormant,
    isDeferred,
    isIdleDormant,
    releasingReason,
    noteTurnActivity,
    isProvisioning,
    markActive,
    ensureProvisioned,
    releaseIfIdle,
    onModeChanged,
    touchActivity,
    suspendActivity,
    beginExternalProvision,
    endExternalProvision,
    scheduleLateProvisionDisable,
    syncScopeGovernance,
    reconcileActivity,
    notifyCallSettled,
    dispose,
  };
}
