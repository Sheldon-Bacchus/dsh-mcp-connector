/** Pure per-session idle policy. The caller owns the clock and lifecycle events. */
export function createSessionIdlePolicy({ idleMs = 30 * 60_000, now = () => Date.now() } = {}) {
  if (idleMs !== null && (!Number.isFinite(idleMs) || idleMs <= 0)) throw new RangeError("idleMs must be positive or null");
  const sessions = new Map();
  function get(id) {
    if (typeof id !== "string" || !id) throw new TypeError("session id required");
    return sessions.get(id);
  }
  return {
    activate(id) {
      const state = get(id);
      if (!state) sessions.set(id, { busy: new Set(), idleSince: now() });
    },
    begin(id, token) {
      const state = get(id);
      if (!state) return false;
      if (typeof token !== "string" || !token) throw new TypeError("activity token required");
      state.busy.add(token);
      return true;
    },
    end(id, token) {
      const state = get(id);
      if (!state || !state.busy.delete(token)) return false;
      if (state.busy.size === 0) state.idleSince = now();
      return true;
    },
    touch(id) {
      const state = get(id);
      if (!state) return false;
      state.idleSince = now();
      return true;
    },
    expired(id) {
      const state = get(id);
      return Boolean(state && idleMs !== null && state.busy.size === 0 && now() - state.idleSince >= idleMs);
    },
    status(id) {
      const state = get(id);
      return state ? { active: true, busy: state.busy.size, expiresAt: idleMs === null || state.busy.size ? null : state.idleSince + idleMs } : null;
    },
    remove(id) { return sessions.delete(id); },
  };
}