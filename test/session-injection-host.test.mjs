import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readHostRegisteredTools } from '../lib/host-tool-names.js';
import { createSessionToolInjectionController } from '../lib/session-injection.js';

const anchor = process.env.DSH_SESSION_HOST_INTEGRATION_ANCHOR;
let host;
if (anchor) {
  const require = createRequire(anchor);
  assert.equal(require('@deepseek-ai/dsh-tools/package.json').version,
    process.env.DSH_SESSION_HOST_VERSION ?? '0.2.3-alpha.3');
  const load = (name) => import(pathToFileURL(require.resolve(name)).href);
  host = {
    ...await load('@deepseek-ai/cordis'),
    ...await load('@deepseek-ai/dsh-tools'),
    ...await load('@deepseek-ai/dsh-tools/pipeline'),
    ...await load('@deepseek-ai/dsh-scope'),
  };
}

// Exercise the published registry, prompt projection, scope restrictions and
// dispatcher with local tools and no credentials, model, or live MCP server.
test('session tools are hidden, activated per Agent, and guarded at dispatch', {
  skip: !host, timeout: 20000,
}, async () => {
  const root = new host.Context();
  let promptTools;
  root.provide('systemPrompt', { tools(project) { promptTools = project; } });
  root.plugin(host.ToolRuntime);
  try {
    await new Promise((resolve, reject) => root.plugin({
      inject: ['tools'],
      async apply(ctx) {
        const scopes = [];
        let controller;
        try {
          assert.equal(typeof ctx.tools.view, 'undefined');
          assert.equal(typeof ctx.tools.definitions, 'undefined');
          assert.equal(typeof ctx.tools.schemas, 'undefined');
          ctx.tools.setRoot(new host.NativeToolRegistry());
          const agents = ['first', 'second'].map((id) => {
            const agent = { id };
            const scope = host.createScope(ctx, agent);
            scopes.push(scope);
            agent.ctx = scope.ctx;
            return agent;
          });
          const [first, second] = agents;
          const calls = [];
          const emptyParameters = { type: 'object', properties: {} };
          const register = (name, parameters = emptyParameters) => ctx.tools.register({
            name, description: 'Session injection fixture',
            parameters,
            output: { schema: { type: 'object' }, render: () => [] },
            async execute() { calls.push(name); return {}; },
          });
          const read = 'mcp__fixture__read';
          const write = 'mcp__fixture__write';
          const always = 'mcp__always__read';
          const readParameters = { type: 'object', properties: {
            query: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
          } };
          const removeRead = register(read, readParameters);
          register(write);
          register(always);
          const records = [
            { key: 'fixture', name: 'Fixture', serverName: 'fixture', injectionMode: 'session' },
            { key: 'always', name: 'Always', serverName: 'always', injectionMode: 'always' },
          ];
          let time = Date.now();
          controller = createSessionToolInjectionController(ctx, { getRecords: () => records, now: () => time });
          controller.mountAgents({ agents: { list: () => agents }, on: ctx.on.bind(ctx) });
          assert.equal(controller.capabilities().visibilityRestriction, true);
          assert.equal(controller.capabilities().executionGuard, true);
          assert.equal(controller.capabilities().unavailableReason, null);

          const projectedNames = (agent) => promptTools({ scope: agent }).schemas.map(({ name }) => name).sort();
          const dispatch = async (agent, name) => (await ctx.tools.execute({
            agent, signal: new AbortController().signal,
            calls: [{ type: 'tool-call', id: 'fixture-call', name, arguments: '{}' }],
          })).results[0].result;
          assert.deepEqual(projectedNames(first), [always]);
          assert.deepEqual(projectedNames(second), [always], 'both agents have a real Host restriction');
          assert.equal(controller.capabilities().restrictedAgents, 2);
          assert.equal(controller.status(first).maskSynchronized, true);
          assert.equal(controller.status(second).maskSynchronized, true);
          assert.equal(first.ctx.tools.get(read, first), undefined);
          const discovered = readHostRegisteredTools(ctx.tools, (name) => name.startsWith('mcp__fixture__'));
          assert.deepEqual(Object.fromEntries(discovered.map(({ name, parameters }) => [name, parameters])), {
            [read]: readParameters,
            [write]: emptyParameters,
          });
          assert.equal((await dispatch(first, read)).isError, true);
          assert.deepEqual(calls, []);

          const input = { connectionKey: 'fixture', publicNames: [read], ttlMinutes: 1 };
          const { baseRevision } = controller.previewActivation(first, input);
          controller.activate(first, { ...input, expectedRevision: baseRevision, confirmed: true });
          assert.deepEqual(projectedNames(first), [always, read]);
          assert.deepEqual(projectedNames(second), [always]);
          assert.equal(controller.status(first).partial, false);
          assert.equal(controller.status(second).partial, false);
          assert.equal((await dispatch(second, read)).isError, true);
          assert.equal((await dispatch(first, read)).isError, false);
          assert.equal((await dispatch(second, always)).isError, false);
          assert.deepEqual(calls, [read, always]);

          time += 60_000;
          assert.ok(projectedNames(first).includes(read), 'the visibility mask has not refreshed yet');
          const expired = await dispatch(first, read);
          assert.equal(expired.isError, true);
          assert.match(JSON.stringify(expired), /未在当前会话激活或已过期/);
          assert.deepEqual(calls, [read, always], 'the execution guard stops the tool before dispatch');
          controller.refresh();
          assert.deepEqual(projectedNames(first), [always]);

          const next = controller.previewActivation(first, input);
          controller.activate(first, { ...input, expectedRevision: next.baseRevision, confirmed: true });
          removeRead();
          register(read);
          const replaced = await dispatch(first, read);
          assert.equal(replaced.isError, true, 're-registration must not inherit the old activation');
          assert.deepEqual(calls, [read, always]);
          resolve();
        } catch (error) {
          reject(error);
        } finally {
          controller?.dispose();
          for (const scope of scopes) await scope.dispose();
        }
      },
    }));
  } finally {
    await root.fiber.dispose();
  }
});

