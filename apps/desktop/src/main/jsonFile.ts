// 2026-12-01 全量审计 P2：JSON 配置落盘的原子写。
//
// 原 configStore 直接 `writeFileSync(configPath(), ...)`——写一半断电/崩溃会留下
// 截断的 JSON；而所有读取方（reload / getApiKey）对解析失败都是静默回退空配置，
// 也就是**一次异常断电就会悄悄清空用户的 API Key 与全部设置**，且没有任何恢复路径。
// 这里采用与 trustPolicyStore 相同的耐久模板：同目录临时文件 → fsync → rename → 目录 fsync。
// 临时文件名带 pid+随机后缀：多进程/多实例并发写同一路径时不会互相踩临时文件。
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs'
import path from 'node:path'
import { syncDirBestEffort } from './fsDurability.js'

/**
 * 原子写入 JSON。失败时抛错且**不触碰目标文件**（原文件保持上一个完整版本）。
 * 父目录不存在时自动创建（配置目录常见首次写入场景）。
 * @param filePath 目标路径
 * @param data 任意可 JSON 序列化值（缩进 2 空格，与既有配置文件格式一致）
 * @param mode 文件权限，默认 0600（配置里可能有凭据）
 */
export function writeJsonAtomic(filePath: string, data: unknown, mode = 0o600): void {
  const dir = path.dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  let fd: number | null = null
  try {
    fd = openSync(tmp, 'w', mode)
    writeSync(fd, JSON.stringify(data, null, 2))
    fsyncSync(fd)
  } catch (e) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
      fd = null
    }
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    throw e
  } finally {
    if (fd !== null) closeSync(fd)
  }
  try {
    renameSync(tmp, filePath)
  } catch (e) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    throw e
  }
  syncDirBestEffort(dir)
}
