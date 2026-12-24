import { types } from 'node:util'

// Capture own data properties once; never execute accessors or proxy traps as evidence.
function snapshot(value, keys) {
  try {
    if (value === null || typeof value !== 'object' || types.isProxy(value)) return null
    const result = Object.create(null)
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (descriptor && !Object.hasOwn(descriptor, 'value')) return null
      result[key] = descriptor?.value
    }
    return result
  } catch { return null }
}

const inspectionKeys = ['generation', 'trackingTrusted', 'inFlight', 'consumersTrusted', 'consumers', 'residentTrusted', 'resident', 'ownershipTrusted', 'ownership']
const reconciliationKeys = [...inspectionKeys, 'authoritative', 'state', 'localConnected', 'localDisconnected', 'registered', 'processExited']
const connectionKeys = ['authoritative', 'generation', 'localConnected', 'registered']
const disconnectKeys = ['authoritative', 'generation', 'localDisconnected', 'registered', 'processExited']
const maxGenerations = 1024

// Standalone prototype: every host entry point must use the same gate before integration.
// A session reference producer must retainConsumer() before publishing the reference
// and release it only after revoking it. Repeated references for one session share a
// refcount; the authority's `consumers` count must include every retained session, and
// if it is lower, enumeration is incomplete and cannot prove safe closure.
// Lifecycle callbacks are trusted dependencies: awaiting their results
// can execute thenable getters and can hang indefinitely. Snapshotting only protects
// evidence after await has resolved; it cannot authenticate a dishonest authority.
export function createConnectionAdmissionGate({ generation, inspect, disconnect, wake, reconcile: authoritativeReconcile }) {
  const validGeneration = value => (typeof value === 'string' && value.length <= 256 && value.trim().length > 0) || (Number.isSafeInteger(value) && value > 0)
  if (!validGeneration(generation) || typeof inspect !== 'function' || typeof disconnect !== 'function' || typeof wake !== 'function' || typeof authoritativeReconcile !== 'function') {
    throw new TypeError('valid generation and lifecycle dependencies are required')
  }
  let currentGeneration = generation
  const seenGenerations = new Set([generation])
  let state = 'unknown'
  let lastFailure = 'initial-unverified'
  const failureHistory = ['initial-unverified']
  let locked = false
  let inFlight = 0
  const consumerReferences = new Map()
  const fail = reason => { lastFailure = reason; failureHistory.push(reason); if (failureHistory.length > 32) failureHistory.shift(); return { ok: false, reason } }
  const uncertain = reason => { state = 'unknown'; return fail(reason) }
  // Never evict a generation: once full, reject further rotations rather than permit ABA.
  const fresh = value => validGeneration(value) && seenGenerations.size < maxGenerations && !seenGenerations.has(value)
  const acceptGeneration = value => { currentGeneration = value; seenGenerations.add(value) }

  // Evidence is read from an injected authority while this gate is exclusively held.
  // The authority and every producer of references/calls must share this gate.
  async function reconcile() {
    if (locked || state !== 'unknown' || inFlight !== 0) return { ok: false, reason: 'not-admitted' }
    locked = true
    try {
      let e
      try { e = snapshot(await authoritativeReconcile(), reconciliationKeys) } catch { return fail('reconcile-failed') }
      if (!e || e.authoritative !== true || !validGeneration(e.generation) ||
          (e.generation !== currentGeneration && !fresh(e.generation)) ||
          e.trackingTrusted !== true || !Number.isSafeInteger(e.inFlight) || e.inFlight !== 0 ||
          e.consumersTrusted !== true || !Number.isSafeInteger(e.consumers) || e.consumers < 0 ||
          e.residentTrusted !== true || typeof e.resident !== 'boolean' ||
          e.ownershipTrusted !== true || !['local', 'remote'].includes(e.ownership)) return fail('unproven-reconciliation')
      if (e.state === 'active') {
        if (e.localConnected !== true || e.registered !== true || e.consumers < consumerReferences.size) return fail('unproven-reconciliation')
      } else if (e.state === 'closed') {
        if (consumerReferences.size !== 0 || e.consumers !== 0 || e.resident || e.localConnected !== false || e.localDisconnected !== true || e.registered !== false ||
            (e.ownership === 'local' && e.processExited !== true)) return fail('unproven-reconciliation')
      } else return fail('unproven-reconciliation')
      acceptGeneration(e.generation)
      state = e.state
      lastFailure = null
      return { ok: true, state, generation: currentGeneration }
    } finally { locked = false }
  }

  function beginCall() {
    if (locked || state !== 'active') return { ok: false, reason: 'not-admitted' }
    inFlight++
    let released = false
    return {
      ok: true,
      generation: currentGeneration,
      release() {
        if (released) return false
        released = true
        inFlight--
        return true
      },
    }
  }

  // A shared session reference is admitted only while the same gate is open for calls.
  // This closes the inspect/disable window against reference producers that use the gate.
  function retainConsumer(sessionId) {
    if (locked || state !== 'active') return { ok: false, reason: 'not-admitted' }
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) return { ok: false, reason: 'invalid-consumer' }
    consumerReferences.set(sessionId, (consumerReferences.get(sessionId) ?? 0) + 1)
    let released = false
    return {
      ok: true,
      generation: currentGeneration,
      release() {
        if (released) return false
        released = true
        const remaining = consumerReferences.get(sessionId) - 1
        if (remaining === 0) consumerReferences.delete(sessionId)
        else consumerReferences.set(sessionId, remaining)
        return true
      },
    }
  }

  // Lock is taken synchronously, before any host callback or await.
  async function close(expectedGeneration) {
    if (locked || state !== 'active') return { ok: false, reason: 'not-admitted' }
    locked = true
    try {
      if (expectedGeneration !== currentGeneration) return { ok: false, reason: 'generation-changed' }
      if (inFlight !== 0) return { ok: false, reason: 'in-flight' }
      if (consumerReferences.size !== 0) return { ok: false, reason: 'consumers' }
      let info
      try { info = snapshot(await inspect(), inspectionKeys) } catch { return uncertain('unknown-inspection') }
      if (!info) return uncertain('unknown-inspection')
      if (!info || info.generation !== currentGeneration) return uncertain('unknown-or-changed-generation')
      if (info.trackingTrusted !== true || !Number.isSafeInteger(info.inFlight) || info.inFlight < 0 || info.consumersTrusted !== true ||
          !Number.isSafeInteger(info.consumers) || info.consumers < 0 ||
          typeof info.resident !== 'boolean' || info.residentTrusted !== true ||
          info.ownershipTrusted !== true || !['local', 'remote'].includes(info.ownership)) {
        return uncertain('unknown-inspection')
      }
      if (inFlight !== 0 || info.inFlight !== 0) return { ok: false, reason: 'in-flight' }
      if (info.consumers !== 0) return { ok: false, reason: 'consumers' }
      if (info.resident) return { ok: false, reason: 'resident' }
      // After side effects begin, failure is indeterminate, not active or closed.
      state = 'unknown'
      let evidence
      try { evidence = snapshot(await disconnect({ generation: currentGeneration, ownership: info.ownership }), disconnectKeys) }
      catch { return fail('disconnect-failed') }
      if (!evidence || evidence.authoritative !== true || evidence.generation !== currentGeneration || evidence.localDisconnected !== true || evidence.registered !== false ||
          (info.ownership === 'local' && evidence.processExited !== true)) {
        return fail('unproven-disconnect')
      }
      state = 'closed'
      lastFailure = null
      return { ok: true, scope: info.ownership === 'remote' ? 'local-connection-only' : 'local-process-and-connection' }
    } finally { locked = false }
  }

  async function start() {
    if (locked || state !== 'closed') return { ok: false, reason: 'not-admitted' }
    locked = true
    try {
      if (seenGenerations.size >= maxGenerations) return fail('generation-capacity')
      state = 'unknown'
      let result
      try { result = snapshot(await wake({ previousGeneration: currentGeneration }), connectionKeys) }
      catch { return fail('wake-failed') }
      if (!result || result.authoritative !== true || result.localConnected !== true || result.registered !== true || !fresh(result.generation)) {
        return fail('unproven-wake')
      }
      acceptGeneration(result.generation)
      state = 'active'
      lastFailure = null
      return { ok: true, generation: currentGeneration }
    } finally { locked = false }
  }

  // Configuration mutation has the same exclusive admission boundary.
  async function configure(change) {
    if (locked || state !== 'active' || inFlight !== 0 || typeof change !== 'function') return { ok: false, reason: 'not-admitted' }
    locked = true
    try {
      if (seenGenerations.size >= maxGenerations) return fail('generation-capacity')
      state = 'unknown'
      let result
      try { result = snapshot(await change({ generation: currentGeneration }), connectionKeys) }
      catch { return fail('configuration-failed') }
      if (!result || result.authoritative !== true || result.localConnected !== true || result.registered !== true || !fresh(result.generation)) {
        return fail('unproven-configuration')
      }
      acceptGeneration(result.generation)
      state = 'active'
      lastFailure = null
      return { ok: true, generation: currentGeneration }
    } finally { locked = false }
  }

  function status() { return { state, locked, inFlight, consumers: consumerReferences.size, generation: currentGeneration, lastFailure, failureHistory: [...failureHistory] } }
  return { beginCall, retainConsumer, close, start, configure, reconcile, status }
}
