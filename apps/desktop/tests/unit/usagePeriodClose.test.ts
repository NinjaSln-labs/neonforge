// BC-12 周期结算（V2 / ADR-032）：自然月关账——领域纯函数、runner（含真实 timeline 落盘）、
// 已关账状态 store。锁住的核心承诺：
//   - 只有已结束（< 当前周期）且有用量、未关账的周期会被结算一次（升序、幂等）；
//   - 事件 `usage.period_closed` 载荷 {period, total}（total = 该周期 summarizeUsage，unknown 照实计）；
//   - 先 emit 成功再 markClosed——时间线不可用时下次重试，既不丢也不重复；
//   - 关账状态持久化（跨重启幂等）、损坏容忍、0600。
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createUsageEntry, type PriceTable } from '../../src/domain/usageLedger'
import { periodKeyOf, planPeriodCloses } from '../../src/domain/usagePeriod'
import { TIMELINE_EVENT_SPECS } from '../../src/domain/timeline'
import { UsagePeriodStore, validateClosedPeriods } from '../../src/main/usagePeriodStore'
import { closeDuePeriods, periodClosedEvent } from '../../src/main/usagePeriodClose'
import {
  logTimeline,
  resetTimelineRuntimeState,
  setTimelineUserData,
  timelineFile,
} from '../../src/main/timelineLogger'

const DIR = '/tmp/nf-usage-period'
const PERIOD_FILE = path.join(DIR, 'usage-periods.json')
const UD = '/tmp/nf-usage-period-ud'

/** 价格表：prompt $1/M、completion $2/M（p:m）——让成本可精确断言 */
const TABLE: PriceTable = {
  version: 'test-v1',
  models: { 'p:m': { promptPerMillion: 1, completionPerMillion: 2 } },
}

type EntryOver = Partial<Parameters<typeof createUsageEntry>[0]> & { id: string; at: string }

function entry(over: EntryOver) {
  return createUsageEntry(
    {
      provider: 'p',
      model: 'm',
      promptTokens: 100,
      completionTokens: 10,
      reasoningTokens: 0,
      cacheHitTokens: null,
      cacheMissTokens: null,
      ...over,
    },
    TABLE,
  )
}

const NOW = '2026-12-15T10:00:00.000Z' // 当前周期 2026-12

describe('periodKeyOf（周期键 YYYY-MM）', () => {
  it('取 ISO 时间戳的年月；非法格式 → null', () => {
    expect(periodKeyOf('2026-11-15T10:00:00.000Z')).toBe('2026-11')
    expect(periodKeyOf('not-a-date')).toBeNull()
    expect(periodKeyOf('')).toBeNull()
    expect(periodKeyOf('2026-13-01T00:00:00.000Z')).toBeNull()
  })
})

