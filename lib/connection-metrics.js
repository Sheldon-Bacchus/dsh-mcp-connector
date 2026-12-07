/**
 * 每条 MCP 连接的运行账本（指标采集模块）。
 *
 * 目的：在引入空闲回收 TTL 之前，先真实量测各连接的调用间隔、并发在途数、
 * 冷启动耗时（loader 完成与实际 ready 两阶段 P50 / P95）、供给失败次数与释放/未释放原因。
 *
 * 约束：
 * - 零新增依赖；仅使用 Node 内置模块。
 * - 观测不能把主流程搞崩：所有公开方法内部防御非法输入与异常，永不抛出。
 * - 默认只驻留内存（每连接最近 N=200 条定长循环缓冲，无 shift 开销）；仅在退出或显式 flush 时原子落盘。
 */

import * as nodeFs from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { performance } from 'node:perf_hooks';

export const DEFAULT_RING_SIZE = 200;
export const DEFAULT_STALE_THRESHOLD_MS = 600_000;

export function resolveDefaultMetricsPath() {
  const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
  return join(resolve(dshHome), 'storages', 'mcp_connector_metrics.json');
}

/**
 * 固定容量循环数组（写指针 + 计数），O(1) 写入，避免 Array.shift 搬移元素。
 */
function createRingBuffer(capacity) {
  const buf = new Array(capacity);
  let head = 0;
  let count = 0;

  return {
    push(value) {
      buf[head] = value;
      head = (head + 1) % capacity;
      if (count < capacity) count += 1;
    },
    toArray() {
      if (count === 0) return [];
      const out = new Array(count);
      const start = count < capacity ? 0 : head;
      for (let i = 0; i < count; i += 1) {
        out[i] = buf[(start + i) % capacity];
      }
      return out;
    },
    clear() {
      head = 0;
      count = 0;
      buf.fill(undefined);
    },
    get length() {
      return count;
    },
  };
}

/**
 * 最近秩（nearest-rank）分位数计算。
 * 空样本返回 null，避免用 0 误导冷启动耗时。
 */
