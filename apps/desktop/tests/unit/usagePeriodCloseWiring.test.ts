// BC-12 周期结算默认接线（ADR-032）：真实 UsageStore / UsagePeriodStore / timelineLogger
// 在隔离 userData 下跑 runUsagePeriodClose——锁住「启动/入账触发的默认路径」确实
// 发 usage.period_closed 并持久化关账标记（幂等）。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const UD = '/tmp/nf-usage-period-wiring'

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) =>
      name === 'userData' ? '/tmp/nf-usage-period-wiring' : `/tmp/nf-usage-period-wiring/${name}`,
  },
}))

import { runUsagePeriodClose } from '../../src/main/usagePeriodClose'
import {
  resetTimelineRuntimeState,
  setTimelineUserData,
  timelineFile,
} from '../../src/main/timelineLogger'
import { createUsageEntry } from '../../src/domain/usageLedger'

function usageLine(id: string, at: string) {
  return JSON.stringify(
    createUsageEntry({
      id,
      at,
      provider: 'p',
      model: 'm',
      promptTokens: 100,
      completionTokens: 10,
      reasoningTokens: 0,
      cacheHitTokens: null,
      cacheMissTokens: null,
    }),
  )
}

function timelineEvents(): Array<{ type?: string; detail?: Record<string, unknown> }> {
  const file = timelineFile(undefined)
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { type?: string; detail?: Record<string, unknown> })
}

describe('runUsagePeriodClose 默认接线（真实 stores + timeline）', () => {
  beforeEach(() => {
    rmSync(UD, { recursive: true, force: true })
    mkdirSync(path.join(UD, 'logs'), { recursive: true })
    setTimelineUserData(UD)
    resetTimelineRuntimeState()
  })
  afterEach(() => {
    resetTimelineRuntimeState()
    rmSync(UD, { recursive: true, force: true })
  })

  it('旧周期用量 → 发 usage.period_closed + 写 usage-periods.json；再跑幂等不重复', () => {
    writeFileSync(
      path.join(UD, 'logs', 'usage.jsonl'),
      `${usageLine('a', '2026-11-02T00:00:00.000Z')}\n${usageLine('b', '2026-12-02T00:00:00.000Z')}\n`,
      'utf-8',
    )
    const closed = runUsagePeriodClose(new Date('2026-12-15T10:00:00.000Z'))
    expect(closed.map((c) => c.period)).toEqual(['2026-11'])

    const state = JSON.parse(
      readFileSync(path.join(UD, 'config', 'usage-periods.json'), 'utf-8'),
    ) as { closed?: string[] }
    expect(state.closed).toEqual(['2026-11'])

    const events = timelineEvents().filter((e) => e.type === 'usage.period_closed')
    expect(events).toHaveLength(1)
    expect(events[0]?.detail?.period).toBe('2026-11')
    const total = events[0]?.detail?.total as { totalTokens?: number; entries?: number }
    expect(total.entries).toBe(1)
    expect(total.totalTokens).toBe(110)

    // 同一个月再次启动 → 已关账，不重复发事件
    expect(runUsagePeriodClose(new Date('2026-12-20T10:00:00.000Z'))).toEqual([])
    expect(timelineEvents().filter((e) => e.type === 'usage.period_closed')).toHaveLength(1)
  })

  it('跨月后再入账（新月份条目已在台账）→ 下一周期关账', () => {
    writeFileSync(
      path.join(UD, 'logs', 'usage.jsonl'),
      `${usageLine('a', '2026-11-02T00:00:00.000Z')}\n`,
      'utf-8',
    )
    runUsagePeriodClose(new Date('2026-12-15T10:00:00.000Z'))
    expect(timelineEvents().filter((e) => e.type === 'usage.period_closed')).toHaveLength(1)

    // 模拟：12 月入账（append 条目）后到 1 月再检查 → 12 月关账，11 月不重复
    writeFileSync(
      path.join(UD, 'logs', 'usage.jsonl'),
      `${usageLine('a', '2026-11-02T00:00:00.000Z')}\n${usageLine('b', '2026-12-02T00:00:00.000Z')}\n`,
      'utf-8',
    )
    const closed = runUsagePeriodClose(new Date('2027-01-02T10:00:00.000Z'))
    expect(closed.map((c) => c.period)).toEqual(['2026-12'])
    const periods = timelineEvents()
      .filter((e) => e.type === 'usage.period_closed')
      .map((e) => e.detail?.period)
    expect(periods).toEqual(['2026-11', '2026-12'])
  })
})