describe('planPeriodCloses（哪些已结束周期应关账）', () => {
  it('只有当月条目 → 不结算（当月仍在累计）', () => {
    expect(planPeriodCloses([entry({ id: 'a', at: '2026-12-01T00:00:00.000Z' })], [], NOW)).toEqual(
      [],
    )
  })

  it('上月有条目 → 返回该周期及 total（summarizeUsage 汇总）', () => {
    const closes = planPeriodCloses(
      [
        entry({ id: 'a', at: '2026-11-02T00:00:00.000Z', promptTokens: 100, completionTokens: 10 }),
        entry({ id: 'b', at: '2026-11-20T00:00:00.000Z', promptTokens: 200, completionTokens: 20 }),
        entry({ id: 'c', at: '2026-12-03T00:00:00.000Z', promptTokens: 999, completionTokens: 99 }),
      ],
      [],
      NOW,
    )
    expect(closes.map((c) => c.period)).toEqual(['2026-11'])
    const total = closes[0]!.total
    expect(total.entries).toBe(2) // 当月条目不计入
    expect(total.promptTokens).toBe(300)
    expect(total.completionTokens).toBe(30)
    expect(total.totalTokens).toBe(330)
    expect(total.cost).toBeCloseTo((300 * 1 + 30 * 2) / 1_000_000, 12)
    expect(total.unknownCostEntries).toBe(0)
    expect(total.usageUnknownEntries).toBe(0)
  })

  it('已关账的周期不再结算（幂等）', () => {
    const entries = [entry({ id: 'a', at: '2026-11-02T00:00:00.000Z' })]
    const first = planPeriodCloses(entries, [], NOW)
    expect(first.map((c) => c.period)).toEqual(['2026-11'])
    expect(planPeriodCloses(entries, ['2026-11'], NOW)).toEqual([])
  })

  it('多个历史月份按升序；跨年正确', () => {
    const entries = [
      entry({ id: 'a', at: '2025-12-02T00:00:00.000Z' }),
      entry({ id: 'b', at: '2025-11-02T00:00:00.000Z' }),
      entry({ id: 'c', at: '2026-01-02T00:00:00.000Z' }),
    ]
    const closes = planPeriodCloses(entries, [], '2026-02-01T00:00:00.000Z')
    expect(closes.map((c) => c.period)).toEqual(['2025-11', '2025-12', '2026-01'])
  })

  it('无条目的月份不关账（不为空月份造 0 用量事件）', () => {
    const entries = [
      entry({ id: 'a', at: '2026-09-02T00:00:00.000Z' }),
      entry({ id: 'b', at: '2026-11-02T00:00:00.000Z' }),
    ]
    const closes = planPeriodCloses(entries, [], NOW)
    expect(closes.map((c) => c.period)).toEqual(['2026-09', '2026-11'])
  })

  it('未来月份不结算；非法 at 条目被忽略；非法 now → 不结算', () => {
    const entries = [
      entry({ id: 'a', at: '2027-01-02T00:00:00.000Z' }),
      entry({ id: 'b', at: 'garbage' }),
    ]
    expect(planPeriodCloses(entries, [], NOW)).toEqual([])
    expect(
      planPeriodCloses([entry({ id: 'c', at: '2026-11-02T00:00:00.000Z' })], [], 'bad'),
    ).toEqual([])
  })

  it('total 诚实：未知成本计 unknownCostEntries、usageUnknown 不计入 token', () => {
    const entries = [
      entry({ id: 'a', at: '2026-11-02T00:00:00.000Z', provider: 'unknown', model: 'x' }),
      entry({
        id: 'b',
        at: '2026-11-03T00:00:00.000Z',
        provider: 'unknown',
        model: 'x',
        promptTokens: 50,
        completionTokens: 5,
        usageUnknown: true,
      }),
    ]
    const [close] = planPeriodCloses(entries, [], NOW)
    expect(close!.total.entries).toBe(2)
    expect(close!.total.unknownCostEntries).toBe(2) // 两条都无价格规则 → cost null（不按 0 计）
    expect(close!.total.cost).toBe(0)
    expect(close!.total.usageUnknownEntries).toBe(1)
    // usageUnknown 条目的 50/5 占位不计入——只剩 a 的 100/10（不被稀释、不冒充真实计量）
    expect(close!.total.promptTokens).toBe(100)
    expect(close!.total.completionTokens).toBe(10)
  })
})

describe('closeDuePeriods（runner：先 emit 后 markClosed）', () => {
  it('按升序逐个 emit 并 markClosed；已关账的不会重复 emit', () => {
    const entries = [
      entry({ id: 'a', at: '2026-09-02T00:00:00.000Z' }),
      entry({ id: 'b', at: '2026-10-02T00:00:00.000Z' }),
    ]
    const closed: string[] = []
    const emitted: string[] = []
    const deps = {
      entries: () => entries,
      closedPeriods: () => closed,
      emit: (c: { period: string }) => {
        emitted.push(c.period)
        return true
      },
      markClosed: (p: string) => closed.push(p),
    }
    expect(closeDuePeriods(NOW, deps).map((c) => c.period)).toEqual(['2026-09', '2026-10'])
    expect(emitted).toEqual(['2026-09', '2026-10'])
    expect(closed).toEqual(['2026-09', '2026-10'])
    // 第二次运行：全部已关账 → 无 emit
    expect(closeDuePeriods(NOW, deps)).toEqual([])
    expect(emitted).toEqual(['2026-09', '2026-10'])
  })

  it('emit 失败（时间线不可用）→ 不 markClosed 该周期，下次重试补上且不重复已成功项', () => {
    const entries = [
      entry({ id: 'a', at: '2026-09-02T00:00:00.000Z' }),
      entry({ id: 'b', at: '2026-10-02T00:00:00.000Z' }),
    ]
    const closed: string[] = []
    let failPeriod: string | null = '2026-10'
    const emitted: string[] = []
    const deps = {
      entries: () => entries,
      closedPeriods: () => closed,
      emit: (c: { period: string }) => {
        if (c.period === failPeriod) return false
        emitted.push(c.period)
        return true
      },
      markClosed: (p: string) => closed.push(p),
    }
    expect(closeDuePeriods(NOW, deps).map((c) => c.period)).toEqual(['2026-09'])
    expect(closed).toEqual(['2026-09'])
    failPeriod = null // 时间线恢复
    expect(closeDuePeriods(NOW, deps).map((c) => c.period)).toEqual(['2026-10'])
    expect(closed).toEqual(['2026-09', '2026-10'])
    expect(emitted).toEqual(['2026-09', '2026-10'])
  })
})

