// 2026-11-29 审计修复（P1-3-10）：未注册事件不被拒绝，写侧无注册表校验。
//
// 原先 `logTimeline` 与 `appendTimelineEvent` 都只用 `TIMELINE_EVENT_SPECS[type]?.` 可选读取，
// 从未拒绝——任意字符串都能写进审计链，回放时没有任何消费方能解释它。
// 时间线是只写审计存储（ADR-019），写进去的脏事件没有清理手段。
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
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
})
