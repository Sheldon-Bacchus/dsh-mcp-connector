/**
 * Host `/mcp` slash command + sanitized `/mcp-connector/slash-catalog` endpoint.
 * Delegates all activation, workspace, and governance checks to `sessionInjection`.
 */
import { DEFAULT_DOMAIN_GROUPS } from './domain-groups.js';
import { readHostToolNames } from './host-tool-names.js';
import { DEFAULT_SESSION_TOOL_TTL_MINUTES, normalizeInjectionMode } from './session-injection.js';
import { isSubagent } from './session-tool-grants.js';

export const MCP_DOMAIN_GROUPS = DEFAULT_DOMAIN_GROUPS;

export function expandTargets(input, groups = MCP_DOMAIN_GROUPS) {
  const tokens = Array.isArray(input) ? input : String(input ?? '').trim().split(/[\s,，]+/).filter(Boolean);
  const groupMap = new Map(
    (Array.isArray(groups) ? groups : []).map((g) => [String(g.alias ?? '').toLowerCase(), Array.isArray(g.servers) ? g.servers : []]),
  );
  const out = [];
  const seen = new Set();
  for (const raw of tokens) {
    const token = String(raw ?? '').trim();
    if (!token) continue;
    for (const item of groupMap.get(token.toLowerCase()) ?? [token]) {
      if (!seen.has(item)) { seen.add(item); out.push(item); }
    }
  }
  return out;
}

function toolsByConnection(records, observedNames, isToolAllowed) {
  const map = new Map();
  for (const name of observedNames) {
    if (typeof name !== 'string' || !name.startsWith('mcp__')) continue;
    const record = records.filter((r) => name.startsWith(`mcp__${r.serverName}__`)).sort((a, b) => b.serverName.length - a.serverName.length)[0];
    if (!record || !isToolAllowed(name, record)) continue;
    if (!map.has(record.key)) map.set(record.key, []);
    map.get(record.key).push(name);
  }
  return map;
}

function countActiveByKey(st) {
  const counts = new Map();
  for (const item of st?.active ?? []) counts.set(item.connectionKey, (counts.get(item.connectionKey) ?? 0) + 1);
  return counts;
}