describe('usage.period_closed 事件与真实 timeline 落盘', () => {
  beforeEach(() => {
    rmSync(UD, { recursive: true, force: true })
    mkdirSync(UD, { recursive: true })
    setTimelineUserData(UD)
    resetTimelineRuntimeState()
  })
  afterEach(() => {
    resetTimelineRuntimeState()
    rmSync(UD, { recursive: true, force: true })
  })

  it('periodClosedEvent 载荷键与注册表 detailKeys 一致（period / total）', () => {
    const evt = periodClosedEvent(
      planPeriodCloses([entry({ id: 'a', at: '2026-11-02T00:00:00.000Z' })], [], NOW)[0]!,
    )
    expect(evt.type).toBe('usage.period_closed')
    expect(evt.role).toBe('system')
    expect(Object.keys(evt.detail ?? {}).sort()).toEqual(
      [...TIMELINE_EVENT_SPECS['usage.period_closed'].detailKeys!].sort(),
    )
    expect(evt.detail?.period).toBe('2026-11')
  })

  it('经 logTimeline 落到日期时间线（无会话）——重启再跑不重复', () => {
    const entries = [entry({ id: 'a', at: '2026-11-02T00:00:00.000Z', promptTokens: 100 })]
    const closed: string[] = []
    const deps = {
      entries: () => entries,
      closedPeriods: () => closed,
      emit: (c: Parameters<typeof periodClosedEvent>[0]) => logTimeline(periodClosedEvent(c)),
      markClosed: (p: string) => closed.push(p),
    }
    expect(closeDuePeriods(NOW, deps).map((c) => c.period)).toEqual(['2026-11'])
    expect(closeDuePeriods(NOW, deps)).toEqual([]) // 幂等：不再落第二条
    const lines = readFileSync(timelineFile(undefined), 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map(
        (l) =>
          JSON.parse(l) as {
            type?: string
            detail?: { period?: string; total?: { totalTokens?: number } }
          },
      )
    const closedEvents = lines.filter((e) => e.type === 'usage.period_closed')
    expect(closedEvents).toHaveLength(1)
    expect(closedEvents[0]?.detail?.period).toBe('2026-11')
    expect(closedEvents[0]?.detail?.total?.totalTokens).toBe(110)
  })
})

describe('UsagePeriodStore（已关账周期持久化）', () => {
  beforeEach(() => {
    rmSync(DIR, { recursive: true, force: true })
    mkdirSync(DIR, { recursive: true })
  })
  afterEach(() => rmSync(DIR, { recursive: true, force: true }))

  it('空文件 → 无已关账周期', () => {
    expect(new UsagePeriodStore(PERIOD_FILE).closedPeriods()).toEqual([])
  })

  it('markClosed 持久化——新实例（模拟重启）可读；重复标记幂等', () => {
    const a = new UsagePeriodStore(PERIOD_FILE)
    a.markClosed('2026-11')
    a.markClosed('2026-11')
    const b = new UsagePeriodStore(PERIOD_FILE)
    expect(b.closedPeriods()).toEqual(['2026-11'])
    b.markClosed('2026-12')
    expect(new UsagePeriodStore(PERIOD_FILE).closedPeriods()).toEqual(['2026-11', '2026-12'])
  })

  it('非法周期键被忽略；损坏文件 → []（不阻断启动），随后可重新写入', () => {
    const store = new UsagePeriodStore(PERIOD_FILE)
    store.markClosed('2026-99')
    store.markClosed('garbage')
    expect(store.closedPeriods()).toEqual([])
    rmSync(PERIOD_FILE, { force: true })
    writeFileSync(PERIOD_FILE, '{ broken', 'utf-8')
    expect(store.closedPeriods()).toEqual([])
    store.markClosed('2026-11')
    expect(store.closedPeriods()).toEqual(['2026-11'])
  })

  it('validateClosedPeriods：过滤非数组/非法项/重复', () => {
    expect(validateClosedPeriods(null)).toEqual([])
    expect(validateClosedPeriods({ closed: '2026-11' })).toEqual([])
    expect(
      validateClosedPeriods({ closed: ['2026-11', 42, '2026-11', '2026-13', '2025-01'] }),
    ).toEqual(['2026-11', '2025-01'])
  })
})
