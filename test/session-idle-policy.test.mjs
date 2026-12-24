import { test } from "node:test";
import assert from "node:assert/strict";
import { createSessionIdlePolicy } from "../lib/session-idle-policy.js";

test("idle begins when the last overlapping activity finishes", () => {
  let clock = 0;
  const p = createSessionIdlePolicy({ idleMs: 30, now: () => clock });
  p.activate("a"); p.activate("b");
  p.begin("a", "turn"); p.begin("a", "tool");
  clock = 100; assert.equal(p.expired("a"), false); assert.equal(p.expired("b"), true);
  p.end("a", "turn"); assert.equal(p.expired("a"), false);
  clock = 120; p.end("a", "tool"); clock = 149; assert.equal(p.expired("a"), false);
  clock = 150; assert.equal(p.expired("a"), true);
});

test("activity resets idle", () => {
  let clock = 0; const p = createSessionIdlePolicy({ idleMs: 30, now: () => clock });
  p.activate("a"); p.begin("a", "x");
  assert.equal(p.status("a").busy, 1);
  clock = 4; p.end("a", "x"); clock = 25; p.touch("a");
  clock = 54; assert.equal(p.expired("a"), false); clock = 55; assert.equal(p.expired("a"), true);
  assert.equal(p.remove("a"), true); assert.equal(p.status("a"), null);
});

test("disabled timeout and invalid configuration", () => {
  const p = createSessionIdlePolicy({ idleMs: null, now: () => 1e9 });
  p.activate("a"); assert.equal(p.expired("a"), false); assert.equal(p.status("a").expiresAt, null);
  assert.throws(() => createSessionIdlePolicy({ idleMs: 0 }), RangeError);
});

test("activation inherits activity observed before authorization, including across drop", () => {
  let clock = 0; const p = createSessionIdlePolicy({ idleMs: 30, now: () => clock });
  assert.equal(p.begin("a", "turn"), false);
  clock = 100; p.activate("a");
  clock = 200; assert.equal(p.expired("a"), false); assert.equal(p.status("a").state, "busy");
  p.remove("a"); p.activate("a");
  assert.equal(p.status("a").busy, 1);
  clock = 210; p.end("a", "turn");
  clock = 239; assert.equal(p.expired("a"), false);
  clock = 240; assert.equal(p.expired("a"), true);
});

test("expired grants cannot be revived by touch or new activity", () => {
  let clock = 0; const p = createSessionIdlePolicy({ idleMs: 30, now: () => clock });
  p.activate("a"); clock = 30;
  assert.equal(p.touch("a"), false); assert.equal(p.expired("a"), true);
  assert.equal(p.begin("a", "new-turn"), false);
  assert.equal(p.status("a").state, "expired"); assert.equal(p.status("a").active, false);
  assert.equal(p.status("a").expiresAt, 30); assert.equal(p.expired("a"), true);
  assert.equal(p.touch("a"), false); assert.equal(p.activate("a"), false);
  assert.equal(p.status("a").busy, 1);
  // remove is only an acknowledgement in this prototype, not a host revoke.
  assert.equal(p.remove("a"), true); assert.equal(p.activate("a"), true);
  assert.equal(p.status("a").busy, 1);
  clock = 100; assert.equal(p.expired("a"), false);
  p.end("a", "new-turn"); clock = 130; assert.equal(p.expired("a"), true);
});

test("expired tombstone survives all overlapping activity until acknowledged", () => {
  let clock = 0; const p = createSessionIdlePolicy({ idleMs: 10, now: () => clock });
  p.activate("a"); clock = 10;
  assert.equal(p.begin("a", "one"), false);
  assert.equal(p.begin("a", "two"), false);
  assert.equal(p.end("a", "one"), true); assert.equal(p.expired("a"), true);
  clock = 100; assert.equal(p.end("a", "two"), true);
  assert.equal(p.expired("a"), true); assert.equal(p.status("a").expiresAt, 10);
  assert.equal(p.activate("a"), false); assert.equal(p.touch("a"), false);
});

