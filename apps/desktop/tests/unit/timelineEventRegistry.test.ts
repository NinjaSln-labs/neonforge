// 2026-11-29 审计修复（P1-3-10）：未注册事件不被拒绝，写侧无注册表校验。
//
// 原先 `logTimeline` 与 `appendTimelineEvent` 都只用 `TIMELINE_EVENT_SPECS[type]?.` 可选读取，
// 从未拒绝——任意字符串都能写进审计链，回放时没有任何消费方能解释它。
// 时间线是只写审计存储（ADR-019），写进去的脏事件没有清理手段。
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const UD = '/tmp/nf-timeline-registry'
vi.mock('electron', () => ({
  app: { getPath: () => UD, isPackaged: false },
  ipcMain: { handle: () => {} },
  BrowserWindow: { getFocusedWindow: () => null, fromWebContents: () => null },
}))

import { isTimelineEventType } from '../../src/domain/timeline'
import {
  logTimeline,
  resetTimelineRuntimeState,
  setTimelineUserData,
  timelineFile,
} from '../../src/main/timelineLogger'

describe('时间线事件注册表（P1-3-10）', () => {
  beforeEach(() => {
    rmSync(UD, { recursive: true, force: true })
    mkdirSync(UD, { recursive: true })
    setTimelineUserData(UD)
    resetTimelineRuntimeState()
  })
  afterEach(() => {
    rmSync(UD, { recursive: true, force: true })
  })

  it('isTimelineEventType：已登记 true / 未登记 false', () => {
    expect(isTimelineEventType('problem.created')).toBe(true)
    expect(isTimelineEventType('tool.executing')).toBe(true)
    expect(isTimelineEventType('totally.made_up')).toBe(false)
    // 原型链上的键不得冒充已登记类型
    expect(isTimelineEventType('toString')).toBe(false)
    expect(isTimelineEventType('constructor')).toBe(false)
  })

  it('未登记事件 → 返回 false 且不落盘', () => {
    const ok = logTimeline({
      session: 's1',
      type: 'totally.made_up' as never,
      role: 'system',
      detail: { x: 1 },
    })
    expect(ok).toBe(false)
    expect(existsSync(timelineFile('s1'))).toBe(false)
  })

  it('已登记事件 → 正常落盘（回归：校验不误伤）', () => {
    const ok = logTimeline({
      session: 's2',
      type: 'problem.created',
      role: 'system',
      detail: { problemId: 'p1', title: '标题' },
    })
    expect(ok).toBe(true)
    const line = readFileSync(timelineFile('s2'), 'utf-8').trim()
    expect(JSON.parse(line)).toMatchObject({ type: 'problem.created', session: 's2' })
  })

  it('拒绝发生在入口——不产出 DLQ 文件（不是「入队成功、投递失败」）', async () => {
    logTimeline({ session: 's3', type: 'nope.nope' as never, role: 'system', detail: {} })
    // DLQ 落在 userData/logs/timeline-dlq.jsonl（timelineLogger 内部路径，未导出）
    expect(existsSync(path.join(UD, 'logs', 'timeline-dlq.jsonl'))).toBe(false)
    expect(existsSync(path.join(UD, 'logs', 'timeline-outbox.jsonl'))).toBe(false)
  })

  // 2026-12-05 ADR-023 自抓缺陷：快速路径新增 4 个 tlog 事件（plan.auto_confirmed /
  // completion.quick_resolved / plan.quick_fallback / quick.authorization_skipped）——
  // 运行时 logTimeline 在入口拒绝未登记类型（fail-closed），生产里等于每条轻任务都打
  // console.error 噪音、回退原因永远落不进审计链，而单测/构建全绿，没有任何测试会抓到。
  // 类级防线：扫源码里每一条 tlog('<type>') 字面量，必须全部已登记（新增事件忘了登记 → 这里红）。
  it('源码中每一处 tlog("类型") 字面量都必须已登记（防快速路径事件漏登记）', () => {
    const rendererDir = path.join(__dirname, '../../src/renderer')
    const files = readdirSync(rendererDir).filter((n) => n.endsWith('.ts') || n.endsWith('.tsx'))
    const emitted: Array<{ type: string; file: string }> = []
    for (const file of files) {
      const text = readFileSync(path.join(rendererDir, file), 'utf-8')
      // 只匹配调用形态 tlog('a.b', …) / emit('a.b', …)；模板串与变量不在此契约范围（运行时由调用方负责）
      const re = /(?:tlog|emit)\(\s*'([a-z][a-z0-9._-]+)'/g
      for (const m of text.matchAll(re)) emitted.push({ type: m[1], file })
    }
    expect(emitted.length).toBeGreaterThan(20) // 扫描本身不能空转
    const unregistered = emitted.filter((e) => !isTimelineEventType(e.type))
    expect(unregistered).toEqual([])
  })
})
