import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';

const WORKSPACE_ROOT_CHANGE = 'workspace-root/change';
const LEGACY_DIRECTORY_CHANGE = 'working-directory/change';
const MAX_MEMBERSHIP_RECHECKS = 8;
const MAX_CREATOR_DEPTH = 16;

function isDirectoryChange(event) {
  return event?.type === WORKSPACE_ROOT_CHANGE || event?.type === LEGACY_DIRECTORY_CHANGE;
}

function normalizePath(path) {
  if (typeof path !== 'string' || !path.trim()) return '';
  const normalized = normalize(resolve(path.trim()));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function workspaceIdForPath(workspaces, target) {
  if (!target) return undefined;
  let nearest;
  let nearestLength = 0;
  for (const workspace of workspaces) {
    const root = normalizePath(workspace.path);
    if (!root) continue;
    if (root === target) return String(workspace.id);
    const prefix = root.endsWith(sep) ? root : root + sep;
    if (root.length > nearestLength && target.startsWith(prefix)) {
      nearest = workspace;
      nearestLength = root.length;
    }
  }
  return nearest ? String(nearest.id) : undefined;
}

function containsDirectory(root, current) {
  return current === root || current.startsWith(root.endsWith(sep) ? root : root + sep);
}

function physicalDirectory(path) {
  const missing = [];
  for (let candidate = path; ; candidate = dirname(candidate)) {
    try {
      const existing = realpathSync.native(candidate);
      if (!statSync(existing, { throwIfNoEntry: false })?.isDirectory()) return undefined;
      return { path: join(existing, ...missing.reverse()), complete: missing.length === 0 };
    } catch (error) {
      if (error?.code !== 'ENOENT' || candidate === dirname(candidate)) return undefined;
    }
    // Preserve truly missing suffixes, but never walk past an existing entry
    // that realpath could not resolve (including a dangling symlink/junction).
    try {
      lstatSync(candidate);
      return undefined;
    } catch (error) {
      if (error?.code !== 'ENOENT') return undefined;
    }
    missing.push(basename(candidate));
  }
}

function directoryPath(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return undefined;
  // Do not normalize away a parent traversal that could follow a link.
  if (path.split(process.platform === 'win32' ? /[\\/]/ : '/').includes('..')) return undefined;
  return resolve(path);
}

function directoryInEnvironment(environment, cwd) {
  const current = directoryPath(cwd);
  if (!current) return false;
  let physical;
  for (const resource of environment?.resources ?? []) {
    if (resource.kind !== 'dir') continue;
    const root = directoryPath(resource.path);
    if (!root) continue;
    const exact = containsDirectory(root, current);
    if (!exact && !(process.platform === 'win32' && containsDirectory(root.toLowerCase(), current.toLowerCase()))) continue;
    physical ??= physicalDirectory(current);
    if (!physical) return false;
    const physicalRoot = physicalDirectory(root);
    if (!physicalRoot || (!exact && (!physicalRoot.complete || !physical.complete))) continue;
    if (containsDirectory(physicalRoot.path, physical.path)) return true;
  }
  return false;
}

function sessionIdOf(agent) {
  return agent.session?.id ?? agent.id;
}

function creatorSessionId(agent) {
  const header = agent.session?.header;
  const parent = header?.parentSession;
  if (header?.origin === 'subagent' && typeof parent === 'string' && parent && parent !== sessionIdOf(agent)) return parent;
}

export function createLiveWorkspaceTracker(ctx, { logger, onDirectoryChange } = {}) {
  const registry = ctx?.workspaceRegistry;
  const usesEnvironments = Boolean(registry?.environments || registry?.resolveBySession);
  const committed = new Map();
  const observedProjects = new WeakMap();
  const history = new WeakMap();
  let hadLiveDirectory = false;
  let historyRefreshPending = false;

  // A reloaded connector may have missed the service unload. A retained
  // projection is evidence of directory support, never a live directory.
  // Only a complete, unmoved history can confirm a cold session's origin.
  function canUseOriginal(session) {
    if (hadLiveDirectory || session?.readonlyView?.().getState?.('workingDirectory') !== undefined) return false;
    if (history.has(session)) return history.get(session) === 'unmoved';
    const length = session?.seq;
    if (length === 0) {
      history.set(session, 'unmoved');
      return true;
    }
    if (typeof session?.readEvents !== 'function' && typeof session?.snapshotEvents !== 'function') {
      return !length || !ctx?.get?.('sessionProjections')?.register;
    }
    history.set(session, 'pending');
    function verify(events) {
      // A move or service change while reading takes precedence over the result.
      if (disposed || hadLiveDirectory || history.get(session) !== 'pending') return false;
      const complete = Array.isArray(events) && (length == null || events.length === length);
      const result = !complete ? 'unavailable' : events.some(isDirectoryChange) ? 'moved' : 'unmoved';
      history.set(session, result);
      return result === 'unmoved';
    }
    try {
      // 0.2.2 exposes the complete log synchronously, including inherited events.
      if (typeof session.readEvents !== 'function') return verify(session.snapshotEvents());
      session.readEvents().then(events => {
        if (!verify(events) || historyRefreshPending) return;
        historyRefreshPending = true;
        queueMicrotask(() => { if (historyRefreshPending) refresh(); });
      }).catch(() => verify());
    } catch {
      verify();
    }
    return false;
  }

  function* creatorLineage(agent) {
    const visited = new Set();
    for (let depth = 0; agent; depth++) {
      const id = sessionIdOf(agent);
      if (!id || visited.has(id)) return;
      visited.add(id);
      yield agent;
      if (depth === MAX_CREATOR_DEPTH) return;
      const parent = creatorSessionId(agent);
      if (!parent || visited.has(parent)) return;
      const creator = ctx.get?.('agents')?.get?.(parent) ?? ctx.agents?.get?.(parent);
      if (creator?.session?.id !== parent) return;
      agent = creator;
    }
  }

  function workspaceOwner(agent) {
    // C1 is a connector-side ownership policy, not dsh-session-environment's
    // inheritance of the creator's recorded environment.
    const creators = [];
    for (const member of creatorLineage(agent)) {
      if (member !== agent) creators.push(member);
      const sessionId = sessionIdOf(member);
      const owner = registry.resolveBySession?.(sessionId);
      const ownerId = owner?.id == null ? undefined : String(owner.id);
      for (const [key, members] of committed) {
        // A published attachment elsewhere, or removal from the registry
        // owner, blocks traversal but never establishes a new owner.
        if (members.has(sessionId) !== (key === ownerId)) return undefined;
      }
      // A direct association is authoritative even if its directory or a
      // creator check later makes that association unusable.
      if (owner != null) return { owner, creators };
    }
  }

  function environmentWorkspaceId(agent, cwd, service) {
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) return undefined;
    const association = workspaceOwner(agent);
    if (!association?.owner?.id || !association.owner.defaultEnvironmentId) return undefined;
    const { owner, creators } = association;
    // DSH 0.4 stores canonical directories in the environment. Multiple
    // workspaces can share them; only check the owning workspace's resources.
    const environment = registry.environments?.get?.(owner.defaultEnvironmentId);
    if (!directoryInEnvironment(environment, cwd)) return undefined;
    // All creators, including intermediate subs, must still be in-project.
    if (creators.some(creator => !directoryInEnvironment(environment, service?.get?.(creator.session)))) return undefined;
    return String(owner.id);
  }

  function resolveWorkspaceId(agent, { workspaces } = {}) {
    if (!agent) return undefined;
    try {
      const service = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : ctx?.workingDirectory;
      const cwd = agent.session && service?.get?.(agent.session);
      if (usesEnvironments) {
        return environmentWorkspaceId(agent, cwd, service);
      }
      // Only hosts that never supplied a live directory may use the original
      // session as a fallback. An unload must not restore a previous project.
      const current = normalizePath(cwd);
      if (current) hadLiveDirectory = true;
      else if (!canUseOriginal(agent.session)) return undefined;

      workspaces ??= registry?.list?.() ?? [];
      if (!Array.isArray(workspaces)) return undefined;
      const original = normalizePath(agent.session?.header?.cwd);
      if (current && current !== original) return workspaceIdForPath(workspaces, current);

      const sessionId = agent.id ?? agent.session?.id;
      const registered = sessionId && workspaces.find((workspace) => workspace.sessionIds?.includes(sessionId));
      return registered ? String(registered.id) : workspaceIdForPath(workspaces, original);
    } catch {
      // An unavailable registry or live directory cannot establish project access.
      return undefined;
    }
  }

  let disposed = false;
  let pending;
  const stops = [];
  function registryMembers(key) {
    try { return registry.get(key)?.sessionIds ?? []; } catch { return undefined; }
  }

  function sameMembers(ids, members) {
    return ids?.length === members.size && ids.every(id => members.has(id));
  }

  function liveAgents() {
    try {
      return ctx.get?.('agents')?.list?.() ?? ctx.agents?.list?.();
    } catch { return undefined; }
  }

  function installedScopeChanged(live) {
    return live?.some(agent => observedProjects.get(agent) !== resolveWorkspaceId(agent));
  }

  function refresh() {
    if (disposed) return;
    historyRefreshPending = false;
    try {
      // A late registry update can also settle on a directory or turn event.
      for (const [key, members] of committed) {
        if (sameMembers(registryMembers(key), members)) committed.delete(key);
      }
      if (pending && !committed.size) {
        clearImmediate(pending);
        pending = undefined;
      }
      onDirectoryChange?.();
    } catch (error) {
      logger?.warn?.(`live workspace listener failed: ${error?.message ?? error}`);
    }
  }

  function deferRefresh() {
    pending ??= setImmediate(() => {
      pending = undefined;
      refresh();
    });
  }

  // The durable row is published before WorkspaceEntity swaps its record.
  // Revoke immediately, but only the registry can confirm an addition. Check
  // for convergence across the write's promise continuations, with a bounded
  // fallback so a missing registry cannot starve the event loop.
  function reconcile(key, members, needsGrant, attempt = 0) {
    if (disposed || committed.get(key) !== members) return;
    const ids = registryMembers(key);
    if (sameMembers(ids, members)) {
      committed.delete(key);
      // Even a removal can expose a different, inherited owner on settlement.
      if (needsGrant || (installedScopeChanged(liveAgents()) ?? true)) refresh();
      return;
    }
    if (attempt < MAX_MEMBERSHIP_RECHECKS) queueMicrotask(() => reconcile(key, members, needsGrant, attempt + 1));
    else deferRefresh();
  }

  // Legacy registries prepend a new root to the global order after writing
  // its row. list() still uses the previous order during that notification.
  function legacyRegistration(order, attempt = 0) {
    if (disposed || !order?.length) return;
    try {
      const listed = registry.list();
      if (listed.length >= order.length) {
        if (attempt) refresh();
        return;
      }
      if (!attempt) {
        const root = registry.get(order[0]);
        if (root && liveAgents()?.every(agent => !resolveWorkspaceId(agent, { workspaces: [root] }))) return;
      }
    } catch { return deferRefresh(); }
    if (attempt < MAX_MEMBERSHIP_RECHECKS) queueMicrotask(() => legacyRegistration(order, attempt + 1));
    else deferRefresh();
  }

  function workspaceChanged(change) {
    if (disposed || change?.domain !== 'workspace') return;
    const { key: rowKey, table } = change;
    if (!usesEnvironments && table === '' && !change.value?.pendingMutation) {
      return legacyRegistration(change.value?.workspaceIds);
    }
    if (table !== 'workspaces' && table !== 'environments') return;
    if (!rowKey) return deferRefresh();
    const key = String(rowKey);
    const deleted = change.operation === 'deleted';
    const removedProject = deleted && table === 'workspaces'
      && (liveAgents()?.some(agent => observedProjects.get(agent) === key) ?? true);
    if (!usesEnvironments) {
      if (removedProject) refresh();
      return;
    }
    if (table === 'environments') {
      // Environment reads go directly to the already committed table.
      try {
        const live = liveAgents();
        if (live && !live.some(agent => {
          // Look up ownership even if the directory resources no longer match
          // (or now match again). A stale installed scope also needs revocation.
          if (workspaceOwner(agent)?.owner?.defaultEnvironmentId === key) return true;
          const observed = observedProjects.get(agent);
          if (!observed) return false;
          const workspace = registry.get?.(observed);
          return !workspace || workspace.defaultEnvironmentId === key;
        })) return;
      } catch { /* uncertain ownership requires a refresh */ }
      return refresh();
    }
    const ids = deleted ? [] : change.value?.sessionIds;
    if (!Array.isArray(ids)) return deferRefresh();
    const members = new Set(ids);
    const previous = registryMembers(key);
    const priorNotice = committed.get(key);
    const live = liveAgents();
    if (sameMembers(previous, members)) {
      committed.delete(key);
      // A registry-first notification may revoke, restore or switch an
      // installed scope. Compare both sides, not only the old workspace ID.
      if (removedProject || (installedScopeChanged(live) ?? true)) refresh();
      return;
    }
    const before = new Set(previous);
    let affected;
    try {
      affected = live?.filter(agent => Array.from(creatorLineage(agent), sessionIdOf).some(id =>
        before.has(id) !== members.has(id) || (priorNotice && priorNotice.has(id) !== members.has(id))));
    } catch { /* uncertain ancestry requires conservative reconciliation */ }
    const oldScopes = affected?.map(agent => [agent, observedProjects.has(agent)
      ? observedProjects.get(agent) : resolveWorkspaceId(agent)]);
    // Even with no affected live agents yet, a session can join before settlement.
    committed.set(key, members);
    const revoke = removedProject || !previous || ((priorNotice || affected?.length !== 0)
      && previous.some(id => !members.has(id)));
    const grant = !previous || Boolean(priorNotice) || ids.some(id => !before.has(id));
    if (revoke || !oldScopes || oldScopes.some(([agent, oldId]) => oldId !== resolveWorkspaceId(agent))) {
      refresh();
    }
    reconcile(key, members, grant);
  }

  try {
    stops.push(ctx?.on?.('session/event', (session, event) => {
      const directoryChanged = isDirectoryChange(event);
      if (directoryChanged && session && !usesEnvironments) history.set(session, 'moved');
      if (directoryChanged || (usesEnvironments && event?.type === 'environment/change')) return refresh();
      if (event?.type !== 'turn/start') return;
      // Retry an incomplete read only on a new turn of the affected session.
      const retryHistory = history.get(session) === 'unavailable';
      if (retryHistory) history.delete(session);
      // A turn can start immediately after attachSession, before the deferred
      // refresh. ToolStep.capture runs before pre-step and environment/change.
      if (pending || committed.size || historyRefreshPending || retryHistory) refresh();
    }));
    if (usesEnvironments) stops.push(ctx?.on?.('agent/disposed', ({ agent }) => {
      // DSH removes the creator from its live registry before this event.
      // Check the link from its descendant even though the lookup now fails.
      try {
        const id = sessionIdOf(agent);
        const live = liveAgents();
        if (live && !live.some(candidate => Array.from(creatorLineage(candidate))
          .some(member => creatorSessionId(member) === id))) return;
      } catch { /* uncertain ancestry requires a refresh */ }
      refresh();
    }));
    stops.push(ctx?.on?.('internal/service', name => {
      if (name !== 'workingDirectory') return;
      hadLiveDirectory = true;
      refresh();
    }));
    stops.push(ctx?.on?.('domain/changed', workspaceChanged));
  } catch (error) {
    logger?.warn?.(`live workspace listener unavailable: ${error?.message ?? error}`);
  }

  return {
    resolveWorkspaceId,
    // Only a successfully reconciled restriction describes the tools in use.
    recordScope(agent, workspaceId) { observedProjects.set(agent, workspaceId); },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearImmediate(pending);
      committed.clear();
      for (const stop of stops) {
        try {
          if (typeof stop === 'function') stop();
        } catch {
          // 宿主可能已先卸载监听。
        }
      }
    },
  };
}
