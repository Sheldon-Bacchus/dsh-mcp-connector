#!/usr/bin/env node
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const DEFAULT_ASAR_DEPS_ROOT = join(REPO_ROOT, 'node_modules', '.asar-deps');

const BASE_PACKAGES = [
  '@deepseek-ai/schemastery',
  '@deepseek-ai/dsh-storage-domain',
  '@deepseek-ai/cordis',
  '@deepseek-ai/cosmokit',
  '@deepseek-ai/dsh-tools',
];

export function findAppAsar(repoRoot = REPO_ROOT) {
  const candidates = [];
  if (process.env.DSH_APP_ASAR) candidates.push(process.env.DSH_APP_ASAR);

  const probeLink = join(repoRoot, 'node_modules', '@deepseek-ai', 'schemastery');
  try {
    const target = readlinkSync(probeLink);
    const match = target.match(/^(.*?app\.asar)(?:[\\/]|$)/i);
    if (match) candidates.push(match[1]);
  } catch {
    // ignore missing or non-link
  }

  if (process.env.LOCALAPPDATA) {
    candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar'));
  }

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return resolve(candidate);
  }
  return null;
}

function readAsarHeader(fd) {
  const header = Buffer.alloc(16);
  const readBytes = readSync(fd, header, 0, 16, 0);
  if (readBytes < 16) throw new Error('Invalid app.asar header');
  const headerSize = header.readUInt32LE(4);
  const jsonLength = header.readUInt32LE(12);
  const jsonBuf = Buffer.alloc(jsonLength);
  readSync(fd, jsonBuf, 0, jsonLength, 16);
  return {
    dataBaseOffset: 8 + headerSize,
    index: JSON.parse(jsonBuf.toString('utf8')),
  };
}

function getNodeAt(root, segments) {
  let cur = root;
  for (const seg of segments) {
    if (!cur?.files?.[seg]) return null;
    cur = cur.files[seg];
  }
  return cur;
}

function findPackageNode(index, pkgName) {
  const pkgSegments = pkgName.split('/');
  const roots = [
    ['dsh', 'node_modules'],
    ['node_modules'],
  ];

  for (const base of roots) {
    const direct = getNodeAt(index, [...base, ...pkgSegments]);
    if (direct?.files) return { node: direct, asarPath: [...base, ...pkgSegments].join('/') };

    const pnpmDir = getNodeAt(index, [...base, '.pnpm']);
    if (pnpmDir?.files) {
      const escaped = pkgName.replace('/', '+');
      for (const entryName of Object.keys(pnpmDir.files)) {
        if (!entryName.startsWith(`${escaped}@`)) continue;
        const nested = getNodeAt(pnpmDir.files[entryName], ['node_modules', ...pkgSegments]);
        if (nested?.files) {
          return {
            node: nested,
            asarPath: [...base, '.pnpm', entryName, 'node_modules', ...pkgSegments].join('/'),
          };
        }
      }
    }
  }
  return null;
}

function extractTree(fd, dataBaseOffset, unpackedRoot, node, relPath, destDir) {
  if (node.files) {
    mkdirSync(destDir, { recursive: true });
    for (const [name, child] of Object.entries(node.files)) {
      const childRel = relPath ? `${relPath}/${name}` : name;
      extractTree(fd, dataBaseOffset, unpackedRoot, child, childRel, join(destDir, name));
    }
    return;
  }

  mkdirSync(dirname(destDir), { recursive: true });
  if (node.unpacked) {
    const unpackedFile = join(unpackedRoot, relPath);
    if (existsSync(unpackedFile)) {
      writeFileSync(destDir, readFileSync(unpackedFile));
    }
    return;
  }

  const size = Number(node.size || 0);
  const offset = Number(node.offset || 0);
  const buf = Buffer.alloc(size);
  if (size > 0) {
    readSync(fd, buf, 0, size, dataBaseOffset + offset);
  }
  writeFileSync(destDir, buf);
}

export function ensureAsarDeps({
  repoRoot = REPO_ROOT,
  outRoot = DEFAULT_ASAR_DEPS_ROOT,
  packages = BASE_PACKAGES,
  force = false,
  allowStaleCache = false,
} = {}) {
  const markerPath = join(outRoot, '.manifest.json');
  const asarPath = findAppAsar(repoRoot);
  if (!asarPath) {
    const hasCache = existsSync(markerPath)
      && packages.every((pkg) => existsSync(join(outRoot, 'node_modules', ...pkg.split('/'), 'package.json')));
    if (allowStaleCache && hasCache) {
      return { ok: true, cached: true, source: 'stale-cache', asarAvailable: false, outRoot, asarPath: null, extracted: [] };
    }
    return {
      ok: false,
      cached: hasCache,
      source: hasCache ? 'stale-cache' : 'missing',
      asarAvailable: false,
      reason: hasCache ? 'app.asar not found (stale cache ignored)' : 'app.asar not found',
      outRoot,
      asarPath: null,
      extracted: [],
    };
  }

  const asarMtimeMs = statSync(asarPath).mtimeMs;
  if (!force && existsSync(markerPath)) {
    try {
      const prev = JSON.parse(readFileSync(markerPath, 'utf8'));
      if (
        prev.asarPath === asarPath
        && prev.asarMtimeMs === asarMtimeMs
        && packages.every((pkg) => existsSync(join(outRoot, 'node_modules', ...pkg.split('/'), 'package.json')))
      ) {
        return { ok: true, cached: true, source: 'asar', asarAvailable: true, outRoot, asarPath, extracted: prev.extracted || [] };
      }
    } catch {
      // fall through and re-extract
    }
  }

  const fd = openSync(asarPath, 'r');
  const unpackedRoot = `${asarPath}.unpacked`;
  const extracted = [];
  const queue = [...packages];
  const seen = new Set();

  try {
    const { dataBaseOffset, index } = readAsarHeader(fd);
    const nmRoot = join(outRoot, 'node_modules');
    if (force && existsSync(outRoot)) {
      rmSync(outRoot, { recursive: true, force: true });
    }
    mkdirSync(nmRoot, { recursive: true });

    while (queue.length > 0) {
      const pkgName = queue.shift();
      if (!pkgName || seen.has(pkgName)) continue;
      seen.add(pkgName);

      const found = findPackageNode(index, pkgName);
      if (!found) continue;

      const destDir = join(nmRoot, ...pkgName.split('/'));
      extractTree(fd, dataBaseOffset, unpackedRoot, found.node, found.asarPath, destDir);
      extracted.push(pkgName);

      const pkgJsonPath = join(destDir, 'package.json');
      if (existsSync(pkgJsonPath)) {
        try {
          const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
          const depGroups = [
            pkgJson.dependencies || {},
            pkgJson.peerDependencies || {},
          ];
          for (const group of depGroups) {
            for (const depName of Object.keys(group)) {
              if (!seen.has(depName)) queue.push(depName);
            }
          }
        } catch {
          // ignore malformed package.json
        }
      }
    }

    writeFileSync(
      markerPath,
      JSON.stringify({ asarPath, asarMtimeMs, extracted }, null, 2),
      'utf8',
    );
    return { ok: true, cached: false, source: 'asar', asarAvailable: true, outRoot, asarPath, extracted };
  } finally {
    closeSync(fd);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const force = process.argv.includes('--force');
  const result = ensureAsarDeps({ force });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
}
