// BC-12 周期结算状态（main 本机 JSON：已关账周期列表）。原子写 0600。
// 只存周期键（`YYYY-MM`）——不含用量内容/密钥；用量事实仍在 usage.jsonl（append-only）。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { PERIOD_KEY_RE } from '../domain/usagePeriod.js'

/** 校验并去重 closed 列表；非数组/非法项丢弃（损坏容忍——最坏情况是重复结算一次，
 *  不能因状态文件坏掉阻断启动）。 */
export function validateClosedPeriods(input: unknown): string[] {
  if (!input || typeof input !== 'object') return []
  const raw = (input as { closed?: unknown }).closed
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const v of raw) {
    if (typeof v === 'string' && PERIOD_KEY_RE.test(v) && !out.includes(v)) out.push(v)
  }
  return out
}

export class UsagePeriodStore {
  constructor(private readonly filePath: string) {}

  closedPeriods(): string[] {
    try {
      if (!existsSync(this.filePath)) return []
      return validateClosedPeriods(JSON.parse(readFileSync(this.filePath, 'utf-8')))
    } catch {
      return []
    }
  }

  /** 标记周期已关账（幂等；保留已有列表，原子写 0600）。 */
  markClosed(period: string): void {
    if (!PERIOD_KEY_RE.test(period)) return
    const closed = this.closedPeriods()
    if (closed.includes(period)) return
    closed.push(period)
    const dir = path.dirname(this.filePath)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    // 与 budgetStore 同策略：带 pid+随机后缀的临时文件 + rename（防并发写互相覆盖半截）
    const tmp = `${this.filePath}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`
    writeFileSync(tmp, JSON.stringify({ closed }, null, 2), { mode: 0o600 })
    renameSync(tmp, this.filePath)
  }
}
