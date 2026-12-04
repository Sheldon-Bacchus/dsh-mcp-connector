#!/usr/bin/env node
/**
 * 语法自检：覆盖 lib/ 与 ui/ 下全部 .js 文件。
 *
 * 以前 `npm run lint` 是一长串手写 `node --check`，新增/拆分模块时极易漏挂；
 * 这里改成目录遍历，保证 lib/*.js（含 session-tool-grants.js、domain-groups.js、
 * tool-injection-overrides.js、web.js、status-events.js 等）与 ui/*.js 全部纳入。
 */
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const targets = [];

function walk(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const full = join(dir, name);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      if (name === 'node_modules') continue;
      walk(full);
    } else if (name.endsWith('.js')) {
      targets.push(full);
    }
  }
}

walk(join(root, 'lib'));
walk(join(root, 'ui'));

let failed = 0;
for (const file of targets.sort()) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.status !== 0) {
    failed += 1;
    console.error(`syntax check failed: ${relative(root, file)}`);
  }
}

if (failed > 0) {
  console.error(`${failed} file(s) failed syntax check (of ${targets.length})`);
  process.exit(1);
}
console.log(`syntax check ok (${targets.length} files under lib/ and ui/)`);
