import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessionActivityAdapter } from '../lib/session-activity-adapter.js';

function makeFeed({ epoch = 'host-1', seq = 0, active = [], onAttach = null } = {}) {
  return {
    attachCount: 0,
    detachCount: 0,
    handlers: null,
    attach(handlers) {
      this.attachCount += 1;
      this.handlers = handlers;
      if (onAttach) onAttach.call(this, handlers);
      return {
        epoch: this.epoch ?? epoch,
        seq: this.seq ?? seq,
        active: this.active ?? active,
        detach: () => { this.detachCount += 1; },
      };
    },
    emit(event) {
      this.handlers.onEvent(event);
    },
    fault() {
      this.handlers.onFault();
    },
  };
}

function ev(seq, phase, sessionId = 's1', token = 'turn-1', kind = 'turn', epoch = 'host-1') {
  return { seq, epoch, phase, sessionId, token, kind };
}

function active(sessionId, token, kind = 'turn') {
  return { sessionId, token, kind };
}

test('default adapter is disabled, never attaches, and refuses authorization', () => {
  const feed = makeFeed();
  const failures = [];
  const adapter = createSessionActivityAdapter({
    feed,
    onUnavailable: (failure) => failures.push(failure),
  });

  assert.equal(feed.attachCount, 0);
  assert.deepEqual(adapter.status(), {
    state: 'disabled',
    ready: false,
    enabled: false,
    reason: 'adapter-disabled',
    authorization: { allowed: false, reason: 'adapter-disabled' },
    session: null,
  });
  assert.deepEqual(adapter.activate('s1'), { allowed: false, reason: 'adapter-disabled' });
  assert.deepEqual(adapter.authorize('s1'), { allowed: false, reason: 'adapter-disabled' });
  assert.equal(adapter.status('s1').session, null);
  assert.deepEqual(failures, []);
  assert.throws(() => createSessionActivityAdapter({ enabled: 'yes' }), TypeError);
});

test('enabling without a supplied trusted feed stays unavailable and cannot create a grant', () => {
  const failures = [];
  const adapter = createSessionActivityAdapter({
    enabled: true,
    idleMs: 100,
    onUnavailable: (failure) => failures.push(failure),
  });

  const status = adapter.status();
  assert.equal(status.state, 'unavailable');
  assert.equal(status.ready, false);
  assert.equal(status.reason, 'activity-feed-unproven');
  assert.equal(status.session, null);
  assert.deepEqual(adapter.activate('s1'), { allowed: false, reason: 'activity-unknown' });
  assert.deepEqual(adapter.authorize('s1'), { allowed: false, reason: 'activity-unknown' });
  assert.deepEqual(adapter.status('s1').authorization, { allowed: false, reason: 'activity-unknown' });
  assert.deepEqual(failures, [{ code: 'activity-feed-unproven' }]);
});

test('bad attachment handshakes fail closed and clean up when possible', async () => {
  const throwing = createSessionActivityAdapter({
    enabled: true,
    feed: { attach() { throw new Error('listener failed'); } },
  });
  assert.equal(throwing.status().reason, 'activity-feed-attach-failed');
  assert.equal(throwing.authorize('s1').allowed, false);

  let lateDetach = 0;
  const asyncAdapter = createSessionActivityAdapter({
    enabled: true,
    feed: {
      attach() {
        return Promise.resolve({ detach: () => { lateDetach += 1; } });
      },
    },
  });
  assert.equal(asyncAdapter.status().reason, 'activity-feed-attach-not-synchronous');
  assert.equal(asyncAdapter.activate('s1').allowed, false);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(lateDetach, 1);

  const earlyFeed = makeFeed({
    onAttach(handlers) {
      handlers.onEvent(ev(1, 'begin'));
    },
  });
  const early = createSessionActivityAdapter({ enabled: true, feed: earlyFeed });
  assert.equal(early.status().reason, 'activity-feed-event-before-baseline');
  assert.equal(early.status().ready, false);
  assert.equal(earlyFeed.detachCount, 1);
  assert.equal(early.activate('s1').allowed, false);
});

