import test from 'node:test'
import assert from 'node:assert/strict'
import { createConnectionAdmissionGate } from '../lib/connection-admission-gate.js'

const info = (overrides = {}) => ({ generation: 1, trackingTrusted: true, inFlight: 0, consumersTrusted: true, consumers: 0, residentTrusted: true, resident: false, ownershipTrusted: true, ownership: 'local', ...overrides })
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
async function gate(overrides = {}) {
  const g = createConnectionAdmissionGate({ generation: 1, inspect: async () => info(), disconnect: async () => ({ authoritative: true, registered: false, generation: 1, localDisconnected: true, processExited: true }), wake: async () => ({ authoritative: true, localConnected: true, generation: 2, registered: true }), reconcile: async () => ({ ...info(), authoritative: true, state: 'active', localConnected: true, registered: true }), ...overrides })
  assert.equal(g.beginCall().ok, false)
  assert.equal((await g.reconcile()).ok, true)
  return g
}

test('leases count concurrent calls and release exactly once', async () => {
  const g = await gate(); const a = g.beginCall(); const b = g.beginCall()
  assert.equal(g.status().inFlight, 2)
  assert.equal(a.release(), true); assert.equal(a.release(), false)
  assert.equal((await g.close(1)).reason, 'in-flight')
  assert.equal(b.release(), true); assert.equal((await g.close(1)).ok, true)
})

test('close occupies gate synchronously across inspect and disconnect', async () => {
  const inspectWait = deferred(); const disconnectWait = deferred()
  const g = await gate({ inspect: () => inspectWait.promise, disconnect: () => disconnectWait.promise })
  const closing = g.close(1)
  assert.equal(g.beginCall().ok, false)
  assert.equal((await g.start()).ok, false)
  assert.equal((await g.close(1)).ok, false)
  assert.equal((await g.configure(() => {})).ok, false)
  inspectWait.resolve(info()); await new Promise(resolve => setImmediate(resolve))
  assert.equal(g.beginCall().ok, false)
  assert.equal((await g.start()).ok, false)
  disconnectWait.resolve({ authoritative: true, registered: false, generation: 1, localDisconnected: true, processExited: true })
  assert.equal((await closing).ok, true)
  assert.equal(g.status().state, 'closed')
})

test('generation, consumers, resident and all trust inputs are mandatory', async () => {
  for (const patch of [
    { generation: 2 }, { consumers: 1 }, { resident: true }, { trackingTrusted: false }, { inFlight: 1 }, { inFlight: undefined },
    { consumersTrusted: false }, { consumers: undefined }, { residentTrusted: false },
    { resident: undefined }, { ownershipTrusted: false }, { ownership: 'legacy' },
  ]) {
    let disconnected = false
    const g = await gate({ inspect: async () => info(patch), disconnect: async () => { disconnected = true } })
    assert.equal((await g.close(1)).ok, false, JSON.stringify(patch))
    assert.equal(disconnected, false)
    const busy = patch.consumers === 1 || patch.resident === true || patch.inFlight === 1
    assert.equal(g.status().state, busy ? 'active' : 'unknown')
    if (!busy) { assert.ok(g.status().lastFailure); assert.equal(g.beginCall().ok, false) }
  }
  let inspected = false
  const g = await gate({ inspect: async () => { inspected = true; return info() } })
  assert.equal((await g.close(0)).reason, 'generation-changed'); assert.equal(inspected, false)
  assert.equal(g.status().state, 'active'); assert.equal(g.status().lastFailure, null)
  const broken = await gate({ inspect: async () => { throw Error('lost') } })
  assert.equal((await broken.close(1)).reason, 'unknown-inspection')
  assert.equal(broken.status().state, 'unknown')
})

test('disconnect exceptions and absent exit proof never claim closed', async () => {
  for (const disconnect of [async () => { throw Error('lost') }, async () => ({ generation: 1, localDisconnected: true }), async () => ({ generation: 2, localDisconnected: true, processExited: true })]) {
    const g = await gate({ disconnect }); assert.equal((await g.close(1)).ok, false)
    assert.equal(g.status().state, 'unknown'); assert.equal(g.beginCall().ok, false); assert.equal((await g.start()).ok, false)
  }
})

