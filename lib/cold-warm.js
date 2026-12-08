const messages = {
  INVALID_ARGUMENTS: '需要精确的 connectionKey 和 publicName',
  CONNECTION_NOT_FOUND: '目标不属于唯一指定的连接',
  CONNECTION_DISABLED: '目标连接已停用',
  SCOPE_DENIED: '目标连接不在当前 Agent 的工作区范围',
  GOVERNANCE_DENIED: '目标工具被治理策略禁用',
  ACTIVATION_REQUIRED: '目标工具需要当前会话的精确授权',
  CATALOG_MISSING: '缺少匹配当前连接的工具目录；请显式刷新目录',
  CATALOG_INCOMPLETE: '缓存目录未覆盖目标；请显式刷新目录',
  PROVISION_FAILED: '目标连接供给失败',
  PROVISION_TIMEOUT: '等待宿主注册目标定义超时（host-registered）',
  GENERATION_CHANGED: '连接配置或供给代已变化',
  REVISION_CONFLICT: '会话工具状态已变化；请重新预览',
};

export function coldFailure(code, { connectionKey = null, publicName = null } = {}, extra) {
  return { ok: false, code, message: messages[code], detail: { connectionKey, publicName, ...extra } };
}

export function validWarmArguments(args) {
  return Boolean(args && typeof args === 'object' && !Array.isArray(args)
    && Object.keys(args).length === 2
    && typeof args.connectionKey === 'string' && args.connectionKey.length > 0
    && typeof args.publicName === 'string' && args.publicName.length > 0);
}

export function createColdTargetGate({
  getRecord, getRecords, clearNegativeIndex, resolveConnectionKey, isVisible, isAllowed, isAuthorized,
}) {
  return function check(target, agent, { requireAuthorization = true, requireSession = true } = {}) {
    const { connectionKey, publicName } = target;
    clearNegativeIndex();
    if (publicName !== null && resolveConnectionKey(publicName) !== connectionKey) {
      return coldFailure('CONNECTION_NOT_FOUND', target);
    }
    const record = getRecord(connectionKey);
    const prefix = record && `mcp__${record.serverName}__`;
    if (!record || record.key !== connectionKey || !record.serverName
        || (publicName !== null && (!publicName.startsWith(prefix) || publicName.length <= prefix.length))
        || [...getRecords()].some((other) => other.key !== connectionKey && other.serverName === record.serverName)) {
      return coldFailure('CONNECTION_NOT_FOUND', target);
    }
    if (record.enabled === false) return coldFailure('CONNECTION_DISABLED', target);
    if (requireSession && record.injectionMode !== 'session') return coldFailure('ACTIVATION_REQUIRED', target);
    if (!agent || !isVisible(record, agent)) return coldFailure('SCOPE_DENIED', target);
    if (publicName !== null && !isAllowed(publicName)) return coldFailure('GOVERNANCE_DENIED', target);
    if (requireAuthorization && !isAuthorized(record, publicName, agent)) return coldFailure('ACTIVATION_REQUIRED', target);
    return { ok: true, record };
  };
}
