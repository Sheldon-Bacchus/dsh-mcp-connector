/**
 * Lazy-spawn lifecycle controller for `injectionMode === 'session'` MCP connections.
 *
 * - Skips spawning `session` connections at startup (and disables stale enabled loader entries).
 * - Deduplicates concurrent on-demand `provision()` calls per connection key (single-flight).
 * - Polls `readHostToolNames(ctx.tools)` for `mcp__<serverName>__*` availability up to timeout.
 * - Releases idle `session` connections via `disable()` after `idleGraceMs` when cross-session
 *   `refCount === 0`, avoiding premature teardown when multiple agents share a connection.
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
  onProvisioned,
  onDormant,
  verifyZeroToolReady,
  metrics: metricsCollector = null,
  requestTimeoutMs = 15000,
  idleGraceMs = 3000,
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
    if (eligible) return true;
    logger?.info?.(`lazy-spawn defer "${record?.key}" at startup: no live session resolves to its workspace`);
    return false;
  }

  async function ensureDormantAtStartup(record) {
    if (!record?.key) return;
    dormantKeys.add(record.key);
    cancelIdleTimer(record.key);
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
    cancelIdleTimer(record.key);
    dormantKeys.delete(record.key);
  }

  // 注：lazy-spawn 只管进程供给/回收，没有工具调用钩子；真实调用的 recordCallStart /
  // recordCallEnd 挂载在 lib/index.js 的 Host 事件层（tools/execute 与 tools/result）。
  async function ensureProvisioned(record, { timeoutMs, reason = 'on-demand' } = {}) {
    if (disposed) throw new Error('Lazy spawn controller is disposed');
    if (!record?.key || !record?.serverName) throw new Error('Invalid MCP connection record');

    const wasDormant = dormantKeys.has(record.key);
    const existingCount = countServerTools(record.serverName);
    if (existingCount > 0) {
      cancelIdleTimer(record.key);
      dormantKeys.delete(record.key);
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
            dormantKeys.delete(record.key);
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
              dormantKeys.delete(record.key);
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
      await disable?.(record);
      dormantKeys.add(record.key);
      if (normalizeInjectionMode(record.injectionMode) !== 'session') deferredKeys.add(record.key);
      safeMetric(() => metricsCollector?.recordRelease?.(record.key, reason));
      await notifyDormant(record);
      return { released: true, refCount: 0 };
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
        await disable?.(record);
        dormantKeys.add(record.key);
        if (normalizeInjectionMode(record.injectionMode) !== 'session') deferredKeys.add(record.key);
        safeMetric(() => metricsCollector?.recordRelease?.(record.key, reason));
        await notifyDormant(record);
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
      dormantKeys.delete(record.key);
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
    return releaseIfIdle(record, { immediate: true });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const timer of idleTimers.values()) clearTimeout(timer);
    idleTimers.clear();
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
    markActive,
    ensureProvisioned,
    releaseIfIdle,
    onModeChanged,
    dispose,
  };
}