test('remote closes local connection only; wake requires new generation and registration', async () => {
  const wait = deferred()
  const g = await gate({ inspect: async () => info({ ownership: 'remote' }), disconnect: async () => ({ authoritative: true, registered: false, generation: 1, localDisconnected: true }), wake: () => wait.promise })
  assert.deepEqual(await g.close(1), { ok: true, scope: 'local-connection-only' })
  const starting = g.start(); assert.equal(g.beginCall().ok, false); assert.equal((await g.start()).ok, false)
  wait.resolve({ authoritative: true, localConnected: true, generation: 2, registered: true }); assert.equal((await starting).ok, true)
  assert.equal(g.beginCall().generation, 2)
  for (const result of [{ generation: 2, registered: false }, { generation: 1, registered: true }, null]) {
    const h = await gate({ wake: async () => result }); await h.close(1)
    assert.equal((await h.start()).ok, false); assert.equal(h.status().state, 'unknown'); assert.equal(h.beginCall().ok, false)
  }
})

test('configuration shares lock and must prove a new registered generation', async () => {
  const g = await gate(); const lease = g.beginCall(); assert.equal((await g.configure(() => {})).ok, false); lease.release()
  const wait = deferred(); const changing = g.configure(() => wait.promise)
  assert.equal(g.beginCall().ok, false); assert.equal((await g.close(1)).ok, false)
  wait.resolve({ authoritative: true, localConnected: true, generation: 2, registered: true }); assert.equal((await changing).ok, true)
  assert.equal((await g.close(1)).reason, 'generation-changed')
  const h = await gate(); assert.equal((await h.configure(async () => { throw Error('failed') })).ok, false)
  assert.equal(h.status().state, 'unknown'); assert.equal(h.beginCall().ok, false)
})

test('initial state requires complete authoritative evidence and reconciliation holds gate', async () => {
  const wait = deferred()
  const g = createConnectionAdmissionGate({ generation: 1, inspect: async () => info(), disconnect: async () => ({}), wake: async () => ({}), reconcile: () => wait.promise })
  assert.equal(g.status().state, 'unknown'); assert.equal(g.beginCall().ok, false)
  const pending = g.reconcile(); assert.equal(g.beginCall().ok, false); assert.equal((await g.reconcile()).ok, false)
  wait.resolve({ ...info(), authoritative: true, state: 'active', registered: true })
  assert.equal((await pending).ok, false); assert.equal(g.status().state, 'unknown')
  for (const generation of [0, -1, NaN, Infinity, '', '  ', {}, null]) {
    assert.throws(() => createConnectionAdmissionGate({ generation, inspect() {}, disconnect() {}, wake() {}, reconcile() {} }), TypeError)
  }
})

test('failed close remains unknown until complete authoritative reconciliation', async () => {
  let evidence = { ...info(), authoritative: true, state: 'active', localConnected: true, registered: true }
  const g = await gate({ disconnect: async () => { throw Error('failure') }, reconcile: async () => evidence })
  assert.equal((await g.close(1)).reason, 'disconnect-failed')
  evidence = { ...info(), authoritative: true, state: 'closed', localConnected: false, localDisconnected: true, registered: false }
  assert.equal((await g.reconcile()).reason, 'unproven-reconciliation')
  assert.equal(g.status().state, 'unknown')
  assert.ok(g.status().failureHistory.includes('disconnect-failed'))
  evidence = { ...evidence, processExited: true }
  assert.equal((await g.reconcile()).state, 'closed')
  assert.equal(g.beginCall().ok, false)
  assert.ok(g.status().failureHistory.includes('disconnect-failed'))
  assert.equal((await g.start()).ok, true)
})