test('atomic baseline adopts existing background work and idles only after the last end', () => {
  let clock = 0;
  const feed = makeFeed({
    seq: 12,
    active: [
      active('s1', 'turn-live', 'turn'),
      active('s1', 'job-live', 'job'),
      active('s2', 'turn-other', 'turn'),
    ],
  });
  const adapter = createSessionActivityAdapter({
    enabled: true,
    feed,
    idleMs: 100,
    now: () => clock,
  });

  assert.equal(feed.attachCount, 1);
  assert.equal(adapter.status().state, 'ready');
  assert.deepEqual(adapter.authorize('s1'), { allowed: false, reason: 'no-grant' });
  assert.deepEqual(adapter.activate('s1'), { allowed: true, reason: 'grant-active' });

  clock = 500;
  let status = adapter.status('s1');
  assert.equal(status.session.state, 'busy');
  assert.equal(status.session.busy, 2);
  assert.equal(status.session.expiresAt, null);
  assert.deepEqual(status.authorization, { allowed: true, reason: 'grant-active' });

  feed.emit(ev(13, 'end', 's1', 'turn-live', 'turn'));
  assert.equal(adapter.status('s1').session.busy, 1);
  assert.equal(adapter.authorize('s1').allowed, true);

  clock = 600;
  feed.emit(ev(14, 'end', 's1', 'job-live', 'job'));
  status = adapter.status('s1');
  assert.equal(status.session.state, 'idle');
  assert.equal(status.session.busy, 0);
  assert.equal(status.session.expiresAt, 700);
  assert.deepEqual(status.authorization, { allowed: true, reason: 'grant-active' });

  clock = 699;
  assert.equal(adapter.authorize('s1').allowed, true);
  clock = 700;
  assert.deepEqual(adapter.authorize('s1'), { allowed: false, reason: 'grant-expired' });
  assert.equal(adapter.status('s1').session.state, 'expired');
  assert.deepEqual(adapter.activate('s1'), { allowed: false, reason: 'grant-expired' });
  assert.equal(adapter.status('s2').session, null);
});

test('a sequence gap latches unavailable, detaches, and ignores late callbacks', () => {
  const feed = makeFeed({ seq: 0 });
  const failures = [];
  const adapter = createSessionActivityAdapter({
    enabled: true,
    feed,
    idleMs: 100,
    now: () => 0,
    onUnavailable: (failure) => failures.push(failure),
  });

  assert.equal(adapter.activate('s1').allowed, true);
  feed.emit(ev(1, 'begin', 's1', 'turn-1', 'turn'));
  assert.equal(adapter.status('s1').session.busy, 1);

  // seq 2 is missing, as when a background job begin was dropped.
  feed.emit(ev(3, 'begin', 's1', 'job-1', 'job'));
  const status = adapter.status();
  assert.equal(status.state, 'unavailable');
  assert.equal(status.ready, false);
  assert.equal(status.reason, 'activity-sequence-gap');
  assert.equal(status.session, null);
  assert.deepEqual(adapter.authorize('s1'), { allowed: false, reason: 'activity-unknown' });
  assert.deepEqual(failures, [{ code: 'activity-sequence-gap' }]);
  assert.equal(feed.detachCount, 1);

  // Late and out-of-order callbacks cannot recover the instance.
  feed.emit(ev(2, 'begin', 's1', 'job-1', 'job'));
  feed.emit(ev(4, 'end', 's1', 'turn-1', 'turn'));
  assert.equal(adapter.status().state, 'unavailable');
  assert.equal(adapter.status().reason, 'activity-sequence-gap');
  assert.equal(adapter.authorize('s1').allowed, false);
  assert.equal(adapter.activate('s1').allowed, false);
});

