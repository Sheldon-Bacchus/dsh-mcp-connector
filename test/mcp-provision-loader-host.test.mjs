import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { provision, disable, remove, buildEntryConfig } from '../lib/mcp-provision.js';

// Opt-in: installed Host with an in-memory Cordis Loader, no profile or credentials.
// Pin only the module import to the actual installed MCP client; entry lifecycle is real Loader behavior.
const anchor = process.env.DSH_HOST_INTEGRATION_ANCHOR;
let host;
if (anchor) {
  const require = createRequire(anchor);
  const load = name => import(pathToFileURL(require.resolve(name)).href);
  const [cordis, tools, native, loader, mcp] = await Promise.all([
    '@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-tool-registry-native',
    '@deepseek-ai/cordis-plugin-loader', '@deepseek-ai/dsh-mcp-client',
  ].map(load));
  host = { ...cordis, ...tools, ...native, ...loader, mcp };
}

const serverSource = `
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
writeFileSync(new URL('./server.pid', import.meta.url), String(process.pid));
createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  let result;
  if (req.method === 'initialize') result = { protocolVersion: req.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'offline-fixture', version: '1' } };
  else if (req.method === 'tools/list') result = { tools: [{ name: 'fixture', description: 'offline fixture', inputSchema: { type: 'object', properties: {} } }] };
  else if (req.method === 'ping') result = {};
  else { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'unsupported' } }) + '\\n'); return; }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
});
`;

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}
async function eventually(predicate, label) {
  const until = Date.now() + 8000;
  while (Date.now() < until) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const contract = (name, fn) => test(`installed Host real Loader provision: ${name}`, { skip: !host, timeout: 30000 }, fn);

contract('create, disable, re-enable and remove stop their child and withdraw tools', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mcp-loader-fixture-'));
  const server = join(dir, 'server.mjs'), pidFile = join(dir, 'server.pid');
  const root = new host.Context();
  let loader;
  t.after(async () => {
    try {
      if (loader) {
        for (const entry of [...loader.entries()]) {
          const fiber = entry.fiber;
          loader.remove(entry.options.id);
          await fiber?.dispose();
        }
        await loader.await();
      }
      await root.fiber.dispose();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  await writeFile(server, serverSource);
  root.provide('systemPrompt', { tools() {} });
  root.plugin(host.ToolRuntime);
  const ctx = await new Promise(resolve => root.plugin({ inject: ['tools'], apply: resolve }));
  ctx.tools.setRoot(new host.NativeToolRegistry());
  loader = new host.Loader(ctx);
  // Loader installs isolate hooks as a child plugin before entries may be created.
  await new Promise(resolve => setImmediate(resolve));
  loader.internal = { async import(name) {
    assert.equal(name, '@deepseek-ai/dsh-mcp-client');
    return host.mcp;
  } };
  const cfg = { entryPrefix: 'mcp' };
  const record = { key: 'isolated', serverName: 'loader_fixture', transport: 'stdio', command: process.execPath,
    args: [server], cwd: dir, enabled: true };
  const entryConfig = buildEntryConfig(record, new Map(), { failOnStartupError: true });
  assert.equal(entryConfig.command, process.execPath);
  assert.deepEqual(entryConfig.args, [server]);
  assert.equal(entryConfig.cwd, dir);
  const name = 'mcp__loader_fixture__fixture';
  const pid = async () => Number((await readFile(pidFile, 'utf8')).trim());
  const id = await provision(ctx, cfg, record, new Map(), { failOnStartupError: true });
  assert.equal(id, 'mcp-isolated');
  await eventually(() => !!ctx.tools.get(name), 'initial tool registration');
  const first = await pid();
  assert.ok(Number.isSafeInteger(first) && first > 0 && alive(first), `actual fixture PID: ${first}`);
  assert.equal(loader.resolve(id).options.disabled, false);

  await disable(ctx, cfg, record);
  assert.equal(loader.resolve(id).options.disabled, true);
  await eventually(() => !ctx.tools.get(name) && !alive(first), 'disable cleanup and child exit');
  await rm(pidFile);

  await provision(ctx, cfg, record, new Map(), { failOnStartupError: true });
  await eventually(() => !!ctx.tools.get(name), 're-enabled tool registration');
  const second = await pid();
  assert.ok(Number.isSafeInteger(second) && second > 0 && alive(second), `actual fixture PID: ${second}`);
  assert.equal(loader.resolve(id).options.disabled, false);
  await remove(ctx, cfg, record);
  assert.throws(() => loader.resolve(id), /cannot resolve entry/);
  await eventually(() => !ctx.tools.get(name) && !alive(second), 'remove cleanup and child exit');
  assert.equal(await disable(ctx, cfg, record), id);
  assert.equal(await remove(ctx, cfg, record), id);
});
