/**
 * Agent identity shared by index.js / session-injection.js / session-tool-grants.js.
 *
 * 同一个“这是不是子代理 / 分支会话”的判断，过去在三个模块里各写了一份，
 * 语义漂移会直接造成越权（子代理继承父会话的 /mcp 激活或单工具授权）或
 * 误伤（真实子代理拿不到父会话激活）。这里收敛为唯一实现：
 *
 * - fork（对话分支）永远不继承父会话的会话级 MCP 状态；
 * - subagent / team 成员允许继承父会话的 /mcp 激活，但自己不能持有单工具授权；
 * - origin 既可能是字符串（'subagent'），也可能是对象（{ kind: 'subagent' | 'team' }）。
 *
 * 纯函数、无 I/O，可在 tools.guard 的执行路径上安全调用。
 */

/** fork：同一会话的分支副本，不是独立的委派代理。 */
export function isFork(agent) {
  if (!agent || typeof agent !== 'object') return false;
  const header = agent.session?.header;
  if (header?.parentSession || header?.parentId || header?.parentSessionId || header?.forkedFrom || header?.isFork === true) {
    return true;
  }
  if (agent.parentSession || agent.parentId || agent.parentSessionId || agent.forkedFrom || agent.isFork === true) {
    return true;
  }
  if (agent.session?.parentSession || agent.session?.parentId) return true;
  const kind = String(header?.kind ?? agent.kind ?? agent.session?.kind ?? '').toLowerCase();
  return kind === 'fork';
}

/**
 * 结构性判断：该 agent 是否由委派产生（subagent / team 成员）。
 * 只看会话头与对象字段，不访问 Host 服务；fork 也带 origin 时这里可能为 true，
 * 需要“排除 fork”的调用方请用 isForkOrSubagent 或 isEffectiveSubagentAgent。
 */
export function isSubagent(agent) {
  if (!agent || typeof agent !== 'object') return false;
  const header = agent.session?.header;
  const origin = header?.origin ?? agent.origin ?? agent.session?.origin;
  if (origin !== undefined && origin !== null && origin !== '') {
    const kind = typeof origin === 'string' ? origin.toLowerCase() : String(origin?.kind ?? '').toLowerCase();
    if (kind !== 'fork') return true;
  }
  if (header?.isSubagent === true || agent.isSubagent === true) return true;
  const kind = String(header?.kind ?? agent.kind ?? agent.session?.kind ?? '').toLowerCase();
  if (kind === 'subagent') return true;
  if (typeof agent.id === 'string' && typeof agent.session?.id === 'string'
      && agent.id.trim() && agent.session.id.trim() && agent.id.trim() !== agent.session.id.trim()) {
    return true;
  }
  return false;
}

export function isForkOrSubagent(agent) {
  return isSubagent(agent) || isFork(agent);
}

/**
 * 安全读取 Host 服务：Cordis 上下文代理在访问未注入属性时会直接抛错，
 * 可选链拦不住，因此这里必须 try/catch，且绝不直接读 ctx.agents。
 */
export function resolveAgentsService(ctx) {
  if (!ctx || typeof ctx !== 'object') return null;
  try {
    if (typeof ctx.get === 'function') {
      const viaGet = ctx.get('agents');
      if (viaGet) return viaGet;
    }
  } catch {
    // 未注入 / 服务不可用：按“没有 agents 服务”处理。
  }
  try {
    return ctx.agents ?? null;
  } catch {
    return null;
  }
}

/**
 * 通过 agents 服务解析父会话 agent。任何异常都收敛为 null：
 * 该函数运行在 tools.guard 路径上，不能把身份解析失败变成工具调用失败。
 */
export function parentAgentFromAgents(agent, { agents, parentSessionIdForAgent } = {}) {
  if (!agent || !agents) return null;
  const parentId = typeof parentSessionIdForAgent === 'function' ? parentSessionIdForAgent(agent) : '';
  if (!parentId) return null;
  try {
    const direct = typeof agents.get === 'function' ? agents.get(parentId) : undefined;
    if (direct && direct !== agent) return direct;
    const live = typeof agents.list === 'function' ? (agents.list() ?? []) : [];
    return live.find((candidate) => candidate && candidate !== agent && candidate.id === parentId) ?? null;
  } catch {
    return null;
  }
}

/**
 * 有效子代理判定：排除 fork，识别 origin / kind / delegationDepth / Host subagents 注册。
 * ctx 可选；缺省时只做结构判断（对应 index.js 的 isEffectiveSubagentAgent(agent) 调用）。
 */
export function isEffectiveSubagentAgent(agent, ctx) {
  if (!agent || typeof agent !== 'object') return false;
  const header = agent.session?.header;
  const kind = String(header?.kind ?? agent.kind ?? agent.session?.kind ?? '').toLowerCase();
  if (kind === 'fork' || header?.isFork === true || agent.isFork === true || header?.forkedFrom || agent.forkedFrom) {
    return false;
  }
  const origin = header?.origin ?? agent.origin ?? agent.session?.origin;
  const originKind = typeof origin === 'string'
    ? origin.toLowerCase()
    : String(origin?.kind ?? '').toLowerCase();
  if (originKind === 'subagent' || originKind === 'team') return true;
  if (kind === 'subagent' || header?.isSubagent === true || agent.isSubagent === true) return true;
  if (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0) return true;
  if (typeof agent.options?.subagentDepth === 'number' && agent.options.subagentDepth > 0) return true;
  if (typeof agent.id === 'string' && typeof agent.session?.id === 'string'
      && agent.id.trim() && agent.session.id.trim() && agent.id.trim() !== agent.session.id.trim()) {
    return true;
  }
  const agentId = typeof agent.id === 'string' ? agent.id.trim() : '';
  if (agentId && ctx) {
    let subagentsSvc = null;
    try {
      subagentsSvc = typeof ctx.get === 'function' ? ctx.get('subagents') : null;
    } catch {
      subagentsSvc = null;
    }
    if (!subagentsSvc) {
      try { subagentsSvc = ctx.subagents ?? null; } catch { subagentsSvc = null; }
    }
    try {
      if (subagentsSvc) {
        if (typeof subagentsSvc.isSubagent === 'function' && subagentsSvc.isSubagent(agentId)) return true;
        if (typeof subagentsSvc.descriptorOf === 'function' && subagentsSvc.descriptorOf(agentId) !== undefined) return true;
      }
    } catch {
      // Ignore optional subagents lookup errors.
    }
  }
  if (isFork(agent)) return false;
  return isSubagent(agent);
}