const badEventCases = [
  {
    name: 'duplicate sequence number',
    events: [ev(1, 'begin'), ev(1, 'end')],
    reason: 'activity-sequence-gap',
  },
  {
    name: 'out-of-order first event',
    events: [ev(2, 'begin')],
    reason: 'activity-sequence-gap',
  },
  {
    name: 'end with missing begin',
    events: [ev(1, 'end', 's1', 'ghost-job', 'job')],
    reason: 'activity-policy-rejected',
  },
  {
    name: 'end kind does not match the begun kind',
    events: [ev(1, 'begin', 's1', 'job-1', 'job'), ev(2, 'end', 's1', 'job-1', 'turn')],
    reason: 'activity-kind-mismatch',
  },
  {
    name: 'background job without an owning session',
    events: [ev(1, 'begin', null, 'job-1', 'job')],
    reason: 'invalid-activity-event',
  },
  {
    name: 'unreviewed activity family',
    events: [ev(1, 'begin', 's1', 'x-1', 'mystery')],
    reason: 'invalid-activity-event',
  },
  {
    name: 'reused activity token',
    events: [ev(1, 'begin', 's1', 'x-1'), ev(2, 'end', 's1', 'x-1'), ev(3, 'begin', 's1', 'x-1')],
    reason: 'activity-policy-rejected',
  },
  {
    name: 'second end for the same token',
    events: [ev(1, 'begin', 's1', 'x-1'), ev(2, 'end', 's1', 'x-1'), ev(3, 'end', 's1', 'x-1')],
    reason: 'activity-policy-rejected',
  },
  {
    name: 'event from another feed epoch',
    events: [ev(1, 'begin', 's1', 'x-1', 'turn', 'host-2')],
    reason: 'activity-epoch-changed',
  },
];

for (const item of badEventCases) {
  test(`${item.name} latches unavailable and revokes admission`, () => {
    const feed = makeFeed({ seq: 0 });
    const adapter = createSessionActivityAdapter({
      enabled: true,
      feed,
      idleMs: 100,
      now: () => 0,
    });
    assert.equal(adapter.activate('s1').allowed, true);

    for (const event of item.events) feed.emit(event);

    assert.equal(adapter.status().state, 'unavailable');
    assert.equal(adapter.status().reason, item.reason);
    assert.equal(adapter.status().session, null);
    assert.deepEqual(adapter.authorize('s1'), { allowed: false, reason: 'activity-unknown' });
    assert.deepEqual(adapter.activate('s1'), { allowed: false, reason: 'activity-unknown' });
    assert.equal(feed.detachCount, 1);
  });
}

test('feed faults latch once, survive a throwing hook, and never infer idle', () => {
  const feed = makeFeed();
  const failures = [];
  const adapter = createSessionActivityAdapter({
    enabled: true,
    feed,
    idleMs: 100,
    now: () => 0,
    onUnavailable(failure) {
      failures.push(failure);
      throw new Error('revocation hook failed');
    },
  });
  assert.equal(adapter.activate('s1').allowed, true);

  feed.fault();
  feed.fault();
  feed.emit(ev(1, 'begin'));

  assert.equal(adapter.status().state, 'unavailable');
  assert.equal(adapter.status().reason, 'activity-feed-fault');
  assert.equal(adapter.status().session, null);
  assert.equal(adapter.authorize('s1').allowed, false);
  assert.deepEqual(failures, [{ code: 'activity-feed-fault' }]);
  assert.equal(feed.detachCount, 1);
});

test('baseline activity kinds are retained so a wrong-kind end cannot clear background work', () => {
  const feed = makeFeed({ seq: 5, active: [active('s1', 'job-1', 'job')] });
  const adapter = createSessionActivityAdapter({
    enabled: true,
    feed,
    idleMs: 100,
    now: () => 0,
  });
  assert.equal(adapter.activate('s1').allowed, true);

  feed.emit(ev(6, 'end', 's1', 'job-1', 'turn'));
  assert.equal(adapter.status().state, 'unavailable');
  assert.equal(adapter.status().reason, 'activity-kind-mismatch');
  assert.equal(adapter.status().session, null);
  assert.equal(adapter.authorize('s1').allowed, false);
  assert.equal(feed.detachCount, 1);
});

