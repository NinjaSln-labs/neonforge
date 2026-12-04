import { describe, it, expect, beforeEach } from 'vitest'
import {
  serializeMessages,
  saveSession,
  loadSession,
  loadSessionSnapshot,
  clearSession,
  loadWorkspaceSessionId,
  saveWorkspaceSessionId,
  workspaceSessionIdKey,
  SESSION_KEY,
  SESSION_MAX,
  SESSION_VERSION,
} from '../../src/renderer/sessionStore'
import { initialState, type DecisionContent } from '../../src/domain/conversationState'
import { toTaskSnapshot } from '../../src/domain/taskSnapshot'

function stubLocalStorage(): void {
  const store = new Map<string, string>()
  ;(globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v)
    },
    removeItem: (k: string) => {
      store.delete(k)
    },
    clear: () => {
      store.clear()
    },
  }
}

const DONE_MSG = {
  role: 'assistant' as const,
  content: '已处理',
  reasoning: '思考',
  status: 'done' as const,
}

describe('sessionStore（断点续做——会话持久化）', () => {
  beforeEach(() => stubLocalStorage())

  it('serializeMessages：过滤半截 streaming（只存完整）', () => {
    const msgs = [
      { role: 'user' as const, content: '帮我整理发票' },
      { role: 'assistant' as const, content: '', status: 'streaming' as const }, // 半截——丢弃
      DONE_MSG,
    ]
    const out = serializeMessages(msgs)
    expect(out).toHaveLength(2)
    expect(out[0].role).toBe('user')
    expect(out[1].content).toBe('已处理')
  })

  it('serializeMessages：toolCalls 仅完整状态', () => {
    const msgs = [
      DONE_MSG,
      {
        role: 'assistant' as const,
        content: '',
        status: 'done' as const,
        toolCalls: [
          { name: 'write', args: {}, status: 'done' as const, result: 'ok', file: '/x.ts' },
          { name: 'bash', args: {}, status: 'pending' as const }, // 半截——丢弃
        ],
      },
    ]
    const out = serializeMessages(msgs)
    const calls = out[1].toolCalls ?? []
    expect(calls).toHaveLength(1)
    expect(calls[0].name).toBe('write')
  })

  it('serializeMessages：待授权工具卡跨重启保留（need-approval/file-approval）', () => {
    const out = serializeMessages([
      DONE_MSG,
      {
        role: 'assistant' as const,
        content: '',
        status: 'done' as const,
        toolCalls: [
          { name: 'bash', args: { command: 'npm install' }, status: 'need-approval' as const },
          { name: 'approve-files', args: { files: [] }, status: 'file-approval' as const },
          { name: 'read', args: { path: '/x' }, status: 'pending' as const }, // 执行中——不存
        ],
      },
    ])
    const calls = out[1].toolCalls ?? []
    expect(calls.map((c) => c.status)).toEqual(['need-approval', 'file-approval'])
  })

  it('saveSession → loadSession 往返', () => {
    saveSession([
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '收到' },
    ])
    const loaded = loadSession()
    expect(loaded).toHaveLength(2)
    expect(loaded?.[1].content).toBe('收到')
  })

  it('clearSession 清空 → loadSession null', () => {
    saveSession([{ role: 'user', content: 'x' }])
    clearSession()
    expect(loadSession()).toBeNull()
  })

  it('工作区会话 ID：跨重启保留且按 rootPath 隔离；空/超长值不读取', () => {
    expect(loadWorkspaceSessionId('/proj/a')).toBeNull()
    saveWorkspaceSessionId('/proj/a', 'sid-a')
    expect(loadWorkspaceSessionId('/proj/a')).toBe('sid-a')
    expect(loadWorkspaceSessionId('/proj/b')).toBeNull()
    expect(workspaceSessionIdKey('/proj/a')).toBe('nf-session-id:/proj/a')
    expect(loadWorkspaceSessionId()).toBeNull()
    saveWorkspaceSessionId(undefined, 'sid-default')
    expect(loadWorkspaceSessionId()).toBe('sid-default')
    saveWorkspaceSessionId('/proj/a', '')
    expect(loadWorkspaceSessionId('/proj/a')).toBe('sid-a') // 空值不覆盖
  })

  it('V2：消息 + 任务快照同一记录原子写入；loadSessionSnapshot 同时返回两者', () => {
    const task = toTaskSnapshot({
      ...initialState(),
      goalConfirmed: true,
      planConfirmed: true,
      plannedFiles: new Set(['/test/a.js']),
      producedFiles: new Set(['/test/a.js']),
    })
    saveSession([{ role: 'user', content: '你好' }], task)
    const raw = JSON.parse(
      (
        globalThis as unknown as { localStorage: { getItem(k: string): string | null } }
      ).localStorage.getItem(SESSION_KEY) ?? 'null',
    ) as { version?: number; messages?: unknown[]; task?: unknown }
    expect(raw.version).toBe(SESSION_VERSION)
    expect(raw.messages).toHaveLength(1)
    expect(raw.task).toEqual(task)
    const snapshot = loadSessionSnapshot()
    expect(snapshot?.messages).toHaveLength(1)
    expect(snapshot?.task).toEqual(task)
  })

  it('V1 旧存档（消息数组）兼容：消息可读、无任务快照', () => {
    ;(
      globalThis as unknown as { localStorage: { setItem(k: string, v: string): void } }
    ).localStorage.setItem(SESSION_KEY, JSON.stringify([{ role: 'user', content: '旧消息' }]))
    expect(loadSession()).toEqual([{ role: 'user', content: '旧消息' }])
    expect(loadSessionSnapshot()?.task).toBeUndefined()
  })

  it('V2 记录版本不符/缺少 messages → null', () => {
    ;(
      globalThis as unknown as { localStorage: { setItem(k: string, v: string): void } }
    ).localStorage.setItem(SESSION_KEY, JSON.stringify({ version: 1, messages: [] }))
    expect(loadSession()).toBeNull()
  })

  it('loadSession：损坏 JSON → null（不崩）', () => {
    ;(
      globalThis as unknown as { localStorage: { setItem(k: string, v: string): void } }
    ).localStorage.setItem(SESSION_KEY, 'not-json')
    expect(loadSession()).toBeNull()
  })

  it('2026-12-04 ADR-022 E：压缩标记随存档往返（消息存档仍完整）', () => {
    const marker = { summary: '早期对话摘要', atMsgId: 'seed-a', at: '2026-12-04T00:00:00.000Z' }
    const msgs = [
      { role: 'user' as const, content: '一', id: 'seed-a' },
      { role: 'assistant' as const, content: '二', id: 'seed-b' },
    ]
    saveSession(msgs, undefined, undefined, marker)
    const snapshot = loadSessionSnapshot()
    expect(snapshot?.messages).toHaveLength(2) // 存档不因压缩被拍平
    expect(snapshot?.compaction).toEqual(marker)
  })

  it('压缩标记缺字段/非字符串 → 丢弃但消息仍可读（损坏容忍）', () => {
    ;(
      globalThis as unknown as { localStorage: { setItem(k: string, v: string): void } }
    ).localStorage.setItem(
      SESSION_KEY,
      JSON.stringify({
        version: SESSION_VERSION,
        messages: [{ role: 'user', content: '留存' }],
        compaction: { summary: '', atMsgId: 'x', at: 'y' }, // 空摘要 → 非法
      }),
    )
    const snapshot = loadSessionSnapshot()
    expect(snapshot?.messages).toHaveLength(1)
    expect(snapshot?.compaction).toBeUndefined()
  })

  it('无标记（未压缩）→ snapshot.compaction 为 undefined（不写空字段）', () => {
    saveSession([{ role: 'user', content: '你好' }])
    const raw = JSON.parse(
      (
        globalThis as unknown as { localStorage: { getItem(k: string): string | null } }
      ).localStorage.getItem(SESSION_KEY) ?? 'null',
    ) as Record<string, unknown>
    expect('compaction' in raw).toBe(false)
    expect(loadSessionSnapshot()?.compaction).toBeUndefined()
  })

  it('serializeMessages：超过上限 → 截取末尾', () => {
    const msgs = Array.from({ length: SESSION_MAX + 10 }, (_, i) => ({
      role: 'user' as const,
      content: `msg ${i}`,
    }))
    const out = serializeMessages(msgs)
    expect(out).toHaveLength(SESSION_MAX)
    expect(out[0].content).toBe('msg 10') // 保留最新
  })
})

