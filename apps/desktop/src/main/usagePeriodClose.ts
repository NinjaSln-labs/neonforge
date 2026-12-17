// BC-12 周期结算 runner（V2 / ADR-032）：把已结束且未关账的自然月各结算一次。
//
// 触发点（两处，幂等）：
//   - 应用启动（main.ts whenReady → registerIpc 之后）——处理「应用关着的时候跨月了」；
//   - 每次用量入账后（ipc.ts recordUsage）——处理「应用开着跨月，下一条用量落在新月份」。
//
// 顺序保证：先 `emit`（事件进 timeline outbox）成功，再 `markClosed`（持久化关账标记）；
// 时间线不可用（emit 返回 false）→ 本轮不关账、下次重试（结算事件不丢、不重复）。
import type { OutboxEvent } from './timelineOutbox.js'
import type { UsageEntry } from '../domain/usageLedger.js'
import { planPeriodCloses, type PeriodClose } from '../domain/usagePeriod.js'
import { logTimeline } from './timelineLogger.js'
import { getUsageStore } from './usageStore.instance.js'
import { getUsagePeriodStore } from './usagePeriodStore.instance.js'

/** usage.period_closed 的事件形态（载荷键 period/total 与 timeline 注册表 detailKeys 一致） */
export function periodClosedEvent(close: PeriodClose): OutboxEvent {
  return {
    type: 'usage.period_closed',
    role: 'system',
    detail: { period: close.period, total: close.total },
  }
}

export interface PeriodCloseDeps {
  entries(): UsageEntry[]
  closedPeriods(): string[]
  /** 发结算事件；返回 false = 时间线不可用（本轮不关账） */
  emit(close: PeriodClose): boolean
  markClosed(period: string): void
}

/** 可注入依赖的 runner（单测直接驱动；默认实现在 runUsagePeriodClose） */
export function closeDuePeriods(nowIso: string, deps: PeriodCloseDeps): PeriodClose[] {
  const closes = planPeriodCloses(deps.entries(), deps.closedPeriods(), nowIso)
  const emitted: PeriodClose[] = []
  for (const c of closes) {
    if (!deps.emit(c)) break
    deps.markClosed(c.period)
    emitted.push(c)
  }
  return emitted
}

/** 默认接线：真实用量台账 + 真实已关账状态 + timeline outbox。 */
export function runUsagePeriodClose(now: Date = new Date()): PeriodClose[] {
  return closeDuePeriods(now.toISOString(), {
    entries: () => getUsageStore().load(),
    closedPeriods: () => getUsagePeriodStore().closedPeriods(),
    markClosed: (period) => getUsagePeriodStore().markClosed(period),
    emit: (c) => logTimeline(periodClosedEvent(c)),
  })
}
