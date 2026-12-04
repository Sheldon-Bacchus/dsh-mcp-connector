/**
 * Strict JSON document loading for connector-owned state files (P0-3).
 *
 * 规则：只有 ENOENT 才是“还没有状态”；读取失败（EBUSY/EPERM/EISDIR…）、
 * JSON 损坏、结构不受支持一律先备份为 `<file>.corrupt-<Date.now()>`，
 * 再由调用方决定 fail-closed（拒绝写入），绝不能用空状态覆盖用户数据。
 *
 * 该模块只做文件系统操作，不依赖 stores / grant-journal，避免循环引用。
 */
import { copyFileSync, readFileSync, renameSync } from 'node:fs';

/** 备份损坏文件；返回备份路径，失败返回 null（调用方仍应拒绝覆盖写入）。 */
export function quarantineCorruptJsonFile(filePath, { now = Date.now(), logger } = {}) {
  if (!filePath) return null;
  const candidate = `${filePath}.corrupt-${now}`;
  try {
    renameSync(filePath, candidate);
    return candidate;
  } catch (renameError) {
    try {
      copyFileSync(filePath, candidate);
      return candidate;
    } catch (copyError) {
      logger?.warn?.(`corrupt JSON backup failed for ${filePath}: ${copyError?.message ?? String(copyError)}`);
      return null;
    }
  }
}

/**
 * 同步严格读取：
 * - { status: 'missing' } 仅当 ENOENT；
 * - { status: 'ok', value }；
 * - { status: 'corrupt', backupPath, error } 其余全部情况（已尽力备份）。
 */
export function loadJsonFileStrict(filePath, { now = Date.now(), logger } = {}) {
  let rawText;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'missing', value: null, backupPath: null, error: null };
    const backupPath = quarantineCorruptJsonFile(filePath, { now, logger });
    return { status: 'corrupt', value: null, backupPath, error };
  }
  try {
    return { status: 'ok', value: JSON.parse(rawText), backupPath: null, error: null };
  } catch (error) {
    const backupPath = quarantineCorruptJsonFile(filePath, { now, logger });
    return { status: 'corrupt', value: null, backupPath, error };
  }
}
