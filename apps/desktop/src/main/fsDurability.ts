// 落盘耐久性小工具（2026-11-29 审计第 4 节 LOW 级重复实现的收敛点）
// 原为 5 份逐字节相同的 syncDirBestEffort 副本（timelineOutbox / trustPolicyStore /
// permissionRulesStore / plannedFilesStore / stateTransaction）。合并的是**完全同一的实现**；
// 各调用点的注释差异（「平台不支持」/「Windows 等平台不支持」）在上文统一说明，避免维护五处措辞。
import { closeSync, fsyncSync, openSync } from 'node:fs'

/** 目录 fsync（尽力而为）：rename/新建文件后把目录项也刷到磁盘，防断电丢失目录变更。
 * Windows 等平台不支持对目录 open/fsync → 静默忽略（调用方本就不以它判定成败）。 */
export function syncDirBestEffort(dir: string): void {
  let fd: number | null = null
  try {
    fd = openSync(dir, 'r')
    fsyncSync(fd)
  } catch {
    /* 平台不支持目录 fsync——忽略 */
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* 忽略 */
      }
    }
  }
}

/** 文件名安全清洗（会话 ID 是 UUID，防御性清洗——防路径注入）。
 * 只保留 ASCII 字母数字与 `-` `_`；其余字符（含 `/` `\` `.` 与 Unicode）逐字符替换为 `_`。
 * 注意：不做大小写归一，也不处理 Windows 保留名——调用方使用的会话 ID 形态已足够安全。 */
export function safeFileName(s: string): string {
  return s.replace(/[^a-zA-Z0-9-_]/g, '_')
}
