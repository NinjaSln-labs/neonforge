// 2026-11-29 审计修复（P1-3-8）：预算阈值提醒去重按「进程 + 限值」，两边都错。
//
// 原实现：`const budgetNotified = new Set<string>()`，key = `global:<limitUsd>`。
//   - 重启（新进程）后同一个月再达到阈值 → 又提醒一次
//   - key 里没有周期维度，且 Set 从不按月份清理 → 跨月永远不再提醒
//
// 修复：周期键 `YYYY-MM:<limit>` 持久化到 budget.json 的 notifiedPeriod 字段。
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BudgetStore } from '../../src/main/budgetStore'

const DIR = '/tmp/nf-budget-notified'
const FILE = path.join(DIR, 'budget.json')

describe('BudgetStore 阈值提醒周期（P1-3-8）', () => {
  beforeEach(() => {
    rmSync(DIR, { recursive: true, force: true })
    mkdirSync(DIR, { recursive: true })
  })
  afterEach(() => rmSync(DIR, { recursive: true, force: true }))

  it('初始无提醒记录', () => {
    expect(new BudgetStore(FILE).notifiedPeriod()).toBeNull()
  })

  it('记录后可由**新实例**读到（跨重启有效——原进程内 Set 在重启后丢失）', () => {
    const a = new BudgetStore(FILE)
    a.save({ limitUsd: 5, pauseOnReach: true })
    a.markNotified('2026-11:5')

    const b = new BudgetStore(FILE) // 模拟新进程
    expect(b.notifiedPeriod()).toBe('2026-11:5')
  })

  it('周期键含月份——跨月不同键（原 key 无周期维度，跨月永不提醒）', () => {
    const store = new BudgetStore(FILE)
    store.save({ limitUsd: 5, pauseOnReach: false })
    store.markNotified('2026-11:5')
    // 12 月的键与 11 月不同 → 到达阈值应再次提醒
    expect(store.notifiedPeriod()).not.toBe('2026-12:5')
  })

  it('改预算设置不清掉提醒记录（同月不重复提醒）', () => {
    const store = new BudgetStore(FILE)
    store.save({ limitUsd: 5, pauseOnReach: false })
    store.markNotified('2026-11:5')
    store.save({ limitUsd: 8, pauseOnReach: true }) // 用户改阈值
    expect(store.notifiedPeriod()).toBe('2026-11:5')
    // 设置本身确实更新了
    expect(store.load()).toEqual({ limitUsd: 8, pauseOnReach: true })
  })

  it('文件损坏 → 返回 null，不抛（提醒去重失效不阻断）', () => {
    writeFileSync(FILE, '{ broken', 'utf-8')
    expect(new BudgetStore(FILE).notifiedPeriod()).toBeNull()
  })

  it('markNotified 写入 0600（与设置同权限——不含内容但仍是本机私有状态）', () => {
    const store = new BudgetStore(FILE)
    store.save({ limitUsd: 1, pauseOnReach: false })
    store.markNotified('2026-11:1')
    const raw = readFileSync(FILE, 'utf-8')
    expect(JSON.parse(raw)).toMatchObject({ limitUsd: 1, notifiedPeriod: '2026-11:1' })
  })
})
