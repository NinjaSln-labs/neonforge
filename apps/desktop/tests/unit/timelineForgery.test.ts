// 2026-11-30 全量审计 P1-13：时间线是审计链——主进程权威事实不得由渲染层伪造
//
// 原 `timeline:log` handler 采信 renderer 给的 session/type/role/detail，只校验 type 是字符串。
// 渲染层可以写出 problem.closed / tool.executing / usage.recorded 等审计事件，
// 与 main 的真实发射点无法区分——等于让被审计方自己写审计日志。
//
// 修法：事件注册表（domain/timeline.ts）给每条事件加 emitter 标记：
//   emitter: 'main' = 主进程权威事实，renderer 经 IPC 发会被拒收（返回 { ok:false, error:'main-authority-event' }）
//   省略 = 'any'（renderer 自己观察到的事实：对话流、卡片生命周期、提案、引导）
// 本测试直接驱动真实 `timeline:log` handler，断言：
//   1. main 权威事件被拒收且不落盘
//   2. renderer 自己观察到的事件照常落盘（修复不能误封正常路径）
//   3. 注册表里标记为 main 的事件集合覆盖了各权威领域（防止将来新增权威事件忘记标记）
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const UD = '/tmp/nf-timeline-p13'

const handlers = new Map<string, (...args: unknown[]) => unknown>()
vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? UD : path.join(UD, name)),
  },
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn),
  },
  BrowserWindow: { getFocusedWindow: () => null, fromWebContents: () => null },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  Menu: { setApplicationMenu: () => {} },
  shell: { openExternal: async () => {} },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.from(''),
    decryptString: () => '',
  },
}))

import { TIMELINE_EVENT_SPECS, type TimelineEventType } from '../../src/domain/timeline'

function readSessionEvents(session: string): Array<{ type: string }> {
  // timelineFile 语义：userData/logs/timeline-<session>.jsonl（见 timelineLogger.timelineFile）
  const file = path.join(UD, 'logs', `timeline-${session}.jsonl`)
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { type: string })
}

describe('P1-13：timeline:log 拒收渲染层伪造的主进程权威事件', () => {
  beforeEach(async () => {
    rmSync(UD, { recursive: true, force: true })
    mkdirSync(path.join(UD, 'config'), { recursive: true })
    handlers.clear()
    const { setTimelineUserData, resetTimelineRuntimeState } =
      await import('../../src/main/timelineLogger.js')
    setTimelineUserData(UD)
    resetTimelineRuntimeState()
    const { registerIpc } = await import('../../src/main/ipc.js')
    registerIpc()
  })
  afterEach(() => {
    rmSync(UD, { recursive: true, force: true })
  })

  it('伪造 problem.closed → 拒收且不落盘', async () => {
    const log = handlers.get('timeline:log')!
    const r = (await log(
      {},
      {
        session: 'sess-forge',
        type: 'problem.closed',
        role: 'system',
        detail: { problemId: 'p1', verdict: 'passed' },
      },
    )) as { ok?: boolean; error?: string }
    expect(r?.ok).toBe(false)
    expect(r?.error).toBe('main-authority-event')
    expect(readSessionEvents('sess-forge')).toHaveLength(0)
  })

  it('伪造 tool.executing / usage.recorded / changeset.applied / queue.entry_enqueued → 全部拒收', async () => {
    const log = handlers.get('timeline:log')!
    const forged: Array<{ type: string; detail: Record<string, unknown> }> = [
      { type: 'tool.executing', detail: { name: 'write', approved: true } },
      { type: 'usage.recorded', detail: { provider: 'x', model: 'y', tokens: 1, cost: 0 } },
      { type: 'changeset.applied', detail: { changeId: 'c1', files: [] } },
      { type: 'queue.entry_enqueued', detail: { entryId: 'e1', taskRef: 't', position: 0 } },
    ]
    for (const f of forged) {
      const r = (await log({}, { session: 'sess-forge2', ...f })) as { ok?: boolean }
      expect(r?.ok).toBe(false)
    }
    expect(readSessionEvents('sess-forge2')).toHaveLength(0)
  })

  it('renderer 自己观察到的事件（对话/卡片/提案/引导）照常落盘', async () => {
    const log = handlers.get('timeline:log')!
    const legit: Array<{ type: string; role: string; detail: Record<string, unknown> }> = [
      { type: 'conversation.message_sent', role: 'user', detail: { content: '你好' } },
      { type: 'card.shown', role: 'system', detail: { card: 'goal' } },
      { type: 'proposal.plan', role: 'assistant', detail: { ok: true, summary: 's', files: [] } },
      {
        type: 'conversation.system_nudge',
        role: 'system',
        detail: { content: 'x', kind: 'nudge' },
      },
      { type: 'card.resolved', role: 'system', detail: { card: 'goal', action: 'confirm' } },
    ]
    for (const l of legit) {
      const r = (await log({}, { session: 'sess-legit', ...l })) as { ok?: unknown }
      // logTimeline 返回 true（已登记）——不得是拒收对象
      expect(r).not.toEqual({ ok: false, error: 'main-authority-event' })
    }
    const types = readSessionEvents('sess-legit').map((e) => e.type)
    expect(types).toEqual([
      'conversation.message_sent',
      'card.shown',
      'proposal.plan',
      'conversation.system_nudge',
      'card.resolved',
    ])
  })

  it('注册表标记自检：每个权威领域至少有一条 main-only 事件', () => {
    const spec = TIMELINE_EVENT_SPECS as Record<string, { domain: string; emitter?: string }>
    const mainOnlyDomains = new Set(
      Object.values(spec)
        .filter((s) => s.emitter === 'main')
        .map((s) => s.domain),
    )
    // 这六个领域的事实全部由 main 产生（落盘、门禁、进程、费用、扩展、验收）
    for (const d of ['security', 'usage', 'changeset', 'queue', 'extension', 'acceptance']) {
      expect(mainOnlyDomains.has(d), `领域 ${d} 没有标记任何 main-only 事件`).toBe(true)
    }
    // problem.closed / tool.executing 必须被标记（历史伪造面最大的两条）
    expect(spec['problem.closed']?.emitter).toBe('main')
    expect(spec['tool.executing']?.emitter).toBe('main')
  })

  it('未登记事件照旧拒收（P1-3-10 语义不被本修复影响）', async () => {
    const log = handlers.get('timeline:log')!
    // schema 只要求 type 是字符串——未登记类型交给 logTimeline 的注册表检查
    const r = await log({}, { session: 'sess-unknown', type: 'totally.made_up' })
    expect(readSessionEvents('sess-unknown')).toHaveLength(0)
    void r
  })
})

// 负对照记录（2026-11-30）：把 ipc.ts 里的 emitter 判定短路成 false →
// 「伪造 problem.closed」「伪造 tool.* / usage / changeset / queue」两条转红（事件确实落了盘）。
// 放行用例保持绿——它们证明修复没有把 renderer 正常路径一起封掉。
void (0 as unknown as TimelineEventType)
