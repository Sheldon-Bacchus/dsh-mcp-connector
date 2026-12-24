/**
 * Fail-closed boundary between host session activity and the idle policy.
 *
 * DSH 0.3.0-rc.2 does not expose an activity feed with a host-guaranteed
 * complete stream or an atomic cross-service snapshot. This module therefore
 * does not attach to the live host APIs. It is disabled by default and only
 * accepts a feed supplied by an integration that owns the host event source
 * and takes responsibility for these trust prerequisites:
 *
 *   - an epoch and a last-delivered global sequence number in an atomic
 *     baseline together with every activity active at that point;
 *   - every later activity (turn, tool, subagent, job, schedule, maintenance)
 *     for every owner session with the next sequence number, with no gaps,
 *     duplicates or reordering;
 *   - a fault callback for listener interruption, coverage loss, or activity
 *     that cannot be attributed to one session (for example an unowned job).
 *
 * This is a trust precondition, not something the adapter authenticates or
 * proves. The checks below only reject protocol inconsistencies visible after
 * the baseline; they cannot establish that the feed is truthful or complete,
 * and a host that silently never reports an activity looks the same as an
 * idle one. A feed without that host guarantee is not evidence of idleness
 * and must not be enabled. Any detected violation permanently latches this
 * adapter instance to `unavailable`; there is no recovery or timer-based idle
 * inference. `onUnavailable` is only a notification hook for the eventual
 * integration owner (for example, to revoke host grants); this module does
 * not revoke host authorization and is not wired into the plugin.
 */

import { createSessionIdlePolicy } from './session-idle-policy.js';

export const SESSION_ACTIVITY_ADAPTER_STATES = Object.freeze({
  DISABLED: 'disabled',
  UNAVAILABLE: 'unavailable',
  READY: 'ready',
  DISPOSED: 'disposed',
});

/** Unknown families must fail closed until their ownership is reviewed. */
export const SESSION_ACTIVITY_KINDS = Object.freeze([
  'turn',
  'tool',
  'subagent',
  'job',
  'schedule',
  'maintenance',
]);

const ACTIVITY_KIND_SET = new Set(SESSION_ACTIVITY_KINDS);
const MAX_ID_LENGTH = 256;
const MAX_EPOCH_LENGTH = 128;
const MAX_BASELINE_ACTIVE = 8192;

const REASON = Object.freeze({
  NOT_ENABLED: 'adapter-disabled',
  FEED_UNPROVEN: 'activity-feed-unproven',
  FEED_ATTACH_FAILED: 'activity-feed-attach-failed',
  FEED_NOT_SYNC: 'activity-feed-attach-not-synchronous',
  FEED_EARLY_EVENT: 'activity-feed-event-before-baseline',
  FEED_FAULT: 'activity-feed-fault',
  INVALID_BASELINE: 'invalid-activity-baseline',
  INVALID_EVENT: 'invalid-activity-event',
  EPOCH_CHANGED: 'activity-epoch-changed',
  SEQUENCE_GAP: 'activity-sequence-gap',
  KIND_MISMATCH: 'activity-kind-mismatch',
  REENTRANT_EVENT: 'activity-reentrant-event',
  POLICY_REJECTED: 'activity-policy-rejected',
  POLICY_ERROR: 'idle-policy-error',
  DISPOSED: 'adapter-disposed',
});

function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

function isSessionId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;
}

function isToken(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;
}

function isEpoch(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_EPOCH_LENGTH;
}

function isSeq(value) {
  return Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER;
}

function denied(reason) {
  return { allowed: false, reason };
}

function allowed(reason) {
  return { allowed: true, reason };
}

function absorbRejection(value) {
  try {
    // Cleanup and notification hooks may return promises; they are advisory
    // and cannot change the latched state or escape as unhandled rejections.
    Promise.resolve(value).catch(() => {});
  } catch {
    // Non-standard thenables cannot affect the adapter either.
  }
}

