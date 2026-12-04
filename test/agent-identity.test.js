import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isEffectiveSubagentAgent,
  isFork,
  isForkOrSubagent,
  isSubagent,
  parentAgentFromAgents,
  resolveAgentsService,
} from '../lib/agent-identity.js';

const parent = { id: 'sess_parent' };

test('P1-12: isEffectiveSubagentAgent accepts string and object origins, delegationDepth, and rejects forks', () => {
  assert.equal(isEffectiveSubagentAgent({ id: 'sub_1', session: { id: 'sub_1', header: { origin: 'subagent', parentSession: 'sess_parent' } } }), true);
  assert.equal(isEffectiveSubagentAgent({ id: 'team_1', session: { id: 'team_1', header: { origin: { kind: 'team' }, parentSession: 'sess_parent' } } }), true);
  assert.equal(isEffectiveSubagentAgent({ id: 'sub_2', session: { id: 'sub_2', header: { delegationDepth: 1 } } }), true);
  assert.equal(isEffectiveSubagentAgent({ id: 'sub_3', isSubagent: true }), true);

  // Forks never inherit, even when they carry a subagent-looking origin.
  const fork = { id: 'sess_fork', isFork: true, session: { id: 'sess_fork', header: { origin: 'subagent', parentSession: 'sess_parent' } } };
  assert.equal(isFork(fork), true);
  assert.equal(isForkOrSubagent(fork), true);
  assert.equal(isEffectiveSubagentAgent(fork), false);

  // A plain fork (parentSession only) is not a subagent and not effective.
  const plainFork = { id: 'sess_fork2', session: { id: 'sess_fork2', header: { parentSession: 'sess_parent' } } };
  assert.equal(isSubagent(plainFork), false);
  assert.equal(isFork(plainFork), true);
  assert.equal(isEffectiveSubagentAgent(plainFork), false);

  // The indexed Host subagents service can also classify an otherwise plain agent.
  const hostSubagent = { id: 'sub_host' };
  const ctx = { get: (name) => (name === 'subagents' ? { isSubagent: (id) => id === 'sub_host' } : undefined) };
  assert.equal(isEffectiveSubagentAgent(hostSubagent, ctx), true);
  const throwingCtx = { get: () => { throw new Error('cannot get property without inject'); } };
  assert.equal(isEffectiveSubagentAgent(hostSubagent, throwingCtx), false);
});

test('P1-13: agents lookup is optional and never throws inside guard paths', () => {
  // Missing / uninjected service: resolve to null instead of throwing.
  assert.equal(resolveAgentsService(undefined), null);
  assert.equal(resolveAgentsService({ get: () => undefined }), null);
  assert.equal(resolveAgentsService({ get: () => { throw new Error('not injected'); } }), null);
  const throwingProxy = { get get() { throw new Error('cannot get property without inject'); } };
  assert.equal(resolveAgentsService(throwingProxy), null);

  const getAgents = (id) => (id === 'sess_parent' ? parent : undefined);
  const parentSessionIdForAgent = () => 'sess_parent';
  const agent = { id: 'sub_1' };

  assert.deepEqual(parentAgentFromAgents(agent, { agents: { get: getAgents }, parentSessionIdForAgent }), parent);
  assert.deepEqual(parentAgentFromAgents(agent, { agents: { list: () => [parent] }, parentSessionIdForAgent }), parent);
  assert.equal(parentAgentFromAgents(agent, { agents: null, parentSessionIdForAgent }), null);
  assert.equal(parentAgentFromAgents(agent, { agents: { get: () => { throw new Error('boom'); } }, parentSessionIdForAgent }), null);
  assert.equal(parentAgentFromAgents(agent, { agents: { get: () => undefined }, parentSessionIdForAgent: () => '' }), null);
});
