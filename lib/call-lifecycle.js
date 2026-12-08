import { performance } from 'node:perf_hooks';

const INITIAL_STATE = Object.freeze({
  configEpoch: 0, provisionEpoch: 0, readyAtMonotonic: null,
  lastCallStartedAtMonotonic: null, lastCallEndedAtMonotonic: null,
  inFlightCalls: 0, revision: 0,
});

export function createCallLifecycle({ canBeginCall, monotonicNow = () => performance.now(), logger }) {
  const states = new Map();
  const leases = new WeakMap();
  const listeners = new Set();
  let disposed = false;

  function getCallLifecycle(key) { return states.get(key) ?? INITIAL_STATE; }

  function update(key, patch) {
    const previous = getCallLifecycle(key);
    const next = Object.freeze({ ...previous, ...patch, revision: previous.revision + 1 });
    states.set(key, next);
    for (const listener of [...listeners]) {
      try { listener(key, next); }
      catch (error) { logger?.warn?.(`call lifecycle listener failed: ${error.message}`); }
    }
  }

  function setEpoch(key, configEpoch, provisionEpoch) {
    update(key, { configEpoch, provisionEpoch, readyAtMonotonic: null });
  }

  function markReady(key) {
    if (!disposed && getCallLifecycle(key).readyAtMonotonic === null) update(key, { readyAtMonotonic: monotonicNow() });
  }

  /** generation is the configEpoch/provisionEpoch pair from a lifecycle snapshot. */
  function beginCall(key, generation) {
    const current = getCallLifecycle(key);
    if (disposed || generation.configEpoch !== current.configEpoch || generation.provisionEpoch !== current.provisionEpoch
        || !canBeginCall(key)) return null;
    const lease = Object.freeze({});
    leases.set(lease, key);
    update(key, { inFlightCalls: current.inFlightCalls + 1, lastCallStartedAtMonotonic: monotonicNow() });
    return lease;
  }

  function endCall(lease, outcome) {
    const key = leases.get(lease);
    if (key === undefined) return false;
    leases.delete(lease);
    update(key, { inFlightCalls: getCallLifecycle(key).inFlightCalls - 1, lastCallEndedAtMonotonic: monotonicNow() });
    return true;
  }

  function subscribeLifecycle(listener) {
    if (disposed) throw new Error('MCP call lifecycle disposed');
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function dispose() {
    disposed = true;
    listeners.clear();
  }

  return { getCallLifecycle, setEpoch, markReady, beginCall, endCall, subscribeLifecycle, dispose };
}