test('reentrant fault from a baseline getter cannot be overwritten by baseline success', () => {
  let handlers;
  let detachCount = 0;
  const failures = [];
  const feed = {
    attach(registered) {
      handlers = registered;
      return {
        epoch: 'host-1',
        seq: 0,
        get active() {
          handlers.onFault();
          return [active('s1', 'turn-1')];
        },
        detach() {
          detachCount += 1;
        },
      };
    },
  };
  const adapter = createSessionActivityAdapter({
    enabled: true,
    feed,
    idleMs: 100,
    now: () => 0,
    onUnavailable: (failure) => failures.push(failure),
  });

  assert.equal(adapter.status().state, 'unavailable');
  assert.equal(adapter.status().ready, false);
  assert.equal(adapter.status().reason, 'activity-feed-fault');
  assert.equal(adapter.status().session, null);
  assert.equal(adapter.authorize('s1').allowed, false);
  assert.equal(adapter.activate('s1').allowed, false);
  assert.equal(detachCount, 1);
  assert.deepEqual(failures, [{ code: 'activity-feed-fault' }]);
});

test('reentrant fault while adopting baseline activity cannot be overwritten', () => {
  let handlers;
  let detachCount = 0;
  let fireDuringBaseline = true;
  const feed = {
    attach(registered) {
      handlers = registered;
      return {
        epoch: 'host-1',
        seq: 0,
        active: [active('s1', 'turn-1')],
        detach() {
          detachCount += 1;
        },
      };
    },
  };
  const adapter = createSessionActivityAdapter({
    enabled: true,
    feed,
    idleMs: 100,
    now() {
      if (fireDuringBaseline) {
        fireDuringBaseline = false;
        handlers.onFault();
      }
      return 0;
    },
  });

  assert.equal(adapter.status().state, 'unavailable');
  assert.equal(adapter.status().ready, false);
  assert.equal(adapter.status().reason, 'activity-feed-fault');
  assert.equal(adapter.status().session, null);
  assert.equal(adapter.authorize('s1').allowed, false);
  assert.equal(adapter.activate('s1').allowed, false);
  assert.equal(detachCount, 1);
});

test('reentrant fault from clock-driven policy calls cannot return stale success', () => {
  for (const operation of ['activate', 'authorize', 'status']) {
    let clock = 0;
    let hook = null;
    const feed = makeFeed({ active: [active('s1', 'turn-live')] });
    const adapter = createSessionActivityAdapter({
      enabled: true,
      feed,
      idleMs: 100,
      now() {
        if (hook) hook();
        return clock;
      },
    });
    if (operation !== 'activate') {
      assert.equal(adapter.activate('s1').allowed, true, operation);
    }
    hook = () => feed.fault();
    clock = 10;

    const result = operation === 'activate'
      ? adapter.activate('s1')
      : operation === 'authorize'
        ? adapter.authorize('s1')
        : adapter.status('s1');

    assert.equal(adapter.status().state, 'unavailable', operation);
    assert.equal(adapter.status().reason, 'activity-feed-fault', operation);
    assert.equal(adapter.status().ready, false, operation);
    assert.equal(adapter.status().session, null, operation);
    if (operation === 'status') {
      assert.equal(result.ready, false, operation);
      assert.equal(result.session, null, operation);
      assert.deepEqual(result.authorization, { allowed: false, reason: 'activity-unknown' }, operation);
    } else {
      assert.deepEqual(result, { allowed: false, reason: 'activity-unknown' }, operation);
    }
    assert.equal(feed.detachCount, 1, operation);
  }
});

test('same-sequence reentrant event during processing permanently latches unavailable', () => {
  let handlers;
  let reenter = false;
  let nested = 0;
  const failures = [];
  const feed = {
    attach(registered) {
      handlers = registered;
      return {
        epoch: 'host-1',
        seq: 0,
        active: [],
        detach() {},
      };
    },
  };
  const adapter = createSessionActivityAdapter({
    enabled: true,
    feed,
    idleMs: 100,
    now() {
      if (reenter) {
        reenter = false;
        nested += 1;
        handlers.onEvent(ev(1, 'begin', 's2', 'turn-2', 'turn'));
      }
      return 0;
    },
    onUnavailable: (failure) => failures.push(failure),
  });
  assert.equal(adapter.activate('s1').allowed, true);

  reenter = true;
  handlers.onEvent(ev(1, 'begin', 's1', 'turn-1', 'turn'));

  assert.equal(nested, 1);
  assert.equal(adapter.status().state, 'unavailable');
  assert.equal(adapter.status().ready, false);
  assert.equal(adapter.status().reason, 'activity-reentrant-event');
  assert.equal(adapter.status().session, null);
  assert.equal(adapter.authorize('s1').allowed, false);
  assert.equal(adapter.activate('s2').allowed, false);
  assert.deepEqual(failures, [{ code: 'activity-reentrant-event' }]);
});