function writeJson(res, status, value) {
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

/** Register Host `/mcp` command and owner-authenticated `/mcp-connector/slash-catalog`. */
export function registerSlashMcp(ctx, {
  getRecords,
  sessionInjection,
  sessionToolGrants,
  getDomainGroups,
  getServerScope,
  workspaceIdForAgent,
  isToolAlwaysOn = () => false,
  isRecordVisible = () => true,
  isToolAllowed = () => true,
  getToolName,
  getCachedTools,
  findAgent,
  ensureProvisioned,
  releaseIfIdle,
  isDormant,
  releasingReason,
  noteTurnActivity,
  logger,
} = {}) {
  if (typeof ctx?.inject !== 'function' || !sessionInjection) return;
  let agentsService = null;
  try {
    ctx.inject(['agents'], (aCtx) => aCtx.effect(() => {
      agentsService = aCtx.agents;
      return () => { if (agentsService === aCtx.agents) agentsService = null; };
    }, 'mcp-connector.slash-agents'));
  } catch {}

  const resolveDomainGroups = () => {
    if (typeof getDomainGroups === 'function') {
      const dynamicGroups = getDomainGroups();
      if (Array.isArray(dynamicGroups)) return dynamicGroups;
    }
    return MCP_DOMAIN_GROUPS;
  };

  const safeObserved = () => {
    try { return readHostToolNames(ctx.tools); }
    catch (err) { logger?.warn?.(`slash-mcp read tools failed: ${err.message}`); return null; }
  };

  const resolveAgent = (sessionId) => {
    if (!sessionId) return null;
    if (typeof findAgent === 'function') return findAgent(sessionId) ?? null;
    const byGet = agentsService?.get?.(sessionId);
    if (byGet && !isSubagent(byGet)) return byGet;
    const list = agentsService?.list?.() ?? [];
    return list.find((a) => a.id === sessionId)
      ?? list.find((a) => !isSubagent(a) && a.session?.id === sessionId)
      ?? null;
  };

  const resolveToolName = (publicName, record) => {
    if (typeof getToolName === 'function') {
      const resolved = getToolName(publicName, record);
      if (typeof resolved === 'string' && resolved) return resolved;
    }
    const prefix = record?.serverName ? `mcp__${record.serverName}__` : '';
    return prefix && publicName.startsWith(prefix) ? publicName.slice(prefix.length) : publicName;
  };

  ctx.inject(['commands'], (scope) => scope.effect(() => scope.commands.register({
    name: 'mcp',
    description: '查看、激活或撤销当前会话 MCP 工具。用法：/mcp | /mcp <server|@领域...> | /mcp drop [server...]',
    input: { hint: '[<server|@领域...>|drop [server...]]' },
    handler: async ({ rawInput, agent }) => {
      if (!agent) return { kind: 'error', text: '缺少当前会话 Agent 上下文，无法执行 /mcp' };
      const cleanedInput = String(rawInput ?? '').trim().replace(/^\/mcp(?=\s|$)/i, '').trim();
      const tokens = cleanedInput.split(/[\s,，]+/).filter(Boolean);
      const records = [...(getRecords?.() ?? [])];
      const domainGroups = resolveDomainGroups();

      if (tokens.length === 0) {
        let st;
        try { st = sessionInjection.status(agent); }
        catch (err) { return { kind: 'error', text: `读取会话 MCP 状态失败：${err.message}` }; }
        const toolMap = toolsByConnection(records, safeObserved() ?? [], isToolAllowed);
        const activeByKey = countActiveByKey(st);
        const enabled = records.filter((r) => r.enabled !== false && isRecordVisible(r, agent));
        const lines = enabled.map((r) => {
          const mode = normalizeInjectionMode(r.injectionMode);
          const allowedTools = toolMap.get(r.key) ?? [];
          const total = allowedTools.length;
          const ttlActiveSet = new Set(
            (st?.active ?? []).filter((item) => item?.connectionKey === r.key).map((item) => item.publicName),
          );
          const grantedSet = sessionToolGrants?.grantedSetForAgent?.(agent) ?? new Set();
          let active = activeByKey.get(r.key) ?? 0;
          if (mode === 'session' && total > 0) {
            const activeNames = new Set(ttlActiveSet);
            for (const name of allowedTools) {
              if (grantedSet.has(name) || isToolAlwaysOn(name, r)) activeNames.add(name);
            }
            active = activeNames.size;
          }
          const tag = mode !== 'session'
            ? (isDormant?.(r) ? '[自动注入·休眠]' : '[自动注入]')
            : active > 0
              ? `[会话·已开 ${active}/${total}]`
              : isDormant?.(r)
                ? '[会话·休眠]'
                : '[会话·未开]';
          return `  ${tag} ${r.serverName}${r.name && r.name !== r.serverName ? ` (${r.name})` : ''}`;
        });
        return {
          kind: 'success',
          text: [
            `领域组（${domainGroups.length}）：`,
            ...domainGroups.map((g) => `  ${g.alias}（${g.label}）：${g.servers.join(', ')}`),
            `已启用连接（${enabled.length}）：`,
            ...(lines.length ? lines : ['  （暂无已启用连接）']),
          ].join('\n'),
        };
      }

      const releaseRecords = async (list) => {
        if (typeof releaseIfIdle !== 'function' || list.length === 0) return;
        await Promise.allSettled(list.map((r) => Promise.resolve().then(() => releaseIfIdle(r))));
      };

      // /mcp drop 同时覆盖两种“会话级激活”：session-injection 的 /mcp 激活与
      // 单工具持久授权。connectionKeys 为 null 表示当前会话全部连接。
      const revokeSingleToolGrants = async (connectionKeys) => {
        if (typeof sessionToolGrants?.revokeGrantsForSession !== 'function') return [];
        const res = await sessionToolGrants.revokeGrantsForSession(
          agent,
          connectionKeys ? { connectionKeys } : {},
        );
        return Array.isArray(res?.revoked) ? res.revoked : [];
      };

      if (tokens[0].toLowerCase() === 'drop') {
        const dropTokens = tokens.slice(1);
        if (dropTokens.length === 0) {
          try {
            const prevStatus = sessionInjection.status(agent);
            const prevKeys = new Set((prevStatus?.active ?? []).map((item) => item.connectionKey));
            const res = sessionInjection.deactivate(agent, { expectedRevision: prevStatus.revision });
            if (res.changed) {
              const affected = records.filter((r) => prevKeys.has(r.key) && normalizeInjectionMode(r.injectionMode) === 'session');
              await releaseRecords(affected);
            }
            let revokedGrants = [];
            try { revokedGrants = await revokeSingleToolGrants(null); }
            catch (err) { return { kind: 'error', text: `撤销单工具授权失败：${err.message}` }; }
            const left = Number(res.activeCount) || 0;
            if (!res.changed && revokedGrants.length === 0) {
              return { kind: 'success', text: '当前会话没有已激活的 MCP 工具或单工具授权' };
            }
            const deactivatedTools = res.changed ? Math.max(0, (Number(prevStatus?.activeCount) || 0) - left) : 0;
            // P1-11：/mcp drop 只覆盖“会话级激活”和单工具授权。自动注入（always）
            // 连接与 tool_injection_overrides 的常驻工具是独立机制，必须如实说明未受影响。
            const observedNow = safeObserved() ?? [];
            const retainedToolMap = toolsByConnection(records, observedNow, isToolAllowed);
            const retainedAlways = records.filter((r) => r.enabled !== false
              && isRecordVisible(r, agent)
              && normalizeInjectionMode(r.injectionMode) === 'always');
            const retainedOverrides = [];
            for (const r of records) {
              if (r.enabled === false || !isRecordVisible(r, agent)) continue;
              for (const name of retainedToolMap.get(r.key) ?? []) {
                if (isToolAlwaysOn(name, r)) retainedOverrides.push(name);
              }
            }
            const parts = [
              res.changed
                ? `已撤销当前会话的 MCP 会话激活（剩余 ${left} 个工具）`
                : '当前会话没有 /mcp 会话激活（已保留其他会话状态）',
              `本次撤销：会话激活 ${deactivatedTools} 个工具；单工具授权 ${revokedGrants.length} 个`,
            ];
            const retained = [];
            if (retainedAlways.length > 0) retained.push(`${retainedAlways.length} 个自动注入（always）连接`);
            if (retainedOverrides.length > 0) retained.push(`${retainedOverrides.length} 个常驻覆写工具（tool_injection_overrides）`);
            if (retained.length > 0) parts.push(`未受影响：${retained.join('、')}（/mcp drop 不撤销自动注入与工具覆写）`);
            return { kind: 'success', text: parts.join('｜') };
          } catch (err) { return { kind: 'error', text: `撤销失败：${err.message}` }; }
        }
        const dropped = [], notActive = [], autoKept = [], failed = [], droppedRecords = [], revokedGrants = [];
        for (const target of expandTargets(dropTokens, domainGroups)) {
          try {
            const record = records.find((r) => r.serverName === target);
            if (!record) { failed.push(`${target}(未找到连接)`); continue; }
            const res = sessionInjection.deactivate(agent, { expectedRevision: sessionInjection.status(agent).revision, connectionKey: record.key });
            let grantCount = 0;
            try {
              const revoked = await revokeSingleToolGrants([record.key]);
              grantCount = revoked.length;
              for (const item of revoked) revokedGrants.push(`${record.serverName}:${item.publicName}`);
            } catch (err) {
              failed.push(`${target}(撤销单工具授权失败: ${err?.message ?? String(err)})`);
              continue;
            }
            if (res.changed) {
              dropped.push(record.serverName);
              if (normalizeInjectionMode(record.injectionMode) === 'session') droppedRecords.push(record);
            } else if (grantCount === 0) {
              if (normalizeInjectionMode(record.injectionMode) === 'always') autoKept.push(record.serverName);
              else notActive.push(record.serverName);
            }
          } catch (err) { failed.push(`${target}(${err?.message ?? String(err)})`); }
        }
        await releaseRecords(droppedRecords);
        let left = 0;
        try { left = sessionInjection.status(agent).activeCount; } catch {}
        const parts = [
          dropped.length && `已撤销当前会话 MCP 激活：${dropped.join('、')}（剩余 ${left} 个工具）`,
          revokedGrants.length && `已撤销单工具授权：${revokedGrants.join('、')}（${revokedGrants.length} 个）`,
          autoKept.length && `自动注入（always）不受 /mcp drop 影响：${autoKept.join('、')}`,
          notActive.length && `未激活跳过：${notActive.join('、')}`,
          failed.length && `失败：${failed.join('、')}`,
        ].filter(Boolean);
        return { kind: dropped.length === 0 && revokedGrants.length === 0 && failed.length > 0 ? 'error' : 'success', text: parts.join('｜') || '无操作' };
      }

      let observed;
      try { observed = readHostToolNames(ctx.tools); }
      catch (err) { return { kind: 'error', text: `读取宿主工具失败：${err.message}` }; }
      let toolMap = toolsByConnection(records, observed, isToolAllowed);
      const targets = expandTargets(tokens, domainGroups);

      const toProvision = [];
      // 休眠的 `always` 连接：/mcp <server> 是用户显式唤醒入口（空闲 TTL 回收后）。
      const toWake = [];
      const seenKeys = new Set();
      for (const target of targets) {
        const record = records.find((r) => r.serverName === target);
        if (!record || record.enabled === false || !isRecordVisible(record, agent)) continue;
        if (seenKeys.has(record.key)) continue;
        if (normalizeInjectionMode(record.injectionMode) === 'session') {
          if (((toolMap.get(record.key) ?? []).length === 0 || Boolean(releasingReason?.(record)))
              && typeof ensureProvisioned === 'function') {
            seenKeys.add(record.key);
            toProvision.push(record);
          }
          continue;
        }
        if (typeof ensureProvisioned === 'function' && (isDormant?.(record) || Boolean(releasingReason?.(record)))) {
          seenKeys.add(record.key);
          toWake.push(record);
        } else {
          noteTurnActivity?.(record);
        }
      }
      const provisionErrors = new Map();
      const provisionResults = new Map();
      if (toProvision.length > 0 || toWake.length > 0) {
        await Promise.allSettled([...toProvision, ...toWake].map(async (record) => {
          try {
            let res = await ensureProvisioned(record);
            for (let attempt = 0; attempt < 3 && res?.superseded; attempt += 1) {
              res = await ensureProvisioned(record);
            }
            if (res && typeof res === 'object') provisionResults.set(record.key, res);
          }
          catch (err) { provisionErrors.set(record.key, err?.message ?? String(err)); }
        }));
        try {
          observed = readHostToolNames(ctx.tools);
          toolMap = toolsByConnection(records, observed, isToolAllowed);
        } catch (err) { return { kind: 'error', text: `读取宿主工具失败：${err.message}` }; }
      }

      const activated = [], readyNoTools = [], woken = [], alwaysManaged = [], outOfScope = [], disabledTargets = [], notFound = [], failed = [];
      for (const target of targets) {
        try {
          const record = records.find((r) => r.serverName === target);
          if (!record) { notFound.push(target); continue; }
          if (record.enabled === false) { disabledTargets.push(record.serverName); continue; }
          if (!isRecordVisible(record, agent)) { outOfScope.push(record.serverName); continue; }
          if (normalizeInjectionMode(record.injectionMode) !== 'session') {
            if (provisionErrors.has(record.key)) { failed.push(`${target}(唤醒失败: ${provisionErrors.get(record.key)})`); continue; }
            const wakeRes = provisionResults.get(record.key);
            if (wakeRes?.provisioned || (wakeRes && (toolMap.get(record.key) ?? []).length > 0)) {
              woken.push(record.serverName);
              continue;
            }
            if (wakeRes?.superseded) {
              failed.push(`${target}(唤醒被并发重配抢占，请稍后重试)`);
              continue;
            }
            if (wakeRes?.skipped) {
              failed.push(`${target}(连接已停用或已离开可见工作区)`);
              continue;
            }
            alwaysManaged.push(record.serverName);
            continue;
          }
          if (provisionErrors.has(record.key)) { failed.push(`${target}(拉起失败: ${provisionErrors.get(record.key)})`); continue; }
          const publicNames = toolMap.get(record.key) ?? [];
          if (publicNames.length === 0) {
            const provRes = provisionResults.get(record.key);
            if (provRes?.initialized && provRes.toolCount === 0) {
              readyNoTools.push(`${record.serverName}(无工具)`);
              continue;
            }
            failed.push(`${target}(未观测到工具)`);
            continue;
          }
          sessionInjection.activate(agent, { connectionKey: record.key, publicNames, ttlMinutes: DEFAULT_SESSION_TOOL_TTL_MINUTES, expectedRevision: sessionInjection.status(agent).revision, confirmed: true });
          activated.push(`${record.serverName}(${publicNames.length}工具)`);
        } catch (err) { failed.push(`${target}(${err?.message ?? String(err)})`); }
      }
      // 作用域外、已停用、未找到、自动注入管理 都不是故障，各自单列：
      // 把「当前工作区看不到」混进「失败」阵列会让正常的项目隔离看起来像坏了。
      const handled = activated.length + readyNoTools.length + woken.length + alwaysManaged.length + outOfScope.length + disabledTargets.length;
      const parts = [
        activated.length && `${failed.length || readyNoTools.length ? '部分完成。' : ''}已为当前会话激活（本会话有效，重启后重置；单工具授权另有持久存储，/mcp drop 可撤销）：${activated.join('、')}`,
        readyNoTools.length && `已就绪（可用但无工具）：${readyNoTools.join('、')}`,
        woken.length && `已唤醒休眠的自动注入连接（继续按 always 常驻，直到再次空闲回收）：${woken.join('、')}`,
        alwaysManaged.length && `由自动注入管理，无需手动激活：${alwaysManaged.join('、')}`,
        outOfScope.length && `不属于当前工作区，已跳过（项目作用域隔离，不是故障）：${outOfScope.join('、')}`,
        disabledTargets.length && `已停用：${disabledTargets.join('、')}`,
        notFound.length && `未找到连接：${notFound.join('、')}`,
        failed.length && `失败：${failed.join('、')}`,
      ].filter(Boolean);
      return { kind: failed.length > 0 && handled === 0 ? 'error' : 'success', text: parts.join('｜') || '无匹配连接' };
    },
  }), 'mcp-connector: /mcp'));

  ctx.inject(['webServer', 'connection'], (wctx) => wctx.effect(() => wctx.webServer.register({
    kind: 'exact',
    path: '/mcp-connector/slash-catalog',
    handler: async (req, res) => {
      const admission = wctx.connection?.admit?.(req);
      if (!admission || typeof admission !== 'object' || 'rejection' in admission) {
        const status = Number.isInteger(admission?.rejection) ? admission.rejection : 401;
        return writeJson(res, status, { ok: false, message: status === 401 ? 'unauthorized' : 'forbidden' });
      }
      if (admission.peer?.signal?.aborted || admission.peer?.principal?.kind !== 'owner') return writeJson(res, 403, { ok: false, message: 'forbidden' });
      if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(); return; }
      const sessionId = new URL(req.url ?? '/', 'http://localhost').searchParams.get('sessionId')?.trim() || '';
      if (!sessionId) {
        return writeJson(res, 400, {
          ok: false,
          code: 'SESSION_UNAVAILABLE',
          message: '无法取得当前会话列表',
          sessionId: null,
          workspaceId: null,
          groups: [],
          servers: [],
        });
      }
      const agent = resolveAgent(sessionId);
      if (!agent) {
        return writeJson(res, 404, {
          ok: false,
          code: 'SESSION_UNAVAILABLE',
          message: '无法取得当前会话列表',
          sessionId,
          workspaceId: null,
          groups: [],
          servers: [],
        });
      }
      const rawWs = typeof workspaceIdForAgent === 'function' ? workspaceIdForAgent(agent) : null;
      const workspaceId = typeof rawWs === 'string' && rawWs.trim() ? rawWs.trim() : null;
      const domainGroups = resolveDomainGroups();
      const allRecords = [...(getRecords?.() ?? [])];
      const records = allRecords.filter((r) => isRecordVisible(r, agent));
      const toolMap = toolsByConnection(records, safeObserved() ?? [], isToolAllowed);
      const sessionActiveStatus = new Map();
      try {
        for (const item of sessionInjection.status(agent)?.active ?? []) {
          if (item?.publicName) {
            sessionActiveStatus.set(item.publicName, item.expiresAt === null ? 'session_active' : 'session_ttl');
          }
        }
      } catch {}
      const grantedNames = new Set();
      if (sessionToolGrants) {
        try {
          for (const name of sessionToolGrants.grantedSetForAgent?.(agent) ?? []) grantedNames.add(name);
        } catch {}
      }
      const servers = records.map((r) => {
        const injectionMode = normalizeInjectionMode(r.injectionMode);
        const enabled = r.enabled !== false;
        const allowedObserved = enabled ? (toolMap.get(r.key) ?? []) : [];
        const resolveStatus = (publicName) => {
          const alwaysOverride = Boolean(isToolAlwaysOn(publicName, r));
          const sessionStatus = sessionActiveStatus.get(publicName);
          const status = injectionMode === 'always'
            ? 'available'
            : alwaysOverride
              ? 'always_tool'
              : grantedNames.has(publicName)
                ? 'session_granted'
                : sessionStatus
                  ?? 'enableable';
          return {
            publicName,
            toolName: resolveToolName(publicName, r),
            status,
            ...(alwaysOverride ? { alwaysOverride: true } : {}),
          };
        };
        let tools = allowedObserved.map(resolveStatus);
        if (enabled && injectionMode === 'session' && tools.length === 0 && typeof getCachedTools === 'function') {
          let cachedList = [];
          try { cachedList = getCachedTools(r) ?? []; } catch {}
          const seenCached = new Set();
          tools = [];
          for (const item of cachedList) {
            const publicName = typeof item === 'string' ? item : String(item?.publicName ?? '').trim();
            if (!publicName || seenCached.has(publicName)) continue;
            if (!isToolAllowed(publicName, r)) continue;
            seenCached.add(publicName);
            const toolName = (typeof item === 'object' && typeof item?.toolName === 'string' && item.toolName.trim())
              ? item.toolName.trim()
              : resolveToolName(publicName, r);
            const resolved = resolveStatus(publicName);
            tools.push({
              ...resolved,
              toolName,
            });
          }
        }
        const totalToolCount = tools.length;
        const activeToolCount = !enabled
          ? 0
          : injectionMode === 'always'
            ? totalToolCount
            : tools.filter((tool) => tool.status === 'always_tool' || tool.status === 'session_granted' || tool.status === 'session_active' || tool.status === 'session_ttl').length;
        const serverDomainGroups = domainGroups
          .filter((group) => Array.isArray(group.servers) && group.servers.includes(r.serverName))
          .map((group) => String(group.alias));
        const rawScope = typeof getServerScope === 'function' ? getServerScope(r) : null;
        const scope = rawScope && typeof rawScope === 'object'
          ? {
              global: rawScope.global === true,
              projects: Array.isArray(rawScope.projects) ? rawScope.projects.map(String) : [],
              label: String(rawScope.label || (rawScope.global ? '全局' : '')),
            }
          : { global: true, projects: [], label: '全局' };
        return {
          connectionKey: String(r.key),
          serverName: String(r.serverName),
          name: String(r.name || r.serverName).slice(0, 80),
          injectionMode,
          enabled,
          domainGroups: serverDomainGroups,
          scope,
          activeToolCount,
          totalToolCount,
          tools,
          ...(typeof isDormant === 'function' ? { dormant: Boolean(isDormant(r)) } : {}),
        };
      });
      return writeJson(res, 200, { ok: true, sessionId, workspaceId, groups: domainGroups, servers });
    },
  }), 'mcp-connector: slash-catalog'));
}
