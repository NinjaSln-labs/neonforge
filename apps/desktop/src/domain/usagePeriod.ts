// BC-12 周期结算（V2 / ADR-032）：自然月（UTC，`YYYY-MM`——与预算周期 currentPeriodKey 同口径）。
//
// 纯函数层：给定用量台账、已关账周期集合与「现在」，算出哪些已结束的周期还没关账、
// 每个周期的汇总（`total`）是什么。runner（main/usagePeriodClose.ts）负责发事件与持久化。
//
// 语义：
//   - 只有**严格早于当前周期**的周期才可关账（当月仍在累计，不结算）；
//   - 没有任何用量条目的周期不关账（不为空月份造「0 用量」事件）；
//   - 已关账的周期不重复结算（幂等——跨重启由持久化的 closed 集合保证）；
//   - 周期按时间升序结算（补关多个历史月份时顺序确定）；
//   - `total` 直接复用 summarizeUsage——计量/成本未知照实计数，不伪造真实 0。
import { summarizeUsage, type UsageEntry, type UsageSummary } from './usageLedger.js'

/** 周期键：UTC 自然月 `YYYY-MM`（与预算同口径） */
export const PERIOD_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/

/** 从 ISO 时间戳取周期键；格式不可识别 → null（该条目不计入任何周期） */
export function periodKeyOf(at: string): string | null {
  const key = at.slice(0, 7)
  return PERIOD_KEY_RE.test(key) ? key : null
}

export interface PeriodClose {
  /** 被关账的周期（`YYYY-MM`） */
  period: string
  /** 该周期全部条目的用量汇总（summarizeUsage——含 unknown 计数） */
  total: UsageSummary
}

/**
 * 计划本轮应关账的周期：已结束（< 当前周期）、有至少一条用量、且尚未关账。
 * 返回按 period 升序的 `PeriodClose[]`；无则空数组。
 */
export function planPeriodCloses(
  entries: readonly UsageEntry[],
  closedPeriods: readonly string[],
  nowIso: string,
): PeriodClose[] {
  const current = nowIso.slice(0, 7)
  if (!PERIOD_KEY_RE.test(current)) return []
  const closed = new Set(closedPeriods)
  const byPeriod = new Map<string, UsageEntry[]>()
  for (const e of entries) {
    const key = periodKeyOf(e.at)
    if (!key || key >= current || closed.has(key)) continue
    const list = byPeriod.get(key)
    if (list) list.push(e)
    else byPeriod.set(key, [e])
  }
  return [...byPeriod.keys()]
    .sort()
    .map((period) => ({ period, total: summarizeUsage(byPeriod.get(period)!) }))
}
