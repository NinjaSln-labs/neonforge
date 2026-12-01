// 落盘耐久性小工具（2026-11-29 审计第 4 节 LOW 级重复实现的收敛点）
// 原为 5 份逐字节相同的 syncDirBestEffort 副本（timelineOutbox / trustPolicyStore /
// permissionRulesStore / plannedFilesStore / stateTransaction）。合并的是**完全同一的实现**；
// 各调用点的注释差异（「平台不支持」/「Windows 等平台不支持」）在上文统一说明，避免维护五处措辞。
import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs'

/**
 * 把整个缓冲区写完（writeSync 可能短写——尤其大事件行/磁盘紧张时）。
 * 2026-12-01：此前 timelineOutbox 与 stateTransaction 各有一份 appendLineDurable，
 * 前者直接单次 writeSync 就 fsync —— 事件行很大（tool.requested 带完整 args、
 * assistant_done 带全文）时短写会让**半条 JSON 落盘**，下次读取按行 JSON.parse 失败即丢事件。
 * 收敛到本模块，统一用带短写防护的实现。
 */
function writeAll(fd: number, data: string): void {
  const buf = Buffer.from(data)
  let offset = 0
  while (offset < buf.length) {
    const written = writeSync(fd, buf, offset, buf.length - offset)
    if (written <= 0) throw new Error('写入未完成（短写）')
    offset += written
  }
}

/** 供整文件重写场景复用（outbox 快照等）：向已打开的 fd 写完整文本，带短写防护。 */
export function writeAllText(fd: number, data: string): void {
  writeAll(fd, data)
}

/**
 * 追加一行并 fsync（崩溃/断电时已入队事件不丢）。
 * 0600 权限与写入策略与两处原实现一致；差别只在于补齐了短写防护。 */
export function appendLineDurable(filePath: string, line: string): void {
  const fd = openSync(filePath, 'a', 0o600)
  try {
    writeAll(fd, line)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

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
