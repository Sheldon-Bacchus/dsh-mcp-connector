/**
 * `@领域组` 单文档服务：
 * - 首次启动或 `seeded !== true` 时在串行写锁内初始化默认 5 组并置 `seeded: true`；
 * - 用户删空所有组后保持 `seeded: true, groups: []`，重启不再复活；
 * - 所有写入走串行写队列 + zod 校验 + `expectedRevision` 乐观并发检查。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_LOCALE, createTranslator } from './i18n/index.js';
import { domainGroupItemSchema, domainGroupsDocumentSchema } from './schema.js';

const tZh = createTranslator(DEFAULT_LOCALE);

export const DEFAULT_DOMAIN_GROUPS = Object.freeze([
  { alias: '@影视', label: '影视创作', servers: ['tmdb', 'qmd', 'framethrower', 'dramaclaw'] },
  { alias: '@科研', label: '科研文献', servers: ['pubmed', 'rcsb', 'biomcp'] },
  { alias: '@编程', label: '代码工程', servers: ['repomix', 'gitnexus'] },
  { alias: '@爬虫', label: '网页抓取', servers: ['crawl4ai', 'scrapling'] },
  { alias: '@媒体', label: '媒体与素材', servers: ['rsshub', 'yt-dlp', 'asset-browser'] },
]);

function cloneGroup(group) {
  return {
    alias: String(group.alias),
    label: String(group.label),
    servers: [...group.servers],
  };
}

function formatZodIssues(error) {
  return error.issues
    .map((issue) => (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('; ');
}

function normalizeServerArray(input) {
  const rawList = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\s,，]+/).filter(Boolean)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    const trimmed = String(item ?? '').trim();
    if (!trimmed) continue;
    // Let schema reject reserved/invalid values (`drop`, `@alias`) explicitly instead of stripping them.
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function validateDomainGroupInput(input, { t = tZh } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(t('领域组参数必须是对象'));
  }
  const alias = typeof input.alias === 'string' ? input.alias.trim() : '';
  const rawLabel = typeof input.label === 'string' ? input.label.trim() : '';
  const label = rawLabel || (alias.startsWith('@') && alias.length > 1 ? alias.slice(1) : '');
  const servers = normalizeServerArray(input.servers);
  const parsed = domainGroupItemSchema.safeParse({ alias, label, servers });
  if (!parsed.success) {
    throw new Error(t('领域组校验失败：{issues}', { issues: formatZodIssues(parsed.error) }));
  }
  return parsed.data;
}

export function validateDomainGroupsDocument(raw, { t = tZh } = {}) {
  const parsed = domainGroupsDocumentSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(t('领域组文档校验失败：{issues}', { issues: formatZodIssues(parsed.error) }));
  }
  return parsed.data;
}

function emptyDocument() {
  return {
    key: 'active',
    version: 1,
    seeded: false,
    revision: 0,
    updatedAt: 0,
    groups: [],
  };
}

function corruptStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export class DomainGroupService {
  constructor(store, { now = () => Date.now(), t = tZh, logger = null, corruptBackupDir = null } = {}) {
    this.store = store;
    this.now = now;
    this.t = t;
    this.logger = logger;
    this.corruptBackupDir = corruptBackupDir;
    // P0-3: 读取失败（非 ENOENT）或内容损坏时置为闩锁，之后拒绝任何写入覆盖，
    // 避免把用户原有的领域组文档用默认/空文档覆盖掉。
    this.storageBlockedReason = null;
    this.writeQueue = Promise.resolve();
    this.document = {
      key: 'active',
      version: 1,
      seeded: false,
      revision: 0,
      updatedAt: 0,
      groups: [],
    };
  }

  assertWritable() {
    if (this.storageBlockedReason) {
      throw new Error(this.t('领域组存储不可用（已备份损坏文件并拒绝覆盖）：{reason}', {
        reason: this.storageBlockedReason,
      }));
    }
  }

  backupCorrupt(rawValue, reason) {
    if (!this.corruptBackupDir) {
      this.logger?.warn?.(('domain-groups corrupt storage (no backup dir configured): ' + reason));
      return null;
    }
    try {
      mkdirSync(this.corruptBackupDir, { recursive: true });
      const file = join(this.corruptBackupDir, `domain-groups.corrupt-${corruptStamp()}.json`);
      const payload = rawValue === undefined ? { reason, capturedAt: new Date().toISOString() } : rawValue;
      writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
      this.logger?.warn?.(`domain-groups corrupt storage backed up to ${file}: ${reason}`);
      return file;
    } catch (err) {
      this.logger?.warn?.(`domain-groups corrupt backup failed: ${err?.message ?? String(err)}`);
      return null;
    }
  }

  markStorageBlocked(reason) {
    if (!this.storageBlockedReason) this.storageBlockedReason = reason;
    this.logger?.warn?.(`domain-groups storage blocked: ${reason}`);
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
          // P0-3: EBUSY/EPERM/JSON 损坏等读取错误不能当空文档处理，否则随后的播种写会覆盖真实数据。
          this.backupCorrupt(undefined, `read failed: ${err?.message ?? String(err)}`);
          this.markStorageBlocked(`read failed: ${err?.message ?? String(err)}`);
          this.document = emptyDocument();
          return this.snapshot();
        }
      }
      if (!stored || stored.seeded !== true) {
        const nextRevision = Number.isInteger(stored?.revision) && stored.revision >= 0
          ? stored.revision + 1
          : 1;
        const seededDoc = validateDomainGroupsDocument({
          key: 'active',
          version: 1,
          seeded: true,
          revision: nextRevision,
          updatedAt: this.now(),
          groups: DEFAULT_DOMAIN_GROUPS.map(cloneGroup),
        }, { t: this.t });
        await this.store.put(seededDoc);
        this.document = seededDoc;
        return this.snapshot();
      }
      let validated;
      try {
        validated = validateDomainGroupsDocument(stored, { t: this.t });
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
      seeded: this.document.seeded === true,
      revision: this.document.revision,
      updatedAt: this.document.updatedAt,
      groups: this.document.groups.map(cloneGroup),
    };
  }

  list() {
    return this.document.groups.map(cloneGroup);
  }

  groupsForServer(serverName) {
    if (!serverName) return [];
    return this.document.groups
      .filter((group) => group.servers.includes(serverName))
      .map((group) => group.alias);
  }

  async saveGroup(input = {}, { expectedRevision } = {}) {
    return this.enqueue(async () => {
      this.assertWritable();
      const revToCheck = expectedRevision !== undefined ? expectedRevision : input.expectedRevision;
      if (revToCheck !== undefined && revToCheck !== this.document.revision) {
        throw new Error(this.t('领域组已变化（当前 revision={revision}），请刷新后重试', { revision: this.document.revision }));
      }
      const group = validateDomainGroupInput(input, { t: this.t });
      const hasOriginalAlias = typeof input.originalAlias === 'string';
      const originalAlias = hasOriginalAlias ? input.originalAlias.trim() : '';

      const currentGroups = this.document.groups.map(cloneGroup);
      const targetKey = group.alias.toLowerCase();
      let existingIdx = -1;

      if (hasOriginalAlias) {
        if (originalAlias !== '') {
          existingIdx = currentGroups.findIndex((item) => item.alias.toLowerCase() === originalAlias.toLowerCase());
          if (existingIdx < 0) {
            throw new Error(this.t('找不到领域组 "{alias}"', { alias: originalAlias }));
          }
        }
      } else if (input.mode !== 'create') {
        const exactIdx = currentGroups.findIndex((item) => item.alias === group.alias);
        if (exactIdx >= 0) {
          existingIdx = exactIdx;
        } else {
          const caseConflict = currentGroups.find((item) => item.alias.toLowerCase() === targetKey);
          if (caseConflict) {
            throw new Error(this.t('领域组别名 "{alias}" 与 "{existing}" 冲突（不区分大小写，已存在）', {
              alias: group.alias,
              existing: caseConflict.alias,
            }));
          }
        }
      }

      const nextGroups = currentGroups.filter((_item, idx) => idx !== existingIdx);
      if (nextGroups.some((item) => item.alias.toLowerCase() === targetKey)) {
        throw new Error(this.t('领域组别名 "{alias}" 已存在', { alias: group.alias }));
      }
      if (existingIdx >= 0) {
        nextGroups.splice(existingIdx, 0, group);
      } else {
        nextGroups.push(group);
      }

      const changed = JSON.stringify(currentGroups) !== JSON.stringify(nextGroups) || this.document.seeded !== true;
      if (!changed) {
        return {
          changed: false,
          previousRevision: this.document.revision,
          document: this.snapshot(),
        };
      }

      const previousRevision = this.document.revision;
      const nextDoc = validateDomainGroupsDocument({
        key: 'active',
        version: 1,
        seeded: true,
        revision: previousRevision + 1,
        updatedAt: this.now(),
        groups: nextGroups,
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

  async deleteGroup(input = {}, { expectedRevision } = {}) {
    return this.enqueue(async () => {
      this.assertWritable();
      const alias = typeof input === 'string' ? input.trim() : String(input?.alias ?? '').trim();
      const revToCheck = expectedRevision !== undefined
        ? expectedRevision
        : (typeof input === 'object' && input ? input.expectedRevision : undefined);
      if (revToCheck !== undefined && revToCheck !== this.document.revision) {
        throw new Error(this.t('领域组已变化（当前 revision={revision}），请刷新后重试', { revision: this.document.revision }));
      }
      if (!alias) {
        throw new Error(this.t('请指定要删除的领域组别名'));
      }
      const targetKey = alias.toLowerCase();
      const nextGroups = this.document.groups.filter((item) => item.alias.toLowerCase() !== targetKey);
      if (nextGroups.length === this.document.groups.length) {
        throw new Error(this.t('找不到领域组 "{alias}"', { alias }));
      }

      const previousRevision = this.document.revision;
      const nextDoc = validateDomainGroupsDocument({
        key: 'active',
        version: 1,
        seeded: true,
        revision: previousRevision + 1,
        updatedAt: this.now(),
        groups: nextGroups.map(cloneGroup),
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
}