test('previous generations cannot be reused on wake, configure or reconcile', async () => {
  let evidence = { ...info(), authoritative: true, state: 'active', localConnected: true, registered: true }
  const g = await gate({ reconcile: async () => evidence })
  assert.equal((await g.configure(async () => ({ authoritative: true, localConnected: true, generation: 2, registered: true }))).ok, true)
  assert.equal((await g.configure(async () => ({ authoritative: true, localConnected: true, generation: 1, registered: true }))).ok, false)
  evidence = { ...evidence, generation: 1 }
  assert.equal((await g.reconcile()).ok, false)
  evidence = { ...evidence, generation: 2 }
  assert.equal((await g.reconcile()).ok, true)
  const h = await gate({ inspect: async () => info({ generation: 2 }), disconnect: async ({ generation }) => ({ authoritative: true, registered: false, generation, localDisconnected: true, processExited: true }), wake: async () => ({ authoritative: true, localConnected: true, generation: 1, registered: true }) })
  assert.equal((await h.configure(async () => ({ authoritative: true, localConnected: true, generation: 2, registered: true }))).ok, true)
  assert.equal((await h.close(2)).ok, true)
  assert.equal((await h.start()).ok, false); assert.equal(h.status().state, 'unknown')
})

test('all lifecycle successes require authoritative connection and registration proof', async () => {
  for (const result of [
    { authoritative: true, generation: 2, registered: true },
    { localConnected: true, generation: 2, registered: true },
    { authoritative: true, localConnected: true, generation: 2 },
  ]) {
    const g = await gate({ wake: async () => result }); await g.close(1)
    assert.equal((await g.start()).reason, 'unproven-wake'); assert.equal(g.status().state, 'unknown')
    const h = await gate(); assert.equal((await h.configure(async () => result)).reason, 'unproven-configuration')
    assert.equal(h.status().state, 'unknown')
  }
  for (const evidence of [
    { authoritative: true, generation: 1, localDisconnected: true, processExited: true },
    { generation: 1, localDisconnected: true, processExited: true, registered: false },
    { authoritative: true, generation: 1, localDisconnected: true, processExited: true, registered: true },
  ]) {
    const g = await gate({ disconnect: async () => evidence })
    assert.equal((await g.close(1)).reason, 'unproven-disconnect'); assert.equal(g.status().state, 'unknown')
  }
})

test('successful reconciliation clears current fault and bounds failure history', async () => {
  let good = true
  const g = await gate({ inspect: async () => { throw Error('lost') }, reconcile: async () => good ? { ...info(), authoritative: true, state: 'active', localConnected: true, registered: true } : null })
  await g.close(1); good = false
  for (let i = 0; i < 40; i++) await g.reconcile()
  assert.equal(g.status().failureHistory.length, 32)
  assert.equal(g.status().lastFailure, 'unproven-reconciliation')
  good = true; assert.equal((await g.reconcile()).ok, true)
  assert.equal(g.status().lastFailure, null); assert.equal(g.status().failureHistory.length, 32)
})

test('stale close does not disturb active state or an existing lease', async () => {
  let inspected = false
  const g = await gate({ inspect: async () => { inspected = true; return info() } })
  const lease = g.beginCall()
  assert.equal((await g.close(0)).reason, 'generation-changed')
  assert.equal(inspected, false)
  assert.equal(g.status().state, 'active')
  assert.equal(g.status().inFlight, 1)
  assert.equal(g.status().lastFailure, null)
  const other = g.beginCall(); assert.equal(other.ok, true)
  assert.equal(lease.release(), true); assert.equal(other.release(), true)
  assert.equal((await g.close(1)).ok, true)
})

