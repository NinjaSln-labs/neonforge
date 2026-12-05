import { describe, it, expect } from 'vitest'
import { initialState, type ConversationState } from '../../src/domain/conversationState'
import {
  TASK_SNAPSHOT_VERSION,
  fromTaskSnapshot,
  toTaskSnapshot,
} from '../../src/domain/taskSnapshot'

const richState = (): ConversationState => ({
  ...initialState(),
  goalConfirmed: true,
  planConfirmed: true,
  resolutionConfirmed: false,
  pending: 'plan',
  plannedFiles: new Set(['/test/index.html', '/test/style.css']),
  producedFiles: new Set(['/test/index.html']),
  filesApproved: true,
  lastToolFailed: true,
  decisionContent: {
    kind: 'plan',
    since: '2026-11-15T00:00:00.000Z',
    proposal: {
      summary: '写首页',
      files: [{ path: '/test/index.html', reason: '入口' }],
      assumptions: [{ text: '原生 HTML', source: 'model_inference' }],
      verificationPlan: ['打开页面'],
    },
  },
  deniedApprovals: [{ toolName: 'bash', subject: 'rm -rf build' }],
  rejectStreak: 2,
  lastRejectReason: { kind: 'scope', text: '不要动样式', target: 'style.css' },
  pendingRepeatCount: 3,
  unresolvedTextReplies: 1,
})

