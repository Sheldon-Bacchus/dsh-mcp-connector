import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Opt-in installed Host only: no profile, production credentials, loader or remote MCP server.
// This tests McpClientHost directly, not the connector's loader.update/remove path.
const anchor = process.env.DSH_HOST_INTEGRATION_ANCHOR;
let host;
if (anchor) {
  const require = createRequire(anchor);
  const load = (name) => import(pathToFileURL(require.resolve(name)).href);
  host = Object.assign({}, ...await Promise.all([
    '@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-tool-registry-native',
    '@deepseek-ai/dsh-mcp-client',
  ].map(load)));
}

const serverSource = `
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], String(process.pid));
createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  let result;
  if (req.method === 'initialize') result = { protocolVersion: req.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'offline-fixture', version: '1' } };
  else if (req.method === 'tools/list') result = { tools: [{ name: 'fixture', description: 'offline synthetic tool', inputSchema: { type: 'object', properties: {} } }] };
  else if (req.method === 'ping') result = {};
  else { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'unsupported' } }) + '\\n'); return; }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
});
`;

function bounded(promise, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), 8000);
    timer.unref();
  })]).finally(() => clearTimeout(timer));
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mcp-host-fixture-'));
  const server = join(dir, 'server.mjs');
  const pidPath = join(dir, 'server.pid');
  const root = new host.Context();
  let instance;
  t.after(async () => {
    try { if (instance) await instance.dispose(); }
    finally { await root.fiber.dispose(); await rm(dir, { recursive: true, force: true }); }
  });
  await writeFile(server, serverSource);
  root.provide('systemPrompt', { tools() {} });
  root.plugin(host.ToolRuntime);
  const ctx = await bounded(new Promise(resolve => root.plugin({ inject: ['tools'], apply: resolve })), 'Host setup');
  ctx.tools.setRoot(new host.NativeToolRegistry());
  const client = new host.McpClientHost(ctx);
  const config = client.validate({ transport: 'stdio', serverName: 'isolated_fixture', command: process.execPath,
    args: [server, pidPath], failOnStartupError: true, reconnect: { enabled: false } }, ['fixture']);
  instance = client.mount(config);
  const status = await bounded(instance.ready, 'MCP startup');
  const pid = Number(await readFile(pidPath, 'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  assert.equal(status.current().state, 'connected');
  return { ctx, status, pid, async dispose() { const result = await instance.dispose(); instance = undefined; return result; } };
}

const contract = (name, fn) => test(`installed Host MCP direct lifecycle: ${name}`, { skip: !host, timeout: 20000 }, fn);

contract('dispose withdraws tools, records closure, and exits its child', async (t) => {
  const f = await fixture(t);
  const name = 'mcp__isolated_fixture__fixture';
  const definition = f.ctx.tools.get(name);
  assert.ok(definition);
  assert.equal(f.status.registers(definition), true);
  const result = await bounded(f.dispose(), 'MCP disposal');
  assert.deepEqual(result, { closeConfirmed: true });
  assert.deepEqual(f.status.current(), { state: 'closed', result });
  assert.deepEqual(f.status.closure(), result);
  assert.equal(f.status.registers(definition), false);
  assert.equal(f.ctx.tools.get(name), undefined);
  assert.equal(isAlive(f.pid), false, 'the fixture server must exit');
  // Do not require a closed event: final Fiber disposal detaches observers in
  // current Host builds before async transport closure completes. The final
  // status and returned close result are the supported post-disposal evidence.
});

contract('onChange observes an unexpected server exit while the Fiber is live', async (t) => {
  const f = await fixture(t);
  const changed = new Promise(resolve => {
    const off = f.status.onChange(status => {
      if (status.state === 'failed') { off(); resolve(status); }
    });
  });
  // This PID was written by our own freshly spawned fixture, never a user process.
  process.kill(f.pid);
  const status = await bounded(changed, 'unexpected-exit status event');
  assert.equal(status.reason, 'reconnect-disabled');
  await bounded(f.dispose(), 'MCP disposal after exit');
  assert.equal(isAlive(f.pid), false);
});
