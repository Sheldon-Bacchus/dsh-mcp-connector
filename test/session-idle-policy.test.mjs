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

test("activity resets idle, duplicates do not release other activities", () => {
  let clock = 0; const p = createSessionIdlePolicy({ idleMs: 30, now: () => clock });
  p.activate("a"); p.begin("a", "x"); p.begin("a", "x");
  assert.equal(p.end("a", "unknown"), false); assert.equal(p.status("a").busy, 1);
  clock = 4; p.end("a", "x"); clock = 25; p.touch("a");
  clock = 54; assert.equal(p.expired("a"), false); clock = 55; assert.equal(p.expired("a"), true);
  assert.equal(p.remove("a"), true); assert.equal(p.status("a"), null);
});

test("disabled timeout and invalid configuration", () => {
  const p = createSessionIdlePolicy({ idleMs: null, now: () => 1e9 });
  p.activate("a"); assert.equal(p.expired("a"), false); assert.equal(p.status("a").expiresAt, null);
  assert.throws(() => createSessionIdlePolicy({ idleMs: 0 }), RangeError);
});