test('baseline uses a bounded index snapshot and never invokes custom iterators', () => {
  let iteratorCalls = 0;
  const list = [active('s1', 'turn-1'), active('s1', 'job-1', 'job')];
  Object.defineProperty(list, Symbol.iterator, {
    value() {
      iteratorCalls += 1;
      let next = 0;
      return {
        next() {
          iteratorCalls += 1;
          if (next < 2) {
            next += 1;
            return { done: false, value: active('s1', `injected-${next}`, 'job') };
          }
          return { done: true };
        },
      };
    },
  });
  const feed = makeFeed({ seq: 5, active: list });
  const adapter = createSessionActivityAdapter({
    enabled: true,
    feed,
    idleMs: 100,
    now: () => 0,
  });

  assert.equal(iteratorCalls, 0);
  assert.equal(adapter.status().state, 'ready');
  assert.equal(adapter.activate('s1').allowed, true);
  assert.equal(adapter.status('s1').session.busy, 2);
  feed.emit(ev(6, 'end', 's1', 'turn-1', 'turn'));
  feed.emit(ev(7, 'end', 's1', 'job-1', 'job'));
  assert.equal(adapter.status('s1').session.busy, 0);
  assert.equal(adapter.status('s1').session.state, 'idle');
  assert.equal(iteratorCalls, 0);
});

test('baseline enforces a strict length bound and rejects unusable array lengths', () => {
  const oversized = createSessionActivityAdapter({
    enabled: true,
    feed: makeFeed({ active: new Array(10001) }),
  });
  assert.equal(oversized.status().state, 'unavailable');
  assert.equal(oversized.status().reason, 'invalid-activity-baseline');

  let indexed = 0;
  const descriptor = active('s1', 'turn-1');
  const badLength = new Proxy([], {
    get(target, property, receiver) {
      if (property === 'length') return undefined;
      if (property === Symbol.iterator) {
        return function* iterator() {
          yield descriptor;
        };
      }
      if (property === '0') indexed += 1;
      return Reflect.get(target, property, receiver);
    },
  });
  const adapter = createSessionActivityAdapter({
    enabled: true,
    feed: makeFeed({ active: badLength }),
  });
  assert.equal(adapter.status().state, 'unavailable');
  assert.equal(adapter.status().reason, 'invalid-activity-baseline');
  assert.equal(indexed, 0);
  assert.equal(adapter.authorize('s1').allowed, false);
});

test('baseline index getter reentry stops the snapshot immediately', () => {
  let handlers;
  let secondReads = 0;
  const list = new Array(2);
  Object.defineProperty(list, '0', {
    get() {
      handlers.onFault();
      return active('s1', 'turn-1');
    },
  });
  Object.defineProperty(list, '1', {
    get() {
      secondReads += 1;
      return active('s2', 'turn-2');
    },
  });
  const feed = {
    attach(registered) {
      handlers = registered;
      return {
        epoch: 'host-1',
        seq: 0,
        active: list,
        detach() {},
      };
    },
  };
  const adapter = createSessionActivityAdapter({
    enabled: true,
    feed,
    idleMs: 100,
    now: () => 0,
  });

  assert.equal(adapter.status().state, 'unavailable');
  assert.equal(adapter.status().reason, 'activity-feed-fault');
  assert.equal(secondReads, 0);
  assert.equal(adapter.activate('s1').allowed, false);
});