test('real Host async microtask tools/change, dual-Agent same-name replacement, and schema/guard convergence', {
  skip: !host, timeout: 20000,
}, async () => {
  const root = new host.Context();
  let promptTools;
  root.provide('systemPrompt', { tools(project) { promptTools = project; } });
  root.plugin(host.ToolRuntime);
  try {
    await new Promise((resolve, reject) => root.plugin({
      inject: ['tools'],
      async apply(ctx) {
        const scopes = [];
        let controller;
        try {
          ctx.tools.setRoot(new host.NativeToolRegistry());
          const agents = ['first', 'second'].map((id) => {
            const agent = { id };
            const scope = host.createScope(ctx, agent);
            scopes.push(scope);
            agent.ctx = scope.ctx;
            return agent;
          });
          const [first, second] = agents;
          const calls = [];
          const register = (name, scopeCtx = ctx) => scopeCtx.tools.register({
            name, description: 'Session injection async fixture',
            parameters: { type: 'object', properties: {} },
            output: { schema: { type: 'object' }, render: () => [] },
            async execute() { calls.push(name); return {}; },
          });
          const read = 'mcp__fixture__read';
          const write = 'mcp__fixture__write';
          const extra = 'mcp__fixture__extra';
          const always = 'mcp__always__read';
          const removeRead = register(read);
          register(write);
          register(always);
          const records = [
            { key: 'fixture', name: 'Fixture', serverName: 'fixture', injectionMode: 'session' },
            { key: 'always', name: 'Always', serverName: 'always', injectionMode: 'always' },
          ];

          // Microtask delivery simulates async Host tools/change batching.
          let pending = 0;
          const agentCtx = {
            agents: { list: () => agents },
            on(event, fn) {
              if (event !== 'tools/change') return ctx.on(event, fn);
              let active = true;
              const off = ctx.on(event, (...args) => {
                pending += 1;
                queueMicrotask(() => {
                  pending -= 1;
                  if (active) fn(...args);
                });
              });
              return () => { active = false; off(); };
            },
          };
          const settle = async () => {
            for (let round = 0; round < 6; round += 1) {
              for (let i = 0; i < 50 && pending; i += 1) await Promise.resolve();
              assert.equal(pending, 0);
              await new Promise((done) => setTimeout(done, 75));
              if (!pending) return;
            }
          };

          controller = createSessionToolInjectionController(ctx, { getRecords: () => records });
          controller.mountAgents(agentCtx);
          await settle();

          const projectedNames = (agent) => promptTools({ scope: agent }).schemas.map(({ name }) => name).sort();
          const dispatch = async (agent, name) => (await ctx.tools.execute({
            agent, signal: new AbortController().signal,
            calls: [{ type: 'tool-call', id: 'fixture-call', name, arguments: '{}' }],
          })).results[0].result;

          controller.activate(first, {
            connectionKey: 'fixture', publicNames: [read], expectedRevision: 0, confirmed: true,
          });
          controller.activate(second, {
            connectionKey: 'fixture', publicNames: [write], expectedRevision: 0, confirmed: true,
          });
          assert.deepEqual(projectedNames(first), [always, read]);
          assert.deepEqual(projectedNames(second), [always, write]);

          // Same-name replacement before microtask tools/change delivers:
          // first's read guard fails immediately; second's write keeps working;
          // once settled, first's schema and lookup also drop read.
          removeRead();
          const removeRead2 = register(read);
          assert.equal((await dispatch(first, read)).isError, true, 'guard rejects replaced tool before async tools/change');
          assert.equal((await dispatch(second, write)).isError, false, 'second agent activation stays intact');
          assert.deepEqual(calls, [write]);

          await settle();
          assert.deepEqual(projectedNames(first), [always]);
          assert.equal(first.ctx.tools.get(read, first), undefined);
          assert.deepEqual(projectedNames(second), [always, write]);
          assert.equal(controller.status(first).maskSynchronized, true);
          assert.equal(controller.status(second).maskSynchronized, true);

          // Per-agent shadow registration cannot smuggle an unauthorized definition past guard.
          const readRev = controller.status(first).revision;
          controller.activate(first, {
            connectionKey: 'fixture', publicNames: [read], expectedRevision: readRev, confirmed: true,
          });
          const removeShadow = register(read, first.ctx);
          assert.equal((await dispatch(first, read)).isError, true, 'per-agent shadow definition must not inherit global activation');
          removeShadow();

          // Ambiguous included definition must be rejected at activate() instead of creating unstable state.
          const conflictReg = new host.NativeToolRegistry('conflict');
          const stopInclude = ctx.tools.include(conflictReg);
          register(extra);
          conflictReg.register({
            name: extra, description: 'Conflict A',
            parameters: { type: 'object', properties: {} },
            output: { schema: { type: 'object' }, render: () => [] },
            async execute() { return {}; },
          });
          await settle();
          const beforeAmbiguousRev = controller.status(first).revision;
          assert.throws(() => controller.activate(first, {
            connectionKey: 'fixture', publicNames: [extra], expectedRevision: beforeAmbiguousRev, confirmed: true,
          }), /Host 工具名称读取失败/);
          assert.equal(controller.status(first).revision, beforeAmbiguousRev);
          stopInclude();
          await settle();
          removeRead2();
          await settle();
          // First activates all remaining session tools ([write, extra]) so there is no restriction layer.
          controller.activate(first, {
            connectionKey: 'fixture', publicNames: [write, extra],
            expectedRevision: controller.status(first).revision, confirmed: true,
          });
          assert.deepEqual(projectedNames(first), [always, extra, write]);
          const extra2 = 'mcp__fixture__extra2';
          register(extra2);
          // Before microtask tools/change fires, status(first) must tighten mask even with no prior restriction layer.
          const statusNow = controller.status(first);
          assert.equal(statusNow.maskSynchronized, true);
          assert.equal(statusNow.partial, false);
          assert.deepEqual(projectedNames(first), [always, extra, write]);
          assert.equal((await dispatch(first, extra2)).isError, true);
          await settle();
          resolve();
        } catch (error) {
          reject(error);
        } finally {
          controller?.dispose();
          for (const scope of scopes) await scope.dispose();
        }
      },
    }));
  } finally {
    await root.fiber.dispose();
  }
});