test('shared session references block close until every lease releases', async () => {
  let inspections = 0; let disconnects = 0
  const g = await gate({
    inspect: async () => { inspections++; return info() },
    disconnect: async () => {
      disconnects++
      return { authoritative: true, registered: false, generation: 1, localDisconnected: true, processExited: true }
    },
  })
  const a = g.retainConsumer('session-a')
  const b = g.retainConsumer('session-b')
  const duplicate = g.retainConsumer('session-a')
  assert.equal(a.ok, true); assert.equal(a.generation, 1)
  assert.equal(b.ok, true); assert.equal(duplicate.ok, true)
  assert.equal(g.status().consumers, 2)
  assert.deepEqual(await g.close(1), { ok: false, reason: 'consumers' })
  assert.equal(g.status().state, 'active')
  assert.equal(a.release(), true); assert.equal(a.release(), false)
  assert.equal(g.status().consumers, 2)
  assert.deepEqual(await g.close(1), { ok: false, reason: 'consumers' })
  assert.equal(b.release(), true)
  assert.equal(g.status().consumers, 1)
  assert.deepEqual(await g.close(1), { ok: false, reason: 'consumers' })
  assert.equal(duplicate.release(), true)
  assert.equal(g.status().consumers, 0)
  assert.equal(a.release(), false); assert.equal(b.release(), false); assert.equal(duplicate.release(), false)
  assert.equal(inspections, 0); assert.equal(disconnects, 0)
  assert.equal(g.status().consumers, 0)
  assert.equal((await g.close(1)).ok, true)
  assert.equal(inspections, 1); assert.equal(disconnects, 1)
  assert.equal(g.retainConsumer('session-after-close').reason, 'not-admitted')
})

test('close rejects new session references during inspection, disable and after closure', async () => {
  const inspectWait = deferred(); const disconnectWait = deferred()
  const g = await gate({ inspect: () => inspectWait.promise, disconnect: () => disconnectWait.promise })
  const closing = g.close(1)
  assert.equal(g.retainConsumer('late-during-inspection').reason, 'not-admitted')
  inspectWait.resolve(info()); await new Promise(resolve => setImmediate(resolve))
  assert.equal(g.status().state, 'unknown')
  assert.equal(g.retainConsumer('late-during-disable').reason, 'not-admitted')
  disconnectWait.resolve({ authoritative: true, registered: false, generation: 1, localDisconnected: true, processExited: true })
  assert.equal((await closing).ok, true)
  assert.equal(g.retainConsumer('late-after-close').reason, 'not-admitted')
  assert.equal((await g.start()).ok, true)
  const admitted = g.retainConsumer('session-after-wake')
  assert.equal(admitted.ok, true); assert.equal(admitted.generation, 2)
  assert.equal(g.status().consumers, 1)
})

test('partial authority counts and closed evidence cannot drop retained references', async () => {
  let evidence = { ...info({ consumers: 0 }), authoritative: true, state: 'active', localConnected: true, registered: true }
  const g = await gate({ reconcile: async () => evidence })
  const lease = g.retainConsumer('session-a')
  assert.equal(lease.ok, true)
  assert.equal((await g.configure(async () => { throw Error('lost') })).reason, 'configuration-failed')
  assert.equal(g.status().state, 'unknown')
  assert.equal(g.retainConsumer('session-b').reason, 'not-admitted')
  assert.equal(g.beginCall().ok, false)
  assert.equal((await g.reconcile()).reason, 'unproven-reconciliation')
  assert.equal(g.status().state, 'unknown')
  evidence = { ...evidence, state: 'closed', localDisconnected: true, registered: false, processExited: true }
  assert.equal((await g.reconcile()).reason, 'unproven-reconciliation')
  evidence = { ...evidence, localConnected: false }
  assert.equal((await g.reconcile()).reason, 'unproven-reconciliation')
  assert.equal(g.status().state, 'unknown')
  assert.equal(lease.release(), true)
  assert.equal((await g.reconcile()).state, 'closed')
  assert.equal(g.status().consumers, 0)
  assert.equal(g.beginCall().ok, false)
})