/**
 * @param {object} [options]
 * @param {boolean} [options.enabled=false] Must be literally true to attach a feed.
 * @param {object|null} [options.feed=null] Synchronous feed whose completeness
 *   is guaranteed by the supplying host integration, not by this adapter.
 * @param {number|null} [options.idleMs] Passed to the idle policy.
 * @param {() => number} [options.now] Passed to the idle policy.
 * @param {(failure: { code: string }) => void} [options.onUnavailable]
 */
export function createSessionActivityAdapter({
  enabled = false,
  feed = null,
  idleMs,
  now,
  onUnavailable = null,
} = {}) {
  if (onUnavailable !== null && typeof onUnavailable !== 'function') {
    throw new TypeError('onUnavailable must be a function');
  }
  if (enabled !== true && enabled !== false) {
    throw new TypeError('enabled must be a boolean');
  }

  // Only pass explicitly supplied options so the policy keeps its defaults.
  const policyOptions = {};
  if (idleMs !== undefined) policyOptions.idleMs = idleMs;
  if (now !== undefined) policyOptions.now = now;
  const policy = createSessionIdlePolicy(policyOptions);

  const isEnabled = enabled === true;
  let state = isEnabled ? 'initializing' : SESSION_ACTIVITY_ADAPTER_STATES.DISABLED;
  let reasonCode = isEnabled ? REASON.FEED_UNPROVEN : REASON.NOT_ENABLED;
  let baselineEpoch = null;
  let expectedSeq = null;
  const activeKinds = new Map();
  let detachFn = null;
  let feedStopped = false;
  let processingEvent = false;

  function stopFeed() {
    if (feedStopped || typeof detachFn !== 'function') return;
    feedStopped = true;
    try {
      absorbRejection(detachFn());
    } catch {
      // A failing teardown cannot make an untrusted feed safe or recover it.
    }
  }

  function notifyUnavailable() {
    if (typeof onUnavailable !== 'function') return;
    try {
      absorbRejection(onUnavailable({ code: reasonCode }));
    } catch {
      // Integration callbacks cannot alter the latched state.
    }
  }

  function latchUnavailable(code) {
    if (state === SESSION_ACTIVITY_ADAPTER_STATES.UNAVAILABLE
      || state === SESSION_ACTIVITY_ADAPTER_STATES.DISPOSED) return;
    state = SESSION_ACTIVITY_ADAPTER_STATES.UNAVAILABLE;
    reasonCode = code;
    stopFeed();
    notifyUnavailable();
  }

  function acceptEvent(event) {
    if (processingEvent) {
      latchUnavailable(REASON.REENTRANT_EVENT);
      return;
    }
    processingEvent = true;
    try {
      if (!isRecord(event)) {
        latchUnavailable(REASON.INVALID_EVENT);
        return;
      }
      // Snapshot once: getters may re-enter the feed callbacks.
      const { seq, epoch, phase, sessionId, token, kind } = event;
      if (!isSeq(seq)
        || !isSessionId(sessionId)
        || !isToken(token)
        || !ACTIVITY_KIND_SET.has(kind)
        || (phase !== 'begin' && phase !== 'end')) {
        latchUnavailable(REASON.INVALID_EVENT);
        return;
      }
      if (!isEpoch(epoch) || epoch !== baselineEpoch) {
        latchUnavailable(REASON.EPOCH_CHANGED);
        return;
      }
      if (seq !== expectedSeq) {
        latchUnavailable(REASON.SEQUENCE_GAP);
        return;
      }
      if (state !== SESSION_ACTIVITY_ADAPTER_STATES.READY) return;

      const key = JSON.stringify([sessionId, token]);
      if (phase === 'begin') {
        policy.begin(sessionId, token);
        if (state !== SESSION_ACTIVITY_ADAPTER_STATES.READY) return;
        activeKinds.set(key, kind);
      } else {
        const startedKind = activeKinds.get(key);
        if (startedKind !== undefined && startedKind !== kind) {
          latchUnavailable(REASON.KIND_MISMATCH);
          return;
        }
        policy.end(sessionId, token);
        if (state !== SESSION_ACTIVITY_ADAPTER_STATES.READY) return;
        activeKinds.delete(key);
      }
      expectedSeq = seq + 1;
    } catch {
      // Includes duplicate/unmatched tokens, capacity, and clock failures.
      latchUnavailable(REASON.POLICY_REJECTED);
    } finally {
      processingEvent = false;
    }
  }

  function attachFeed() {
    if (!isEnabled) return;
    let feedApi;
    try {
      feedApi = feed !== null && typeof feed.attach === 'function' ? feed : null;
    } catch {
      feedApi = null;
    }
    if (!feedApi) {
      latchUnavailable(REASON.FEED_UNPROVEN);
      return;
    }

    let attached;
    try {
      attached = feedApi.attach({
        onEvent(event) {
          if (state === SESSION_ACTIVITY_ADAPTER_STATES.DISPOSED) return;
          if (state !== SESSION_ACTIVITY_ADAPTER_STATES.READY) {
            if (state === 'initializing') latchUnavailable(REASON.FEED_EARLY_EVENT);
            return;
          }
          acceptEvent(event);
        },
        onFault() {
          if (state === SESSION_ACTIVITY_ADAPTER_STATES.READY || state === 'initializing') {
            latchUnavailable(REASON.FEED_FAULT);
          }
        },
      });
    } catch {
      latchUnavailable(REASON.FEED_ATTACH_FAILED);
      return;
    }

    try {
      if (isRecord(attached) && typeof attached.then === 'function') {
        Promise.resolve(attached).then((late) => {
          try {
            if (isRecord(late) && typeof late.detach === 'function') {
              absorbRejection(late.detach());
            }
          } catch {
            // Best-effort cleanup of an unsupported asynchronous attachment.
          }
        }, () => {}).catch(() => {});
        latchUnavailable(REASON.FEED_NOT_SYNC);
        return;
      }
      if (isRecord(attached) && typeof attached.detach === 'function') {
        const target = attached;
        detachFn = () => target.detach();
      }
    } catch {
      // Invalid attachments are handled below without trusting property access.
    }

    if (state !== 'initializing') {
      // A fault or early event already latched a permanent failure.
      stopFeed();
      return;
    }

    try {
      if (!isRecord(attached)) {
        latchUnavailable(REASON.INVALID_BASELINE);
        return;
      }

      // Snapshot every baseline field once. A getter may synchronously fault
      // or dispose the adapter; no later check may revive it to `ready`.
      const epoch = attached.epoch;
      const seq = attached.seq;
      const active = attached.active;
      if (state !== 'initializing') return;
      const length = active !== null && typeof active === 'object'
        ? (Array.isArray(active) ? active.length : undefined)
        : undefined;
      if (!isEpoch(epoch)
        || !isSeq(seq)
        || !Array.isArray(active)
        || !Number.isSafeInteger(length)
        || length < 0
        || length > MAX_BASELINE_ACTIVE
        || typeof detachFn !== 'function') {
        latchUnavailable(REASON.INVALID_BASELINE);
        return;
      }

      // Use a bounded numeric index walk rather than `for...of`. Custom array
      // iterators must never be consulted, and every read is guarded so a
      // getter that faults, disposes, or re-enters cannot keep the snapshot
      // alive or revive the adapter later.
      const prepared = [];
      const seen = new Set();
      for (let index = 0; index < length; index += 1) {
        if (state !== 'initializing') return;
        const item = active[index];
        if (state !== 'initializing') return;
        if (!isRecord(item)) {
          latchUnavailable(REASON.INVALID_BASELINE);
          return;
        }
        const { sessionId, token, kind } = item;
        if (!isSessionId(sessionId) || !isToken(token) || !ACTIVITY_KIND_SET.has(kind)) {
          latchUnavailable(REASON.INVALID_BASELINE);
          return;
        }
        const key = JSON.stringify([sessionId, token]);
        if (seen.has(key)) {
          latchUnavailable(REASON.INVALID_BASELINE);
          return;
        }
        seen.add(key);
        prepared.push({ sessionId, token, kind, key });
      }

      if (state !== 'initializing') return;
      if (active.length !== length) {
        latchUnavailable(REASON.INVALID_BASELINE);
        return;
      }
      if (state !== 'initializing') return;
      for (let index = 0; index < prepared.length; index += 1) {
        const item = prepared[index];
        policy.begin(item.sessionId, item.token);
        if (state !== 'initializing') return;
        activeKinds.set(item.key, item.kind);
      }
      if (state !== 'initializing') return;

      baselineEpoch = epoch;
      expectedSeq = seq + 1;
      state = SESSION_ACTIVITY_ADAPTER_STATES.READY;
      reasonCode = null;
    } catch {
      latchUnavailable(REASON.POLICY_REJECTED);
    }
  }

  attachFeed();

  function notReadyDecision() {
    if (state === SESSION_ACTIVITY_ADAPTER_STATES.DISABLED) {
      return denied(REASON.NOT_ENABLED);
    }
    if (state === SESSION_ACTIVITY_ADAPTER_STATES.DISPOSED) {
      return denied(REASON.DISPOSED);
    }
    return denied('activity-unknown');
  }

  function decisionFromSession(session) {
    if (!session) return denied('no-grant');
    if (session.state === 'unknown') return denied('activity-unknown');
    if (session.active !== true) {
      return denied(session.state === 'expired' ? 'grant-expired' : 'grant-inactive');
    }
    return allowed('grant-active');
  }

  function sessionDecision(sessionId) {
    if (!isSessionId(sessionId)) return denied('invalid-session');
    if (state !== SESSION_ACTIVITY_ADAPTER_STATES.READY) return notReadyDecision();

    let session;
    try {
      session = policy.status(sessionId);
    } catch {
      latchUnavailable(REASON.POLICY_ERROR);
      return denied('activity-unknown');
    }
    if (state !== SESSION_ACTIVITY_ADAPTER_STATES.READY) return notReadyDecision();
    return decisionFromSession(session);
  }

  function notReadyStatus() {
    return {
      state,
      ready: false,
      enabled: isEnabled,
      reason: reasonCode,
      authorization: notReadyDecision(),
      session: null,
    };
  }

  return {
    /** Admit a new authorization/grant activation; refused unless ready. */
    activate(sessionId) {
      if (!isSessionId(sessionId)) return denied('invalid-session');
      if (state !== SESSION_ACTIVITY_ADAPTER_STATES.READY) return notReadyDecision();

      let activated;
      try {
        activated = policy.activate(sessionId);
      } catch {
        latchUnavailable(REASON.POLICY_ERROR);
        return denied('activity-unknown');
      }
      if (state !== SESSION_ACTIVITY_ADAPTER_STATES.READY) return notReadyDecision();
      return activated ? allowed('grant-active') : denied('grant-expired');
    },

    /** Fail closed unless activity is known and the grant is still active. */
    authorize(sessionId) {
      return sessionDecision(sessionId);
    },

    /**
     * With a session id, expose policy state only while the activity feed is
     * ready. Without one, report only adapter readiness.
     */
    status(sessionId) {
      if (state !== SESSION_ACTIVITY_ADAPTER_STATES.READY) {
        return notReadyStatus();
      }
      if (sessionId === undefined) {
        return {
          state,
          ready: true,
          enabled: isEnabled,
          reason: null,
          authorization: null,
          session: null,
        };
      }
      if (!isSessionId(sessionId)) {
        return {
          state,
          ready: true,
          enabled: isEnabled,
          reason: null,
          authorization: denied('invalid-session'),
          session: null,
        };
      }

      let session;
      try {
        session = policy.status(sessionId);
      } catch {
        latchUnavailable(REASON.POLICY_ERROR);
        return notReadyStatus();
      }
      if (state !== SESSION_ACTIVITY_ADAPTER_STATES.READY) return notReadyStatus();
      const authorization = decisionFromSession(session);
      return {
        state,
        ready: true,
        enabled: isEnabled,
        reason: null,
        authorization,
        session: session ? { ...session } : null,
      };
    },

    /** Stop consuming the feed. A disposed adapter can never become ready. */
    dispose() {
      if (state === SESSION_ACTIVITY_ADAPTER_STATES.DISPOSED) return;
      state = SESSION_ACTIVITY_ADAPTER_STATES.DISPOSED;
      reasonCode = REASON.DISPOSED;
      stopFeed();
    },
  };
}