test("each expiry observation latches across wall-clock rollback", () => {
  for (const observe of [
    (p) => p.expired("a"),
    (p) => p.status("a").state === "expired",
    (p) => !p.touch("a"),
    (p) => !p.activate("a"),
    (p) => !p.begin("a", "late"),
  ]) {
    let clock = 0; const p = createSessionIdlePolicy({ idleMs: 10, now: () => clock });
    p.activate("a"); clock = 10;
    assert.equal(observe(p), true);
    clock = 0;
    assert.equal(p.expired("a"), true);
    assert.equal(p.status("a").state, "expired");
    assert.equal(p.touch("a"), false);
    assert.equal(p.activate("a"), false);
    assert.equal(p.begin("a", "after-rollback"), false);
  }
});

test("stale timer revisions cannot affect a new grant", () => {
  let clock = 0; const p = createSessionIdlePolicy({ idleMs: 10, now: () => clock });
  p.activate("a"); p.begin("a", "old"); p.end("a", "old");
  const oldRevision = p.status("a").revision;
  p.remove("a"); p.activate("a"); p.begin("a", "new");
  assert.equal(p.status("a").busy, 1);
  clock = 20; assert.equal(p.expired("a", oldRevision), false);
  assert.equal(p.remove("a", oldRevision), false);
  p.end("a", "new"); const revision = p.status("a").revision;
  clock = 30; assert.equal(p.expired("a", revision), true);
  assert.equal(p.remove("a", revision), true);
});

test("activity updates invalidate a scheduled expiry and sessions remain independent", () => {
  let clock = 0; const p = createSessionIdlePolicy({ idleMs: 10, now: () => clock });
  p.activate("a"); p.activate("b"); const old = p.status("a").revision;
  clock = 5; p.touch("a"); clock = 10;
  assert.equal(p.expired("a", old), false); assert.equal(p.remove("a", old), false);
  assert.equal(p.expired("b"), true); assert.equal(p.expired("a"), false);
  clock = 15; assert.equal(p.expired("a"), true);
});