test('rejecting async cleanup and notification promises are absorbed', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    let handlers;
    let detachCount = 0;
    const feed = {
      attach(registered) {
        handlers = registered;
        return {
          epoch: 'host-1',
          seq: 0,
          active: [],
          detach() {
            detachCount += 1;
            return Promise.reject(new Error('detach rejected'));
          },
        };
      },
    };
    const adapter = createSessionActivityAdapter({
      enabled: true,
      feed,
      idleMs: 100,
      now: () => 0,
      onUnavailable() {
        return Promise.reject(new Error('notification rejected'));
      },
    });
    assert.equal(adapter.status().state, 'ready');

    handlers.onFault();
    assert.equal(adapter.status().state, 'unavailable');
    assert.equal(adapter.status().reason, 'activity-feed-fault');
    assert.equal(detachCount, 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);

    let lateDetachCount = 0;
    const asyncAdapter = createSessionActivityAdapter({
      enabled: true,
      feed: {
        attach() {
          return Promise.resolve({
            detach() {
              lateDetachCount += 1;
              return Promise.reject(new Error('late detach rejected'));
            },
          });
        },
      },
    });
    assert.equal(asyncAdapter.status().reason, 'activity-feed-attach-not-synchronous');
    assert.equal(asyncAdapter.activate('s1').allowed, false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(lateDetachCount, 1);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('malformed baselines fail closed before any authorization is possible', () => {
  const descriptor = active('s1', 'turn-1');
  const cases = [
    { name: 'missing attachment', attachment: null, reason: 'invalid-activity-baseline' },
    {
      name: 'missing active snapshot',
      attachment: { epoch: 'host-1', seq: 0, detach() {} },
      reason: 'invalid-activity-baseline',
    },
    {
      name: 'duplicate active tokens',
      attachment: { epoch: 'host-1', seq: 0, active: [descriptor, { ...descriptor }], detach() {} },
      reason: 'invalid-activity-baseline',
    },
    {
      name: 'unreviewed active kind',
      attachment: {
        epoch: 'host-1',
        seq: 0,
        active: [{ ...descriptor, kind: 'mystery' }],
        detach() {},
      },
      reason: 'invalid-activity-baseline',
    },
    {
      name: 'missing detach',
      attachment: { epoch: 'host-1', seq: 0, active: [] },
      reason: 'invalid-activity-baseline',
    },
    {
      name: 'unsafe sequence number',
      attachment: { epoch: 'host-1', seq: Number.MAX_SAFE_INTEGER, active: [], detach() {} },
      reason: 'invalid-activity-baseline',
    },
  ];

  for (const item of cases) {
    const adapter = createSessionActivityAdapter({
      enabled: true,
      idleMs: 100,
      feed: { attach: () => item.attachment },
    });
    assert.equal(adapter.status().state, 'unavailable', item.name);
    assert.equal(adapter.status().reason, item.reason, item.name);
    assert.equal(adapter.status().ready, false, item.name);
    assert.equal(adapter.authorize('s1').allowed, false, item.name);
    assert.equal(adapter.activate('s1').allowed, false, item.name);
  }
});

test('disposal detaches and permanently refuses authorization', () => {
  const feed = makeFeed();
  const adapter = createSessionActivityAdapter({
    enabled: true,
    feed,
    idleMs: 100,
    now: () => 0,
  });
  assert.equal(adapter.activate('s1').allowed, true);

  adapter.dispose();
  assert.equal(adapter.status().state, 'disposed');
  assert.equal(adapter.status().ready, false);
  assert.equal(adapter.status().reason, 'adapter-disposed');
  assert.equal(adapter.status().session, null);
  assert.deepEqual(adapter.authorize('s1'), { allowed: false, reason: 'adapter-disposed' });
  assert.deepEqual(adapter.activate('s1'), { allowed: false, reason: 'adapter-disposed' });
  assert.equal(feed.detachCount, 1);

  feed.emit(ev(1, 'begin', 's1', 'turn-1'));
  adapter.dispose();
  assert.equal(feed.detachCount, 1);
  assert.equal(adapter.status().state, 'disposed');
});

test('invalid caller session ids are denied without poisoning a ready adapter', () => {
  const adapter = createSessionActivityAdapter({
    enabled: true,
    feed: makeFeed(),
    idleMs: 100,
    now: () => 0,
  });
  assert.deepEqual(adapter.activate(''), { allowed: false, reason: 'invalid-session' });
  assert.deepEqual(adapter.authorize(null), { allowed: false, reason: 'invalid-session' });
  assert.equal(adapter.status(42).session, null);
  assert.equal(adapter.status(42).authorization.reason, 'invalid-session');
  assert.equal(adapter.status().state, 'ready');
  assert.equal(adapter.activate('s1').allowed, true);
});
