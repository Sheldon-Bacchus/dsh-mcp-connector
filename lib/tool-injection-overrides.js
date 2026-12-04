/**
 * 单工具常驻覆写服务（`tool_injection_overrides`）：
 * 允许为 `session` 模式的连接标记个别高频工具为单工具常驻，
 * 无需整台连接设为 `always`。遵守 `hostGovernance` 禁用优先与 `connectionScopes` 隔离优先。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';
import { toolInjectionOverridesDocumentSchema } from './schema.js';
import { validateSinglePublicToolName } from './session-tool-grants.js';

const tZh = createTranslator(DEFAULT_LOCALE);

function cloneEntry(entry) {
  return {
    connectionKey: String(entry.connectionKey),
    publicName: String(entry.publicName),
    mode: 'always',
    updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
  };
}

function formatZodIssues(error) {
  return error.issues
    .map((issue) => (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('; ');
}

export function validateToolInjectionOverridesDocument(raw, { t = tZh } = {}) {
  const parsed = toolInjectionOverridesDocumentSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(t('单工具常驻配置校验失败：{issues}', { issues: formatZodIssues(parsed.error) }));
  }
  return parsed.data;
}

function emptyDocument() {
  return {
    key: 'active',
    version: 1,
    revision: 0,
    updatedAt: 0,
    overrides: [],
  };
}

function corruptStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export class ToolInjectionOverrideService {
  constructor(store, { now = () => Date.now(), t = tZh, logger = null, corruptBackupDir = null } = {}) {
    this.store = store;
    this.now = now;
    this.t = t;
    this.logger = logger;
    this.corruptBackupDir = corruptBackupDir;
    // P0-3: 读取失败（非 ENOENT）或内容损坏时闩锁，拒绝后续写入覆盖真实配置。
    this.storageBlockedReason = null;
    this.writeQueue = Promise.resolve();
    this.document = {
      key: 'active',
      version: 1,
      revision: 0,
      updatedAt: 0,
      overrides: [],
    };
  }

  assertWritable() {
    if (this.storageBlockedReason) {
      throw new Error(this.t('单工具常驻配置存储不可用（已备份损坏文件并拒绝覆盖）：{reason}', {
        reason: this.storageBlockedReason,
      }));
    }
  }

  backupCorrupt(rawValue, reason) {
    if (!this.corruptBackupDir) {
      this.logger?.warn?.(`tool-injection-overrides corrupt storage (no backup dir configured): ${reason}`);
      return null;
    }
    try {
      mkdirSync(this.corruptBackupDir, { recursive: true });
      const file = join(this.corruptBackupDir, `tool-injection-overrides.corrupt-${corruptStamp()}.json`);
      const payload = rawValue === undefined ? { reason, capturedAt: new Date().toISOString() } : rawValue;
      writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
      this.logger?.warn?.(`tool-injection-overrides corrupt storage backed up to ${file}: ${reason}`);
      return file;
    } catch (err) {
      this.logger?.warn?.(`tool-injection-overrides corrupt backup failed: ${err?.message ?? String(err)}`);
      return null;
    }
  }

  markStorageBlocked(reason) {
    if (!this.storageBlockedReason) this.storageBlockedReason = reason;
    this.logger?.warn?.(`tool-injection-overrides storage blocked: ${reason}`);
  }

  enqueue(task) {
    const next = this.writeQueue.catch(() => {}).then(task);
    this.writeQueue = next;
    return next;
  }

  async load() {
    return this.enqueue(async () => {
      let stored;
      try {
        stored = await this.store.get();
      } catch (err) {
        if (err?.code === 'ENOENT') {
          stored = undefined;
        } else {
          // P0-3: 非 ENOENT 的读取错误（EBUSY/EPERM/解析失败等）不得当作空配置。
          this.backupCorrupt(undefined, `read failed: ${err?.message ?? String(err)}`);
          this.markStorageBlocked(`read failed: ${err?.message ?? String(err)}`);
          this.document = emptyDocument();
          return this.snapshot();
        }
      }
      if (!stored) {
        this.document = emptyDocument();
        return this.snapshot();
      }
      let validated;
      try {
        validated = validateToolInjectionOverridesDocument(stored, { t: this.t });
      } catch (err) {
        this.backupCorrupt(stored, `invalid document: ${err?.message ?? String(err)}`);
        this.markStorageBlocked(`invalid document: ${err?.message ?? String(err)}`);
        this.document = emptyDocument();
        return this.snapshot();
      }
      this.document = validated;
      return this.snapshot();
    });
  }

  snapshot() {
    return {
      key: 'active',
      version: 1,
      revision: this.document.revision,
      updatedAt: this.document.updatedAt,
      overrides: this.document.overrides.map(cloneEntry),
    };
  }

  isAlways(connectionKey, publicName) {
    if (!connectionKey || !publicName) return false;
    return this.document.overrides.some(
      (entry) => entry.connectionKey === connectionKey && entry.publicName === publicName && entry.mode === 'always',
    );
  }

  hasAlwaysForConnection(connectionKey) {
    if (!connectionKey) return false;
    return this.document.overrides.some(
      (entry) => entry.connectionKey === connectionKey && entry.mode === 'always',
    );
  }

  alwaysPublicNamesForConnection(connectionKey) {
    if (!connectionKey) return [];
    return this.document.overrides
      .filter((entry) => entry.connectionKey === connectionKey && entry.mode === 'always')
      .map((entry) => entry.publicName);
  }

  async setToolAlways({ connectionKey, publicName, always } = {}, { expectedRevision } = {}) {
    return this.enqueue(async () => {
      this.assertWritable();
      if (expectedRevision !== undefined && expectedRevision !== this.document.revision) {
        throw new Error(this.t('单工具常驻配置已变化（当前 revision={revision}），请刷新后重试', { revision: this.document.revision }));
      }
      const key = typeof connectionKey === 'string' ? connectionKey.trim() : '';
      if (!key) throw new Error(this.t('connectionKey 必填'));
      const validPublicName = validateSinglePublicToolName(publicName, { t: this.t });
      if (typeof always !== 'boolean') {
        throw new Error(this.t('always 必须为布尔值'));
      }

      const current = this.document.overrides.map(cloneEntry);
      const existingIdx = current.findIndex(
        (entry) => entry.connectionKey === key && entry.publicName === validPublicName,
      );

      let nextOverrides;
      if (always) {
        if (existingIdx >= 0) {
          return {
            changed: false,
            previousRevision: this.document.revision,
            document: this.snapshot(),
          };
        }
        nextOverrides = [
          ...current,
          {
            connectionKey: key,
            publicName: validPublicName,
            mode: 'always',
            updatedAt: this.now(),
          },
        ].sort((a, b) => a.connectionKey.localeCompare(b.connectionKey) || a.publicName.localeCompare(b.publicName));
      } else {
        if (existingIdx < 0) {
          return {
            changed: false,
            previousRevision: this.document.revision,
            document: this.snapshot(),
          };
        }
        nextOverrides = current.filter((_, idx) => idx !== existingIdx);
      }

      const previousRevision = this.document.revision;
      const nextDoc = validateToolInjectionOverridesDocument({
        key: 'active',
        version: 1,
        revision: previousRevision + 1,
        updatedAt: this.now(),
        overrides: nextOverrides,
      }, { t: this.t });

      await this.store.put(nextDoc);
      this.document = nextDoc;
      return {
        changed: true,
        previousRevision,
        document: this.snapshot(),
      };
    });
  }

  async removeConnections(connectionKeys) {
    return this.enqueue(async () => {
      this.assertWritable();
      const drop = new Set([...(connectionKeys ?? [])].map(String));
      if (drop.size === 0) {
        return { changed: false, removed: 0, document: this.snapshot() };
      }
      const nextOverrides = this.document.overrides
        .filter((entry) => !drop.has(entry.connectionKey))
        .map(cloneEntry);
      const removed = this.document.overrides.length - nextOverrides.length;
      if (removed === 0) {
        return { changed: false, removed: 0, document: this.snapshot() };
      }
      const previousRevision = this.document.revision;
      const nextDoc = validateToolInjectionOverridesDocument({
        key: 'active',
        version: 1,
        revision: previousRevision + 1,
        updatedAt: this.now(),
        overrides: nextOverrides,
      }, { t: this.t });
      await this.store.put(nextDoc);
      this.document = nextDoc;
      return {
        changed: true,
        removed,
        previousRevision,
        document: this.snapshot(),
      };
    });
  }
}