function percentile(ringOrValues, p) {
  const values = Array.isArray(ringOrValues) ? ringOrValues : ringOrValues?.toArray?.();
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

export function createConnectionMetrics({
  maxSamples = DEFAULT_RING_SIZE,
  staleThresholdMs = DEFAULT_STALE_THRESHOLD_MS,
  now,
  getPendingInfo,
  fsOps,
} = {}) {
  const ringSize = Number.isInteger(maxSamples) && maxSamples > 0 ? maxSamples : DEFAULT_RING_SIZE;
  const staleMs = Number.isFinite(Number(staleThresholdMs)) && Number(staleThresholdMs) > 0
    ? Number(staleThresholdMs)
    : DEFAULT_STALE_THRESHOLD_MS;
  const hasCustomClock = typeof now === 'function';
  const wallOrigin = Date.now();
  const monoOrigin = hasCustomClock ? 0 : performance.now();
  const fs = {
    mkdirSync: fsOps?.mkdirSync ?? nodeFs.mkdirSync,
    openSync: fsOps?.openSync ?? nodeFs.openSync,
    writeSync: fsOps?.writeSync ?? nodeFs.writeSync,
    fsyncSync: fsOps?.fsyncSync ?? nodeFs.fsyncSync,
    closeSync: fsOps?.closeSync ?? nodeFs.closeSync,
    renameSync: fsOps?.renameSync ?? nodeFs.renameSync,
    unlinkSync: fsOps?.unlinkSync ?? nodeFs.unlinkSync,
  };

  const records = new Map();
  let sealed = false;
  let tmpSeq = 0;

  /** 单次采样只读一次单调时钟（未注入测试时钟时默认使用 performance.now()）。 */
  function readMonoNow() {
    if (hasCustomClock) {
      try {
        const value = Number(now());
        if (Number.isFinite(value) && value >= 0) return value;
      } catch {
        // 忽略非法测试时钟返回值，回退到单调时钟。
      }
    }
    return performance.now();
  }

  /** 由同一次单调时钟读数换算墙钟时间，避免二次读表。 */
  function monoToWall(monoTs) {
    if (hasCustomClock) return monoTs;
    return Math.round(wallOrigin + (monoTs - monoOrigin));
  }

  function ensureEntry(key) {
    if (typeof key !== 'string' || !key) return null;
    let entry = records.get(key);
    if (!entry) {
      entry = {
        lastUsedAt: null,
        lastCallAnchorMono: null,
        callCount: 0,
        intervalsMs: createRingBuffer(ringSize),
        provisionCount: 0,
        provisionFailures: 0,
        coldStartSamplesMs: createRingBuffer(ringSize),
        loaderSamplesMs: createRingBuffer(ringSize),
        inFlight: 0,
        // Map<monoTs, count>：按插入时间顺序记录在途调用的起算点，O(1) 获取最老在途年龄。
        activeStarts: new Map(),
        lastCallOk: null,
        lastCallDurationMs: null,
        lastReleaseReason: null,
      };
      records.set(key, entry);
    }
    return entry;
  }

  function decrementActiveStart(entry, startedAtMono) {
    if (entry.activeStarts.size === 0) return;
    const targetKey = (Number.isFinite(startedAtMono) && entry.activeStarts.has(startedAtMono))
      ? startedAtMono
      : entry.activeStarts.keys().next().value;
    const count = entry.activeStarts.get(targetKey) ?? 0;
    if (count <= 1) {
      entry.activeStarts.delete(targetKey);
    } else {
      entry.activeStarts.set(targetKey, count - 1);
    }
  }

  /**
   * 记录一次真实工具调用开始：累加在途计数并计算与上一次调用的间隔。
   * 返回本次采样读到的单调时钟戳（ms），供配对结算复用，避免重复读表。
   */
  function recordCallStart(key) {
    if (sealed) return null;
    try {
      const entry = ensureEntry(key);
      if (!entry) return null;
      const monoTs = readMonoNow();
      if (entry.lastCallAnchorMono !== null) {
        entry.intervalsMs.push(Math.max(0, monoTs - entry.lastCallAnchorMono));
      }
      entry.lastCallAnchorMono = monoTs;
      entry.lastUsedAt = monoToWall(monoTs);
      entry.inFlight += 1;
      entry.activeStarts.set(monoTs, (entry.activeStarts.get(monoTs) ?? 0) + 1);
      return monoTs;
    } catch {
      return null;
    }
  }

  /**
   * 结算一次真实工具调用（通常在 tools/execute 的 finally 中调用）：
   * 在途计数减 1（永不为负）、累加 callCount，并按单调时钟结算耗时。
   * 返回本次读到的单调时钟戳（ms）。
   */
  function recordCallEnd(key, { ok, durationMs, startedAtMono } = {}) {
    if (sealed) return null;
    try {
      const entry = ensureEntry(key);
      if (!entry) return null;
      const monoTs = readMonoNow();
      entry.callCount += 1;
      if (entry.inFlight > 0) {
        entry.inFlight -= 1;
        decrementActiveStart(entry, startedAtMono);
      } else {
        if (entry.lastCallAnchorMono !== null) {
          entry.intervalsMs.push(Math.max(0, monoTs - entry.lastCallAnchorMono));
        }
        entry.lastCallAnchorMono = monoTs;
      }
      entry.lastUsedAt = monoToWall(monoTs);
      if (typeof ok === 'boolean') entry.lastCallOk = ok;
      const resolvedDuration = Number.isFinite(Number(durationMs)) && Number(durationMs) >= 0
        ? Number(durationMs)
        : (Number.isFinite(startedAtMono) ? Math.max(0, monoTs - startedAtMono) : null);
      if (resolvedDuration !== null) entry.lastCallDurationMs = resolvedDuration;
      return monoTs;
    } catch {
      return null;
    }
  }

  /**
   * 仅补记观察数据（tools/result 终态与耗时）：绝不减在途、绝不重复累加 callCount。
   */
  function recordCallResult(key, { ok, durationMs, startedAtMono } = {}) {
    if (sealed) return;
    try {
      const entry = ensureEntry(key);
      if (!entry) return;
      const monoTs = readMonoNow();
      entry.lastUsedAt = monoToWall(monoTs);
      if (typeof ok === 'boolean') entry.lastCallOk = ok;
      const resolvedDuration = Number.isFinite(Number(durationMs)) && Number(durationMs) >= 0
        ? Number(durationMs)
        : (Number.isFinite(startedAtMono) ? Math.max(0, monoTs - startedAtMono) : null);
      if (resolvedDuration !== null) entry.lastCallDurationMs = resolvedDuration;
    } catch {
      // 埋点零成本：吞掉任何内部异常。
    }
  }

  /**
   * 记录连接供给第一阶段：Host loader 完成耗时（此时 MCP 未必就绪）。
   * 不增加 provisionCount，终态计数由 recordProvision 统一落一笔。
   */
  function recordProvisionLoader(key, { ok = true, durationMs, reason: _reason } = {}) {
    if (sealed) return;
    try {
      const entry = ensureEntry(key);
      if (!entry || ok === false) return;
      const ms = Number(durationMs);
      if (Number.isFinite(ms) && ms >= 0) {
        entry.loaderSamplesMs.push(ms);
      }
    } catch {
      // 埋点零成本：吞掉任何内部异常。
    }
  }

  /**
   * 记录一次连接供给的终态结果（MCP 实际就绪耗时与失败计数）。
   * 同一次供给只允许落一个终态样本。
   */
  function recordProvision(key, { ok = true, durationMs, loaderDurationMs, reason: _reason } = {}) {
    if (sealed) return;
    try {
      const entry = ensureEntry(key);
      if (!entry) return;
      entry.provisionCount += 1;
      if (ok === false) {
        entry.provisionFailures += 1;
        return;
      }
      const ms = Number(durationMs);
      if (Number.isFinite(ms) && ms >= 0) {
        entry.coldStartSamplesMs.push(ms);
      }
      const loaderMs = Number(loaderDurationMs);
      if (Number.isFinite(loaderMs) && loaderMs >= 0) {
        entry.loaderSamplesMs.push(loaderMs);
      }
    } catch {
      // 埋点零成本：吞掉任何内部异常。
    }
  }

  /**
   * 记录一次释放决策或未释放原因（用于定位为何未回收）。
   */
  function recordRelease(key, reason) {
    if (sealed) return;
    try {
      const entry = ensureEntry(key);
      if (!entry) return;
      if (typeof reason === 'string' && reason) {
        entry.lastReleaseReason = reason;
      }
    } catch {
      // 埋点零成本：吞掉任何内部异常。
    }
  }

  /**
   * O(1) 读取一条连接当前的在途工具调用数（只读、不分配、绝不清账）。
   * 空闲回收的生命周期判断走这里，而不是每次重算整张 `snapshot()`。
   */
  function getInFlightCount(key) {
    if (sealed) return 0;
    if (typeof key !== 'string' || !key) return 0;
    try {
      const entry = records.get(key);
      if (!entry) return 0;
      const value = Number(entry.inFlight);
      return Number.isFinite(value) && value > 0 ? value : 0;
    } catch {
      return 0;
    }
  }

  /** 生成所有已观测连接的指标只读快照。 */
  function snapshot() {
    const out = {};
    const nowMono = readMonoNow();
    let pendingInfo = null;
    if (typeof getPendingInfo === 'function') {
      try {
        const info = getPendingInfo(nowMono);
        if (info && typeof info === 'object') {
          pendingInfo = {
            size: Number.isFinite(info.size) ? Math.max(0, info.size) : 0,
            oldestAgeMs: Number.isFinite(info.oldestAgeMs) ? Math.max(0, info.oldestAgeMs) : null,
          };
        }
      } catch {
        pendingInfo = null;
      }
    }
    for (const [key, entry] of records) {
      const oldestStart = entry.activeStarts.size > 0
        ? entry.activeStarts.keys().next().value
        : null;
      const activeAgeMs = oldestStart !== null ? Math.max(0, nowMono - oldestStart) : null;
      const stale = entry.inFlight > 0 && activeAgeMs !== null && activeAgeMs >= staleMs;
      out[key] = {
        lastUsedAt: entry.lastUsedAt,
        callCount: entry.callCount,
        intervalsMs: entry.intervalsMs.toArray(),
        provisionCount: entry.provisionCount,
        provisionFailures: entry.provisionFailures,
        coldStartP50Ms: percentile(entry.coldStartSamplesMs, 50),
        coldStartP95Ms: percentile(entry.coldStartSamplesMs, 95),
        loaderP50Ms: percentile(entry.loaderSamplesMs, 50),
        loaderP95Ms: percentile(entry.loaderSamplesMs, 95),
        inFlight: entry.inFlight,
        stale,
        pendingToolCalls: pendingInfo ?? {
          size: entry.inFlight,
          oldestAgeMs: activeAgeMs,
        },
        lastCallOk: entry.lastCallOk,
        lastCallDurationMs: entry.lastCallDurationMs,
        lastReleaseReason: entry.lastReleaseReason,
      };
    }
    return out;
  }

  /** 清空内存指标，供测试隔离使用。 */
  function reset() {
    sealed = false;
    records.clear();
  }

  /** 卸载封口：防止旧回调在 dispose 之后继续写指标或写盘。 */
  function seal() {
    sealed = true;
  }

  /**
   * 显式或退出时把当前账本快照原子落盘到 JSON 文件：
   * 同目录唯一临时文件 → fsync → rename 原子替换。失败时清理临时文件并保留旧文件完整有效。
   */
  function flush(filePath = resolveDefaultMetricsPath()) {
    if (sealed) return false;
    if (typeof filePath !== 'string' || !filePath.trim()) return false;
    let tmpPath = null;
    let fd = null;
    try {
      const target = resolve(filePath.trim());
      const dir = dirname(target);
      fs.mkdirSync(dir, { recursive: true });
      const monoTs = readMonoNow();
      const payload = {
        flushedAt: new Date(monoToWall(monoTs)).toISOString(),
        connections: snapshot(),
      };
      const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      tmpSeq += 1;
      tmpPath = join(dir, `.${basename(target)}.${process.pid}.${tmpSeq}.${Math.random().toString(36).slice(2, 8)}.tmp`);
      fd = fs.openSync(tmpPath, 'wx', 0o600);
      let offset = 0;
      while (offset < bytes.length) {
        const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
        if (written <= 0) throw new Error('short write');
        offset += written;
      }
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmpPath, target);
      tmpPath = null;
      return true;
    } catch {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
      if (tmpPath !== null) {
        try { fs.unlinkSync(tmpPath); } catch {}
      }
      return false;
    }
  }

  return {
    monotonicNow: readMonoNow,
    recordCallStart,
    recordCallEnd,
    recordCallResult,
    recordProvisionLoader,
    recordProvision,
    recordRelease,
    getInFlightCount,
    snapshot,
    reset,
    seal,
    flush,
  };
}

// 兼容既有直接导入单测的默认实例；插件与 lazy-spawn 主路径一律使用随实例注入的 collector。
export const metrics = createConnectionMetrics();

export function recordCallStart(key) {
  return metrics.recordCallStart(key);
}

export function recordCallEnd(key, details) {
  return metrics.recordCallEnd(key, details);
}

export function recordCallResult(key, details) {
  return metrics.recordCallResult(key, details);
}

export function recordProvisionLoader(key, details) {
  return metrics.recordProvisionLoader(key, details);
}

export function recordProvision(key, details) {
  return metrics.recordProvision(key, details);
}

export function recordRelease(key, reason) {
  return metrics.recordRelease(key, reason);
}

export function getInFlightCount(key) {
  return metrics.getInFlightCount(key);
}

export function snapshot() {
  return metrics.snapshot();
}

export function reset() {
  return metrics.reset();
}

export function flush(filePath) {
  return metrics.flush(filePath);
}