describe('taskSnapshot（A1 Task 跨重启快照）', () => {
  it('完整状态 → 快照 → 状态：确认位/集合/pending/决策内容/拒绝记忆全保留', () => {
    const state = richState()
    const snapshot = toTaskSnapshot(state)
    expect(snapshot.version).toBe(TASK_SNAPSHOT_VERSION)
    expect(snapshot.plannedFiles).toEqual(['/test/index.html', '/test/style.css'])
    expect(snapshot.producedFiles).toEqual(['/test/index.html'])
    expect(snapshot.decisionContent?.kind).toBe('plan')
    const restored = fromTaskSnapshot(snapshot)
    expect(restored).not.toBeNull()
    expect(restored?.goalConfirmed).toBe(true)
    expect(restored?.planConfirmed).toBe(true)
    expect(restored?.resolutionConfirmed).toBe(false)
    expect(restored?.pending).toBe('plan')
    expect([...(restored?.plannedFiles ?? [])]).toEqual(['/test/index.html', '/test/style.css'])
    expect([...(restored?.producedFiles ?? [])]).toEqual(['/test/index.html'])
    expect(restored?.filesApproved).toBe(true)
    expect(restored?.lastToolFailed).toBe(true)
    expect(restored?.decisionContent).toEqual(state.decisionContent)
    expect(restored?.deniedApprovals).toEqual(state.deniedApprovals)
    expect(restored?.rejectStreak).toBe(2)
    expect(restored?.lastRejectReason).toEqual(state.lastRejectReason)
    expect(restored?.pendingRepeatCount).toBe(3)
    expect(restored?.unresolvedTextReplies).toBe(1)
  })

  it('JSON 往返（localStorage 路径）后仍可恢复', () => {
    const restored = fromTaskSnapshot(JSON.parse(JSON.stringify(toTaskSnapshot(richState()))))
    expect(restored?.plannedFiles.has('/test/index.html')).toBe(true)
    expect(restored?.decisionContent?.proposal).toBeTruthy()
  })

  it('旧存档字符串假设 → 归一化为 model_inference（ADR-014 兼容）', () => {
    const snapshot = toTaskSnapshot(richState()) as unknown as Record<string, unknown>
    const legacy = {
      ...snapshot,
      decisionContent: {
        kind: 'plan',
        since: '2026-11-15T00:00:00.000Z',
        proposal: {
          summary: '旧方案',
          files: [{ path: '/test/a.html', reason: '入口' }],
          assumptions: ['旧假设'],
          verificationPlan: [],
        },
      },
    }
    const restored = fromTaskSnapshot(legacy)
    expect(restored).not.toBeNull()
    const dc = restored?.decisionContent
    expect(dc?.kind).toBe('plan')
    expect(dc?.proposal).toBeTruthy()
    if (dc?.kind !== 'plan' || !dc.proposal || !('assumptions' in dc.proposal)) return
    expect(dc.proposal.assumptions).toEqual([{ text: '旧假设', source: 'model_inference' }])
  })

  it('v1 旧快照仍可读；空字符串假设跳过（一条空串不得丢整个任务状态）', () => {
    const snapshot = toTaskSnapshot(richState()) as unknown as Record<string, unknown>
    const restored = fromTaskSnapshot({
      ...snapshot,
      version: 1,
      decisionContent: {
        kind: 'plan',
        since: 't',
        proposal: {
          summary: '旧方案',
          files: [{ path: '/test/a.html', reason: '入口' }],
          assumptions: ['', '旧假设'],
          verificationPlan: [],
        },
      },
    })
    expect(restored).not.toBeNull()
    expect(restored?.planConfirmed).toBe(true)
    const dc = restored?.decisionContent
    if (dc?.kind !== 'plan' || !dc.proposal || !('assumptions' in dc.proposal)) return
    expect(dc.proposal.assumptions).toEqual([{ text: '旧假设', source: 'model_inference' }])
  })

  // P3b（ADR-024）：goal 决策内容已退场——同语义（假设来源保留/非法来源整拒）用 plan 快照锁定
  it('结构化假设来源保留；非法来源 → 整快照拒绝（防来源标签丢失/乱标）', () => {
    const snapshot = toTaskSnapshot(richState()) as unknown as Record<string, unknown>
    const structured = {
      ...snapshot,
      decisionContent: {
        kind: 'plan',
        since: 't',
        proposal: {
          summary: '方案',
          goal: '目标',
          files: [{ path: '/test/a.html', reason: '入口' }],
          assumptions: [{ text: '用户选 React', source: 'user_choice' }],
          verificationPlan: [],
        },
      },
    }
    const restored = fromTaskSnapshot(structured)
    expect(restored?.decisionContent?.kind).toBe('plan')
    const dc = restored?.decisionContent
    if (dc?.kind !== 'plan' || !dc.proposal || !('assumptions' in dc.proposal)) return
    expect(dc.proposal.assumptions).toEqual([{ text: '用户选 React', source: 'user_choice' }])
    expect(
      fromTaskSnapshot({
        ...structured,
        decisionContent: {
          ...structured.decisionContent,
          proposal: {
            ...(structured.decisionContent.proposal as Record<string, unknown>),
            assumptions: [{ text: 'x', source: 'user' }],
          },
        },
      }),
    ).toBeNull()
  })

  it('P3b：旧快照 pending:"goal" → 归一为 none 且丢弃目标卡决策内容（不造无卡冻结点）', () => {
    const snapshot = toTaskSnapshot(richState()) as unknown as Record<string, unknown>
    const legacy = {
      ...snapshot,
      pending: 'goal',
      decisionContent: {
        kind: 'goal',
        since: 't',
        proposal: { statement: '旧目标', assumptions: [] },
      },
    }
    const restored = fromTaskSnapshot(legacy)
    expect(restored).not.toBeNull()
    expect(restored?.pending).toBe('none')
    expect(restored?.decisionContent).toBeUndefined()
    // 其余字段保留（确认位/清单）
    expect(restored?.planConfirmed).toBe(true)
  })

  it('版本不符 → null（不崩溃）', () => {
    expect(fromTaskSnapshot({ ...toTaskSnapshot(richState()), version: 99 })).toBeNull()
  })

  it('pending 枚举/必填字段类型非法 → null', () => {
    const snapshot = toTaskSnapshot(richState()) as unknown as Record<string, unknown>
    expect(fromTaskSnapshot({ ...snapshot, pending: 'execution' })).toBeNull()
    expect(fromTaskSnapshot({ ...snapshot, goalConfirmed: 'yes' })).toBeNull()
    expect(fromTaskSnapshot({ ...snapshot, plannedFiles: [1] })).toBeNull()
    expect(fromTaskSnapshot({ ...snapshot, deniedApprovals: [{}] })).toBeNull()
  })

  it('合法状态：resolution 确认后 planConfirmed=false 不被拒（A-025 任务边界）', () => {
    const state: ConversationState = {
      ...initialState(),
      goalConfirmed: true,
      planConfirmed: false,
      resolutionConfirmed: true,
      producedFiles: new Set(['/test/x.html']),
    }
    expect(fromTaskSnapshot(toTaskSnapshot(state))?.resolutionConfirmed).toBe(true)
  })

  it('历史存档：目标拒绝后 planConfirmed=true 组合仍可读（D-6 后不可达——只为旧存档保真）', () => {
    // 2026-12-01 全量审计 D-6 之前，拒绝换目标会留下 goalConfirmed=false/planConfirmed=true。
    // 现在该组合不再由任何合法转换产生（userDecided 的 goal 拒绝分支同步清 planConfirmed），
    // 但用户磁盘上的旧存档可能含有它——恢复必须继续接受，不能因历史缺陷拒绝整份任务状态。
    const state: ConversationState = {
      ...initialState(),
      goalConfirmed: false,
      planConfirmed: true,
      plannedFiles: new Set(['/test/a.js']),
    }
    expect(fromTaskSnapshot(toTaskSnapshot(state))?.planConfirmed).toBe(true)
  })

  it('可选字段损坏 → 丢弃该字段，不阻断其余快照', () => {
    const snapshot = toTaskSnapshot(richState()) as unknown as Record<string, unknown>
    const restored = fromTaskSnapshot({
      ...snapshot,
      pending: 'none',
      decisionContent: { kind: 'unknown', since: 't' },
      lastRejectReason: { kind: 'nope' },
    })
    expect(restored).not.toBeNull()
    expect(restored?.decisionContent).toBeUndefined()
    expect(restored?.lastRejectReason).toBeNull()
    expect(restored?.pending).toBe('none')
  })

  it('非 approval 决策点缺少可渲染内容 → 整快照拒绝（防卡渲染崩溃/卡死）', () => {
    const snapshot = toTaskSnapshot(richState()) as unknown as Record<string, unknown>
    expect(
      fromTaskSnapshot({
        ...snapshot,
        decisionContent: { kind: 'plan', since: 't', proposal: { summary: 'x' } },
      }),
    ).toBeNull()
    expect(fromTaskSnapshot({ ...snapshot, decisionContent: undefined })).toBeNull()
  })

  it('proposal 嵌套字段结构非法 → 拒绝（防止卡渲染 TypeError）', () => {
    const snapshot = toTaskSnapshot(richState()) as unknown as Record<string, unknown>
    const badPlan = {
      kind: 'plan',
      since: 't',
      proposal: { summary: 'x', files: [{ path: 'a' }], assumptions: [], verificationPlan: [] },
    }
    expect(fromTaskSnapshot({ ...snapshot, decisionContent: badPlan })).toBeNull()
  })

  it('非对象/损坏 JSON 值 → null', () => {
    expect(fromTaskSnapshot(null)).toBeNull()
    expect(fromTaskSnapshot('broken')).toBeNull()
    expect(fromTaskSnapshot([])).toBeNull()
  })
})
