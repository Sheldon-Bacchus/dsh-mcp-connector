/**
 * MCP 条目动态配置：通过 ctx.loader 创建/更新/停用/移除 @deepseek-ai/dsh-mcp-client 条目。
 * entryId = {entryPrefix}-{record.key}；serverName 决定工具名前缀，生命周期内不变 → 幂等。
 */

import { cliBridgeArgs } from './cli-providers.js';
import { effectiveLocalRecord } from './local-overrides.js';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const STDIO_STARTUP_GUARD = fileURLToPath(new URL('./stdio-startup-guard.js', import.meta.url));

/**
 * 桌面宿主（Electron 内嵌 DSH）的 `process.execPath` 是可执行文件本体：只有带上
 * `ELECTRON_RUN_AS_NODE` 才会作为 Node 运行 guard 脚本；CLI 宿主（node 进程）不需要。
 * 该变量只服务于 guard 自身，guard 启动真实 server 前会把它移除。
 */
function isElectronRuntime() {
  return typeof process.versions?.electron === 'string';
}

export function entryIdFor(config, record) {
  return `${config.entryPrefix}-${record.key}`;
}

/** 由连接记录 + grant 集合构造条目 headers（含鉴权头） */
export function authHeaders(record, grants) {
  const headers = { ...(record.headers ?? {}) };
  if (!record.auth) return headers;
  if (record.auth.mode === 'oauth') {
    const grant = record.auth.grantKey ? grants.get(record.auth.grantKey) : null;
    if (grant?.accessToken) headers.Authorization = `Bearer ${grant.accessToken}`;
  } else if (record.auth.mode === 'bearer') {
    if (record.auth.bearerToken) headers.Authorization = `Bearer ${record.auth.bearerToken}`;
  } else if (record.auth.mode === 'api-key') {
    if (record.auth.apiKeyHeader && record.auth.apiKeyValue !== undefined && record.auth.apiKeyValue !== '') {
      headers[record.auth.apiKeyHeader] = record.auth.apiKeyValue;
    }
  }
  return headers;
}

export function buildEntryConfig(record, grants, { failOnStartupError = false, startupRequestTimeoutMs, startupTimeoutMs } = {}) {
  record = effectiveLocalRecord(record);
  const startup = startupTimeoutMs === undefined ? {} : { startupTimeoutMs };
  if (record.transport === 'sse') {
    // Keep the user record remote/SSE; adapt only the host entry, without runtime package installation.
    return {
      transport: 'stdio', serverName: record.serverName, command: process.execPath,
      args: [fileURLToPath(new URL('./legacy-sse-bridge.js', import.meta.url))],
      env: {
        DSH_LEGACY_SSE_CONFIG: JSON.stringify({ url: record.url, headers: authHeaders(record, grants) }),
        ...(isElectronRuntime() ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      },
      cwd: process.cwd(), failOnStartupError, ...startup,
    };
  }
  if (record.transport === 'stdio') {
    const env = { ...(record.env ?? {}) };
    if (record.auth?.mode === 'oauth' && record.oauthTokenEnv) {
      const grant = record.auth.grantKey ? grants.get(record.auth.grantKey) : null;
      if (grant?.accessToken) env[record.oauthTokenEnv] = `Bearer ${grant.accessToken}`;
    }
    const guarded = startupRequestTimeoutMs !== undefined;
    if (guarded && (!Number.isSafeInteger(startupRequestTimeoutMs) || startupRequestTimeoutMs < 100 || startupRequestTimeoutMs > 2_147_483_647)) {
      throw new RangeError('stdio startup request timeout must be an integer between 100 and 2147483647 ms');
    }
    const args = cliBridgeArgs(record);
    return {
      transport: 'stdio',
      serverName: record.serverName,
      command: guarded ? process.execPath : record.command,
      args: guarded ? [STDIO_STARTUP_GUARD, '--timeout-ms', String(startupRequestTimeoutMs), '--', record.command, ...args] : args,
      env: guarded && isElectronRuntime() ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env,
      cwd: record.cwd || process.cwd(),
      failOnStartupError, ...startup,
    };
  }
  return {
    transport: 'streamable-http',
    serverName: record.serverName,
    url: record.url,
    headers: authHeaders(record, grants),
    failOnStartupError, ...startup,
  };
}

function hasEntry(ctx, id) {
  try {
    ctx.loader.resolve(id);
    return true;
  } catch {
    return false;
  }
}

/** 创建或更新一条 mcp-client 条目（幂等；serverName 不变则工具名不变） */
export async function provision(ctx, config, record, grants, options = {}) {
  const { fresh = false } = options;
  const id = entryIdFor(config, record);
  const entryConfig = buildEntryConfig(record, grants, options);
  const disabled = record.enabled === false;
  const existing = hasEntry(ctx, id) ? ctx.loader.resolve(id) : null;
  const previous = existing?.options?.config ?? {};
  const previousDisabled = existing?.disabled;
  const nextConfig = previous.transport && previous.transport !== entryConfig.transport
    ? entryConfig
    : { ...previous, ...entryConfig };
  if (options.startupTimeoutMs === undefined) delete nextConfig.startupTimeoutMs;
  try {
    if (existing) {
      // Loader skips the remount for equal options, so an unproven live
      // definition needs a real disable/enable on the same entry in that case.
      if (fresh && !previousDisabled && isDeepStrictEqual(previous, nextConfig)) {
        await ctx.loader.update(id, { disabled: true });
      }
      await ctx.loader.update(id, { config: nextConfig, disabled });
    } else {
      await ctx.loader.create({ id, name: '@deepseek-ai/dsh-mcp-client', config: entryConfig, disabled });
    }
    if (fresh) {
      const entry = ctx.loader.resolve(id);
      if (entry.fiber) await entry.fiber.await();
      else if ('fiber' in entry) throw new Error('MCP loader entry has no active fiber');
    }
    return id;
  } catch (error) {
    if (fresh && hasEntry(ctx, id)) {
      if (existing) await ctx.loader.update(id, { config: previous, disabled: previousDisabled });
      else await remove(ctx, config, record);
    }
    throw error;
  }
}

/** 停用（保留记录，可重新启用） */
export async function disable(ctx, config, record) {
  const id = entryIdFor(config, record);
  if (hasEntry(ctx, id)) await ctx.loader.update(id, { disabled: true });
  return id;
}

/** 移除条目 */
export async function remove(ctx, config, record) {
  const id = entryIdFor(config, record);
  if (hasEntry(ctx, id)) {
    // Loader unregisters the entry before launching disposal, and does not
    // return its promise. Join the idempotent disposer before reusing the key.
    const fiber = ctx.loader.resolve(id).fiber;
    await ctx.loader.remove(id);
    if (fiber) await fiber.dispose();
  }
  return id;
}

/** 按 serverName 判重（幂等 upsert 用） */
export function dedupeByServerName(records) {
  const seen = new Map();
  for (const record of records) {
    if (seen.has(record.serverName)) continue;
    seen.set(record.serverName, record);
  }
  return [...seen.values()];
}
