// BC-12 预算设置（main 本机 JSON；只存阈值/开关，不含用量内容）。原子写 0600。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export interface BudgetSettings {
  /** 周期预算（USD）；null = 未设置 */
  limitUsd: number | null
  /** 用户显式开启：达到阈值后在新一轮开始前暂停（不打断进行中的工具调用） */
  pauseOnReach: boolean
}

const DEFAULTS: BudgetSettings = { limitUsd: null, pauseOnReach: false }

export function validateBudgetSettings(input: unknown): BudgetSettings {
  if (!input || typeof input !== 'object') throw new Error('预算设置必须是对象')
  const raw = input as Record<string, unknown>
  let limit: number | null = null
  if (raw.limitUsd !== null && raw.limitUsd !== undefined) {
    const n = Number(raw.limitUsd)
    if (!Number.isFinite(n) || n < 0) throw new Error('预算必须是非负数或 null')
    limit = n
  }
  return {
    limitUsd: limit,
    pauseOnReach: Boolean(raw.pauseOnReach),
  }
}

export class BudgetStore {
  constructor(private readonly filePath: string) {}

  load(): BudgetSettings {
    try {
      if (!existsSync(this.filePath)) return { ...DEFAULTS }
      return validateBudgetSettings(JSON.parse(readFileSync(this.filePath, 'utf-8')))
    } catch {
      return { ...DEFAULTS }
    }
  }

  /** 2026-11-29 审计修复（P1-3-8）：阈值提醒去重的**周期键**（YYYY-MM + 限值）。
   *  原实现只在进程内 Set 里记 `global:<limit>`——重启后同月重复提醒，跨月永不提醒。
   *  持久化「已提醒周期」到同一文件（随设置一起写，0600），即可跨重启/跨月都正确。 */
  notifiedPeriod(): string | null {
    try {
      if (!existsSync(this.filePath)) return null
      const raw = JSON.parse(readFileSync(this.filePath, 'utf-8')) as { notifiedPeriod?: unknown }
      return typeof raw.notifiedPeriod === 'string' ? raw.notifiedPeriod : null
    } catch {
      return null
    }
  }

  markNotified(period: string): void {
    try {
      const existing = existsSync(this.filePath)
        ? (JSON.parse(readFileSync(this.filePath, 'utf-8')) as Record<string, unknown>)
        : {}
      const dir = path.dirname(this.filePath)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      // 2026-12-01 审计 P2：固定 `.tmp` 名在双实例并发写时互相覆盖（一个实例 rename 走
      // 另一个已写入的临时文件或读到别人的半截内容）→ 带 pid+随机后缀。
      const tmp = `${this.filePath}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`
      writeFileSync(tmp, JSON.stringify({ ...existing, notifiedPeriod: period }, null, 2), {
        mode: 0o600,
      })
      renameSync(tmp, this.filePath)
    } catch {
      /* 提醒去重失效不应阻断用量入账 */
    }
  }

  save(input: unknown): BudgetSettings {
    const settings = validateBudgetSettings(input)
    const dir = path.dirname(this.filePath)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const tmp = `${this.filePath}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`
    // 保留 notifiedPeriod（改预算不应清掉「本月已提醒」——否则同月再提醒一次）
    const prior = this.notifiedPeriod()
    writeFileSync(
      tmp,
      JSON.stringify(prior ? { ...settings, notifiedPeriod: prior } : settings, null, 2),
      { mode: 0o600 },
    )
    renameSync(tmp, this.filePath)
    return settings
  }
}