// S3 spec TDD 网格：会话持久化 decisionContent（§8.2 E——断点续做决策点内容不丢）
describe('sessionStore decisionContent 序列化（S3——§8.2 E）', () => {
  beforeEach(() => stubLocalStorage())

  const PLAN_CONTENT: DecisionContent = {
    kind: 'plan',
    since: '2026-08-16T00:00:00.000Z',
    proposal: {
      summary: '重构入口',
      files: [
        { path: 'src/main.ts', reason: '核心逻辑' },
        { path: 'src/utils.ts', reason: '工具函数' },
      ],
      assumptions: [{ text: '使用 ESM', source: 'model_inference' }],
      verificationPlan: ['npx tsc --noEmit'],
    },
  }

  it('serializeMessages：保留 decisionContent 字段（PlanProposal 结构完整）', () => {
    const msgs = [
      {
        role: 'assistant' as const,
        content: '【执行方案】\n- src/main.ts（核心逻辑）',
        status: 'done' as const,
        decisionContent: PLAN_CONTENT,
      },
    ]
    const out = serializeMessages(msgs)
    expect(out[0].decisionContent).toEqual(PLAN_CONTENT)
    const proposal = out[0].decisionContent?.proposal
    expect(proposal && 'files' in proposal ? proposal.files.length : 0).toBe(2)
  })

  it('saveSession → loadSession 往返：decisionContent 不丢（goal 决策点）', () => {
    const goalContent: DecisionContent = {
      kind: 'goal',
      since: '2026-08-16T00:00:00.000Z',
      proposal: {
        statement: '做一个待办清单应用',
        assumptions: [{ text: '用 React', source: 'user_choice' }],
      },
    }
    saveSession([
      {
        role: 'assistant',
        content: '【目标确认：做一个待办清单应用】',
        decisionContent: goalContent,
      },
    ])
    const loaded = loadSession()
    expect(loaded?.[0].decisionContent).toEqual(goalContent)
  })

  it('loadSession：无 decisionContent 的旧存档兼容（undefined 不报错）', () => {
    saveSession([{ role: 'assistant', content: '旧消息' }])
    const loaded = loadSession()
    expect(loaded?.[0].decisionContent).toBeUndefined()
  })

  it('A-009：决策点已清除（decisionContent undefined）→ 历史消息快照被剥离（防恢复命中旧卡）', () => {
    // 模拟历史消息带旧快照（决策点已确认后 stateRef.decisionContent 为 undefined——
    // renderer 持久化 effect 剥离路径：messages.map({...m, decisionContent: undefined})）
    const msgs = [
      {
        role: 'assistant' as const,
        content: '【执行方案】\n- a.js',
        status: 'done' as const,
        decisionContent: PLAN_CONTENT,
      },
    ]
    // 剥离后序列化 → 无快照
    const stripped = msgs.map((m) => ({ ...m, decisionContent: undefined }))
    const out = serializeMessages(stripped)
    expect(out[0].decisionContent).toBeUndefined()
  })
})

