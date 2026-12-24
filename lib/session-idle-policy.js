/** In-memory prototype. Activity tokens must be unique for a session's lifetime.
 * The host must deliver every begin/end even when no authorization exists.
 * No timers or host authorization are managed here. The host must revoke an
 * expired grant before acknowledging it with remove and reactivating it.
 * Accepted clock samples are monotonic per policy; rejected samples have no
 * effect on the high-water mark. A rejected begin latches unknown for a known
 * session. A real monotonic clock is
 * recommended: rollback is clamped, not converted into elapsed time.
 * A rejected event is unknown, not an inactive session: the caller must fail
 * closed and prevent authorization use until it can reconcile the event. This
 * prototype cannot revoke host authorization or reconcile lost events itself.
 * Sessions and seen tokens are retained for this policy's lifetime, including
 * after remove; capacity exhaustion never evicts them. String lengths are UTF-16
 * code units, not bytes. Unattributable rejected begin/end or exhausted session
 * capacity permanently poisons this instance. There is no recovery API; a new
 * instance alone is not evidence that outstanding activity has ended. */
export function createSessionIdlePolicy({ idleMs = 30 * 60_000, now = () => Date.now(),
  maxSessions = 256, maxTokensPerSession = 1024, maxSessionIdLength = 256, maxTokenLength = 256 } = {}) {
  if (idleMs !== null && (!Number.isSafeInteger(idleMs) || idleMs <= 0)) throw new RangeError("idleMs must be a positive safe integer or null");
  if (typeof now !== "function") throw new TypeError("now must be a function");
  for (const [name, value, ceiling] of [
    ["maxSessions", maxSessions, 4096], ["maxTokensPerSession", maxTokensPerSession, 4096],
    ["maxSessionIdLength", maxSessionIdLength, 1024], ["maxTokenLength", maxTokenLength, 1024],
  ]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) throw new RangeError(`${name} must be between 1 and ${ceiling}`);
  }
  const sessions = new Map();
  let poisoned = false;
  let lastTime = 0;
  function readTime() {
    const time = now();
    if (!Number.isSafeInteger(time) || time < 0) throw new RangeError("clock must return a non-negative safe integer");
    return Math.max(lastTime, time);
  }
  function commitTime(time) { lastTime = time; }
  function checkDeadline(time) {
    if (idleMs !== null && time > Number.MAX_SAFE_INTEGER - idleMs) {
      throw new RangeError("idle deadline exceeds safe integer range");
    }
  }
  function get(id, create = false) {
    if (typeof id !== "string" || !id) throw new TypeError("session id required");
    if (id.length > maxSessionIdLength) throw new RangeError("session id exceeds length limit");
    if (create && !sessions.has(id)) sessions.set(id, { busy: new Set(), seen: new Set(), grant: null, revision: 0, unknown: false });
    return sessions.get(id);
  }
  function checkSessionCapacity(state) {
    if (!state && sessions.size >= maxSessions) throw new RangeError("session capacity exhausted");
  }
  function isExpired(state, time) {
    if (!state?.grant) return false;
    if (!state.grant.expired && idleMs !== null && state.busy.size === 0 && time >= state.grant.idleSince + idleMs) {
      state.grant.expired = true;
    }
    return state.grant.expired;
  }
  function validateToken(token) {
    if (typeof token !== "string" || !token) throw new TypeError("activity token required");
    if (token.length > maxTokenLength) throw new RangeError("activity token exceeds length limit");
  }
  function requireKnown(state) {
    if (poisoned) throw new Error("policy activity is unknown");
    if (state?.unknown) throw new Error("session activity is unknown");
  }
  return {
    activate(id) {
      let state = get(id);
      requireKnown(state);
      if (!state && sessions.size >= maxSessions) poisoned = true;
      checkSessionCapacity(state);
      const time = readTime();
      if (!state?.grant) checkDeadline(time);
      commitTime(time);
      if (!state) state = get(id, true);
      if (isExpired(state, time)) return false;
      if (!state.grant) {
        state.grant = { idleSince: time, expired: false };
        state.revision++;
      }
      return true;
    },
    begin(id, token) {
      let state;
      let time;
      try {
        requireKnown();
        state = get(id);
        requireKnown(state);
        validateToken(token);
        checkSessionCapacity(state);
        if (state?.seen.has(token)) throw new Error("activity token reuse is ambiguous");
        if (state && !state.seen.has(token) && state.seen.size >= maxTokensPerSession) throw new RangeError("activity token capacity exhausted");
        time = readTime();
      } catch (error) {
        if (state && !state.unknown) { state.unknown = true; state.revision++; }
        else if (!state) poisoned = true;
        throw error;
      }
      commitTime(time);
      if (!state) state = get(id, true);
      // Retain the expired state: activity cannot resurrect its grant.
      const valid = Boolean(state.grant && !isExpired(state, time));
      if (state.seen.has(token)) return false;
      state.seen.add(token);
      state.busy.add(token);
      state.revision++;
      return valid;
    },
    end(id, token) {
      let state;
      try {
        state = get(id);
        validateToken(token);
        if (!state || !state.busy.has(token)) throw new Error("activity end has no matching begin");
      } catch (error) {
        if (state) {
          if (!state.unknown) { state.unknown = true; state.revision++; }
        } else poisoned = true;
        throw error;
      }
      let time;
      if (state.grant && !state.grant.expired && state.busy.size === 1) {
        time = readTime();
        checkDeadline(time);
        commitTime(time);
      }
      state.busy.delete(token);
      if (time !== undefined) state.grant.idleSince = time;
      state.revision++;
      return true;
    },
    touch(id) {
      const state = get(id);
      requireKnown(state);
      const time = readTime();
      if (!state?.grant || isExpired(state, time)) { commitTime(time); return false; }
      if (!state.busy.size) checkDeadline(time);
      commitTime(time);
      if (!state.busy.size) state.grant.idleSince = time;
      state.revision++;
      return true;
    },
    expired(id, revision) {
      const state = get(id);
      requireKnown(state);
      if (!state || (revision !== undefined && revision !== state.revision)) return false;
      const time = readTime();
      commitTime(time);
      return isExpired(state, time);
    },
    status(id) {
      const state = get(id);
      if (poisoned || state?.unknown) return { active: false, busy: state?.busy.size ?? null, expiresAt: null, mode: "idle-v1", state: "unknown", revision: state?.revision ?? null };
      if (!state?.grant) return null;
      const time = readTime();
      commitTime(time);
      const expired = isExpired(state, time);
      return { active: !expired, busy: state.busy.size, expiresAt: idleMs === null || (!expired && state.busy.size) ? null : state.grant.idleSince + idleMs,
        mode: "idle-v1", state: expired ? "expired" : state.busy.size ? "busy" : idleMs === null ? "no-timeout" : "idle", revision: state.revision };
    },
    remove(id, revision) {
      const state = get(id);
      if (!state?.grant || (revision !== undefined && revision !== state.revision)) return false;
      state.grant = null;
      state.revision++;
      return true;
    },
  };
}