test('consumer identities must be nonblank strings and leases are not minted while closed', async () => {
  const g = await gate()
  for (const invalid of [undefined, null, '', ' \t', 1, {}, []]) {
    assert.deepEqual(g.retainConsumer(invalid), { ok: false, reason: 'invalid-consumer' })
  }
  assert.equal(g.status().consumers, 0)
  const lease = g.retainConsumer('session-a'); assert.equal(lease.release(), true)
  await g.close(1)
  assert.equal(g.retainConsumer('session-b').reason, 'not-admitted')
})

test('untrusted accessors and proxies never escape or preserve admission', async () => {
  const accessor = object => Object.defineProperty(object, 'generation', { get() { throw Error('must not run') } })
  const changing = object => Object.defineProperty(object, 'generation', { get() { return Math.random() } })
  const proxy = object => new Proxy(object, { getOwnPropertyDescriptor() { throw Error('trap') } })
  for (const poison of [accessor, changing, proxy]) {
    const badInfo = () => poison(info())
    let disconnected = false
    const g = await gate({ inspect: badInfo, disconnect: async () => { disconnected = true } })
    assert.equal((await g.close(1)).ok, false)
    assert.equal(g.status().state, 'unknown'); assert.equal(g.beginCall().ok, false); assert.equal(disconnected, false)

    const r = createConnectionAdmissionGate({ generation: 1, inspect() {}, disconnect() {}, wake() {}, reconcile: () => poison({ ...info(), authoritative: true, state: 'active', localConnected: true, registered: true }) })
    assert.equal((await r.reconcile()).ok, false); assert.equal(r.status().state, 'unknown'); assert.equal(r.beginCall().ok, false)

    const d = await gate({ disconnect: () => poison({ authoritative: true, generation: 1, localDisconnected: true, registered: false, processExited: true }) })
    assert.equal((await d.close(1)).ok, false); assert.equal(d.status().state, 'unknown')

    const w = await gate({ wake: () => poison({ authoritative: true, generation: 2, localConnected: true, registered: true }) })
    assert.equal((await w.close(1)).ok, true)
    assert.equal((await w.start()).ok, false); assert.equal(w.status().state, 'unknown')

    const c = await gate()
    assert.equal((await c.configure(() => poison({ authoritative: true, generation: 2, localConnected: true, registered: true }))).ok, false)
    assert.equal(c.status().state, 'unknown'); assert.equal(c.beginCall().ok, false)
  }
})

test('generation capacity fails closed without forgetting prior generations', async () => {
  let evidence = { ...info(), authoritative: true, state: 'active', localConnected: true, registered: true }
  let brokenInspection = true; let wakeCalls = 0; let configureCalls = 0
  const g = await gate({
    reconcile: () => evidence,
    inspect: () => { if (brokenInspection) throw Error('lost'); return info({ generation: 1024 }) },
    disconnect: () => ({ authoritative: true, generation: 1024, localDisconnected: true, registered: false, processExited: true }),
    wake: () => { wakeCalls++; return { authoritative: true, generation: 1025, localConnected: true, registered: true } },
  })
  for (let generation = 2; generation <= 1024; generation++) {
    assert.equal((await g.configure(() => ({ authoritative: true, generation, localConnected: true, registered: true }))).ok, true)
  }
  assert.equal((await g.configure(() => { configureCalls++; return { authoritative: true, generation: 1025, localConnected: true, registered: true } })).reason, 'generation-capacity')
  assert.equal(configureCalls, 0); assert.equal(g.status().state, 'active')
  assert.equal((await g.close(1024)).ok, false)
  assert.equal(g.status().state, 'unknown')
  evidence = { ...evidence, generation: 1 }
  assert.equal((await g.reconcile()).ok, false)
  evidence = { ...evidence, generation: 1025 }
  assert.equal((await g.reconcile()).ok, false)
  evidence = { ...evidence, generation: 1024 }
  assert.equal((await g.reconcile()).ok, true)
  brokenInspection = false
  assert.equal((await g.close(1024)).ok, true)
  assert.equal((await g.start()).reason, 'generation-capacity')
  assert.equal(wakeCalls, 0); assert.equal(g.status().state, 'closed')
})