// ============================================================================
// 2026-11-30 全量审计 P1-4：会话存档按项目根分键
//
// 原实现：会话 ID 按 rootPath 分键（workspaceSessionIdKey），但消息存档只有一个全局
// `nf-session`。在项目 A 聊完再打开项目 B，B 会恢复出 A 的消息与任务快照——包括
// goalConfirmed/planConfirmed 与已批准清单，等于让 A 的确认替 B 的写入开门。
// ============================================================================
describe('P1-4：消息存档按 rootPath 分键', () => {
  beforeEach(() => stubLocalStorage())

  it('两个项目各自存档，互不恢复对方的会话', () => {
    saveSession([{ role: 'user', content: 'A 项目的需求' }], undefined, '/proj/a')
    saveSession([{ role: 'user', content: 'B 项目的需求' }], undefined, '/proj/b')
    expect(loadSessionSnapshot('/proj/a')?.messages[0]?.content).toBe('A 项目的需求')
    expect(loadSessionSnapshot('/proj/b')?.messages[0]?.content).toBe('B 项目的需求')
  })

  it('新项目不会继承旧项目的任务快照（确认位）', () => {
    const task = { goalConfirmed: true, planConfirmed: true }
    saveSession([{ role: 'user', content: 'A' }], task as never, '/proj/a')
    expect(loadSessionSnapshot('/proj/b')).toBeNull()
  })

  it('清空只影响本项目（另一项目的存档仍在）', () => {
    saveSession([{ role: 'user', content: 'A' }], undefined, '/proj/a')
    saveSession([{ role: 'user', content: 'B' }], undefined, '/proj/b')
    clearSession('/proj/a')
    expect(loadSessionSnapshot('/proj/a')).toBeNull()
    expect(loadSessionSnapshot('/proj/b')?.messages[0]?.content).toBe('B')
  })

  it('无根路径沿用全局键（启动页/从零开始尚未建目录 = 同一上下文）', () => {
    saveSession([{ role: 'user', content: '未建目录' }])
    expect(loadSessionSnapshot(null)?.messages[0]?.content).toBe('未建目录')
    expect(loadSessionSnapshot(undefined)?.messages[0]?.content).toBe('未建目录')
    // 有根路径时不读全局键（否则项目 B 会捡到启动页的残留）
    expect(loadSessionSnapshot('/proj/b')).toBeNull()
  })
})