test("invalid or throwing clocks do not partially record activity or grants", () => {
  for (const bad of [NaN, Infinity, -Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1", new Error("clock failed")]) {
    let clock = 0;
    const p = createSessionIdlePolicy({ idleMs: 10, now: () => { if (clock instanceof Error) throw clock; return clock; } });
    p.activate("a"); p.begin("a", "x");
    const before = p.status("a");
    clock = bad;
    for (const op of [() => p.end("a", "x"), () => p.activate("b"), () => p.touch("a"), () => p.expired("a"), () => p.status("a")]) {
      assert.throws(op);
    }
    clock = 0;
    assert.deepEqual(p.status("a"), before);
    assert.equal(p.status("b"), null);
    assert.equal(p.end("a", "x"), true);
    assert.equal(p.begin("a", "y"), true);
  }
});

test("clock readings are nondecreasing even before expiry is observed", () => {
  let clock = 100; const p = createSessionIdlePolicy({ idleMs: 10, now: () => clock });
  p.activate("a"); clock = 105; p.status("a"); clock = 1;
  p.touch("a"); assert.equal(p.status("a").expiresAt, 115);
  clock = 114; assert.equal(p.expired("a"), false);
  clock = 115; assert.equal(p.expired("a"), true);
});

test("safe integer deadlines are exact and overflow rejects without releasing activity", () => {
  const max = Number.MAX_SAFE_INTEGER;
  let clock = max - 10; const p = createSessionIdlePolicy({ idleMs: 10, now: () => clock });
  p.activate("a"); assert.equal(p.status("a").expiresAt, max);
  p.begin("a", "x"); const before = p.status("a");
  clock = max - 9; assert.throws(() => p.end("a", "x"), /deadline/);
  assert.deepEqual(p.status("a"), before);
  assert.throws(() => p.activate("b"), /deadline/);
  assert.equal(p.status("b"), null);
  assert.throws(() => createSessionIdlePolicy({ idleMs: max + 1 }), RangeError);
  assert.throws(() => createSessionIdlePolicy({ idleMs: 0.5 }), RangeError);
  assert.throws(() => createSessionIdlePolicy({ now: 1 }), TypeError);
});

test("rejected deadline overflow does not advance other sessions' clock", () => {
  for (const [kind, operation] of [
    ["activate", (p) => p.activate("b")],
    ["end", (p) => p.end("b", "work")],
    ["touch", (p) => p.touch("b")],
  ]) {
    let clock = 0; const p = createSessionIdlePolicy({ idleMs: Number.MAX_SAFE_INTEGER, now: () => clock });
    p.activate("a"); p.activate("b"); p.begin("b", "work");
    // Set b idle for the touch case without advancing time.
    if (kind === "touch") p.end("b", "work");
    // Activation must create a new grant to require a deadline.
    if (kind === "activate") p.remove("b");
    clock = Number.MAX_SAFE_INTEGER - 1;
    assert.throws(() => operation(p), /deadline/);
    clock = 0;
    assert.equal(p.expired("a"), false);
    assert.equal(p.touch("a"), true);
    assert.equal(p.status("a").expiresAt, Number.MAX_SAFE_INTEGER);
    clock = 1;
    assert.equal(p.status("a").state, "idle");
  }
  let clock = 0; const p = createSessionIdlePolicy({ idleMs: 10, now: () => clock });
  p.activate("a"); clock = Number.MAX_SAFE_INTEGER;
  assert.throws(() => p.activate("b"), /deadline/);
  clock = 0; assert.equal(p.expired("a"), false);
});

test("capacity rejection preserves all active and historical ledger entries", () => {
  let clock = 0; const p = createSessionIdlePolicy({ idleMs: 10, now: () => clock,
    maxSessions: 1, maxTokensPerSession: 2, maxSessionIdLength: 2, maxTokenLength: 2 });
  p.activate("a"); p.begin("a", "x"); p.end("a", "x"); p.begin("a", "y");
  const before = p.status("a");
  clock = 100;
  assert.throws(() => p.begin("a", "z"), /capacity/);
  assert.throws(() => p.activate("b"), /capacity/);
  assert.throws(() => p.begin("b", "x"), /unknown/);
  assert.throws(() => p.activate("abc"), /length/);
  clock = 0; assert.equal(p.status("a").state, "unknown");
  assert.equal(p.status("a").busy, before.busy);
  assert.throws(() => p.end("a", "x"), /matching begin/);
  assert.equal(p.end("a", "y"), true);
  assert.equal(p.remove("a"), true); assert.throws(() => p.activate("a"), /unknown/);
  assert.equal(p.status("a").state, "unknown");
  assert.throws(() => p.activate("b"), /unknown/);
});

test("capacity settings are bounded and string limits count UTF-16 code units", () => {
  for (const [name, invalid] of [["maxSessions", 4097], ["maxTokensPerSession", 4097],
    ["maxSessionIdLength", 1025], ["maxTokenLength", 1025]]) {
    for (const value of [0, -1, 1.5, Infinity, invalid]) {
      assert.throws(() => createSessionIdlePolicy({ [name]: value }), RangeError);
    }
  }
  const p = createSessionIdlePolicy({ now: () => 0, maxSessionIdLength: 2, maxTokenLength: 2 });
  assert.equal(p.activate("😀"), true);
  assert.equal(p.begin("😀", "😀"), true);
  assert.throws(() => p.begin("😀", "😀x"), /length/);
});

test("rejected or ambiguous begin permanently latches unknown for known sessions", () => {
  for (const scenario of ["capacity", "length", "invalid-token", "clock", "duplicate-busy", "duplicate-ended"]) {
    let clock = 0; const p = createSessionIdlePolicy({ now: () => clock, idleMs: 10,
      maxTokensPerSession: 1, maxTokenLength: 2 });
    p.activate("a"); p.begin("a", "x");
    if (scenario === "duplicate-ended") p.end("a", "x");
    if (scenario === "clock") clock = NaN;
    const token = scenario === "length" ? "long" : scenario === "invalid-token" ? "" :
      scenario.startsWith("duplicate") ? "x" : "y";
    // Clock failure needs remaining capacity so it reaches the clock read.
    if (scenario === "clock") {
      const q = createSessionIdlePolicy({ now: () => clock });
      clock = 0; q.activate("a"); clock = NaN;
      assert.throws(() => q.begin("a", "x"));
      assert.equal(q.status("a").state, "unknown");
      assert.throws(() => q.expired("a"), /unknown/);
      continue;
    }
    assert.throws(() => p.begin("a", token));
    clock = 1000;
    assert.deepEqual([p.status("a").state, p.status("a").active, p.status("a").expiresAt], ["unknown", false, null]);
    for (const op of [() => p.expired("a"), () => p.activate("a"), () => p.touch("a"), () => p.begin("a", "z")]) assert.throws(op, /unknown/);
    p.remove("a");
    assert.equal(p.status("a").state, "unknown");
    assert.throws(() => p.activate("a"), /unknown/);
  }
});

test("unattributable begin and session exhaustion poison the policy without dropping activity", () => {
  for (const scenario of ["bad-id", "long-id", "bad-token", "clock", "capacity-begin", "capacity-activate"]) {
    let clock = 0;
    const p = createSessionIdlePolicy({ now: () => clock, maxSessions: scenario.startsWith("capacity") ? 1 : 2,
      maxSessionIdLength: 2 });
    p.activate("a"); p.begin("a", "work");
    if (scenario === "clock") clock = NaN;
    const op = scenario === "bad-id" ? () => p.begin("", "x") :
      scenario === "long-id" ? () => p.begin("long", "x") :
      scenario === "bad-token" ? () => p.begin("b", "") :
      scenario === "capacity-activate" ? () => p.activate("b") : () => p.begin("b", "x");
    assert.throws(op);
    clock = 0;
    assert.equal(p.status("a").state, "unknown");
    assert.equal(p.status("a").busy, 1);
    assert.equal(p.status("b").state, "unknown");
    for (const operation of [() => p.activate("a"), () => p.activate("b"), () => p.expired("a"), () => p.expired("b"), () => p.touch("a"), () => p.begin("a", "other")]) {
      assert.throws(operation, /unknown/);
    }
    assert.equal(p.end("a", "work"), true);
    assert.equal(p.remove("a"), true);
    assert.equal(p.status("a").state, "unknown");
    assert.throws(() => p.activate("a"), /unknown/);
  }
});

test("known-session begin rejection does not poison other sessions", () => {
  const p = createSessionIdlePolicy({ now: () => 0, maxTokenLength: 1 });
  p.activate("a"); p.activate("b");
  assert.throws(() => p.begin("a", "long"), /length/);
  assert.equal(p.status("a").state, "unknown");
  assert.equal(p.status("b").state, "idle");
  assert.equal(p.expired("b"), false);
});

test("unmatched, invalid and replayed ends latch the known session unknown", () => {
  for (const scenario of ["out-of-order", "replay", "bad-token", "long-token", "after-remove"]) {
    const p = createSessionIdlePolicy({ now: () => 0, maxTokenLength: 3 });
    p.activate("a"); p.activate("b"); p.begin("a", "x");
    if (scenario === "replay" || scenario === "after-remove") p.end("a", "x");
    if (scenario === "after-remove") p.remove("a");
    const token = scenario === "bad-token" ? "" : scenario === "long-token" ? "long" : scenario === "out-of-order" ? "y" : "x";
    assert.throws(() => p.end("a", token));
    assert.equal(p.status("a").state, "unknown");
    assert.equal(p.status("a").busy, scenario === "out-of-order" || scenario === "bad-token" || scenario === "long-token" ? 1 : 0);
    assert.equal(p.status("b").state, "idle");
    assert.throws(() => p.expired("a"), /unknown/);
    p.remove("a");
    assert.equal(p.status("a").state, "unknown");
    assert.throws(() => p.activate("a"), /unknown/);
    if (p.status("a").busy) assert.equal(p.end("a", "x"), true);
    assert.equal(p.status("a").state, "unknown");
  }
});

test("unattributable end poisons the whole policy", () => {
  for (const [id, token] of [["missing", "x"], ["", "x"], ["too-long", "x"], ["missing", ""]]) {
    const p = createSessionIdlePolicy({ now: () => 0, maxSessionIdLength: 7 });
    p.activate("a"); p.begin("a", "x");
    assert.throws(() => p.end(id, token));
    assert.equal(p.status("a").state, "unknown");
    assert.equal(p.status("a").busy, 1);
    assert.throws(() => p.expired("a"), /unknown/);
    assert.throws(() => p.activate("a"), /unknown/);
    assert.equal(p.end("a", "x"), true);
    p.remove("a"); assert.equal(p.status("a").state, "unknown");
  }
});
