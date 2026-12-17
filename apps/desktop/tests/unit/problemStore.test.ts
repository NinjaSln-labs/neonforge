import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  createProblem,
  deriveProblemStatus,
  loadProblems,
  loadProblemsAuthoritative,
  saveProblems,
  saveProblemsMain,
  updateProblemSnapshot,
  reopenProblemForRerun,
  PROBLEMS_KEY,
  PROBLEMS_MAX,
  type ProblemFlowFacts,
} from '../../src/renderer/problemStore'

// localStorage 在 node 环境不存在——vitest jsdom/happy-dom 才提供；用 stub 模拟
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

describe('problemStore（问题台账——创建/持久化）', () => {
  beforeEach(() => stubLocalStorage())

  it('createProblem：标题截断 20 字 + 初始 status 理解中（ADR-030）', () => {
    const p = createProblem('帮我整理 Downloads 里的发票和合同文件并分类归档到对应文件夹')
    expect(p.status).toBe('understanding')
    expect(p.title.length).toBeLessThanOrEqual(21) // 20 + …
    expect(p.title.endsWith('…')).toBe(true)
    expect(p.id).toMatch(/^p\d+$/)
    expect(p.updatedAt).toBeTruthy()
  })

  it('saveProblems → loadProblems 往返（持久化）', () => {
    const p = createProblem('做一个旅行手册网页')
    saveProblems([p])
    const loaded = loadProblems()
    expect(loaded).toHaveLength(1)
    expect(loaded[0].title).toBe('做一个旅行手册网页')
    expect(loaded[0].status).toBe('understanding')
  })

  it('loadProblems：空存储 → fallback', () => {
    expect(loadProblems()).toEqual([])
    expect(
      loadProblems([{ id: 'x', title: 't', status: 'closed', updatedAt: '10:00' }]),
    ).toHaveLength(1)
  })

  it('loadProblems：损坏 JSON → fallback（不崩）', () => {
    globalThis.localStorage.setItem(PROBLEMS_KEY, '{broken')
    expect(loadProblems()).toEqual([])
  })

  it('saveProblems：超过上限 → 截取前 N（新问题在头部）', () => {
    const many = Array.from({ length: PROBLEMS_MAX + 5 }, (_, i) => createProblem(`问题 ${i}`))
    saveProblems(many)
    const loaded = loadProblems()
    expect(loaded).toHaveLength(PROBLEMS_MAX)
  })

  it('loadProblems：过滤 tombstone（ADR-018 删除不回到 UI）', () => {
    localStorage.setItem(
      PROBLEMS_KEY,
      JSON.stringify([
        { ...createProblem('已删除'), deletedAt: '2026-11-17T12:00:00.000Z' },
        createProblem('仍活动'),
      ]),
    )
    expect(loadProblems().map((p) => p.title)).toEqual(['仍活动'])
  })
})

// ADR-018：main 权威台账；localStorage 仅降级。Node 测试环境没有 window——按需注入。
function stubProblemsApi(api: unknown): void {
  ;(globalThis as Record<string, unknown>).window = { neonforge: { problems: api } }
}

describe('main 权威台账（ADR-018）', () => {
  beforeEach(() => stubLocalStorage())
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).window
  })

  it('main 有数据 → 采用 main（不读 localStorage）', async () => {
    saveProblems([createProblem('本地旧副本')])
    stubProblemsApi({
      load: async () => ({
        problems: [{ id: 'm1', title: 'main 版本', status: 'closed', updatedAt: '11:00' }],
      }),
    })
    const list = await loadProblemsAuthoritative(loadProblems())
    expect(list.map((p) => p.title)).toEqual(['main 版本'])
  })

  it('main 为空且本地有 → 回写 main 并返回本地', async () => {
    const saved: Array<{ id: string }> = []
    stubProblemsApi({
      load: async () => ({ problems: [] }),
      save: async (problems: Array<{ id: string }>) => {
        saved.push(...problems)
        return { ok: true, problems }
      },
    })
    const fallback = [createProblem('本地待迁移')]
    expect(await loadProblemsAuthoritative(fallback)).toBe(fallback)
    expect(saved).toHaveLength(1)
  })

  it('main 不可用/抛错 → 回退本地（不崩）', async () => {
    stubProblemsApi({
      load: async () => {
        throw new Error('boom')
      },
    })
    const fallback = [createProblem('回退')]
    expect(await loadProblemsAuthoritative(fallback)).toBe(fallback)
    delete (globalThis as Record<string, unknown>).window
    expect(await loadProblemsAuthoritative(fallback)).toBe(fallback)
  })

  it('saveProblemsMain：截取上限后提交', async () => {
    let got: unknown[] = []
    stubProblemsApi({
      save: async (problems: unknown[]) => {
        got = problems
        return { ok: true, problems }
      },
    })
    await saveProblemsMain(
      Array.from({ length: PROBLEMS_MAX + 5 }, (_, i) => createProblem(`问题 ${i}`)),
    )
    expect(got).toHaveLength(PROBLEMS_MAX)
  })
})

describe('问题会话快照（基线 §21 断点续做深度——2026-08-02 增强）', () => {
  beforeEach(() => stubLocalStorage())

  it('createProblem：初始化快照（goal=首句 + 空数组）', () => {
    const p = createProblem('整理发票')
    expect(p.snapshot).toEqual({ goal: '整理发票', decisions: [], authorized: [], pending: [] })
  })

  it('updateProblemSnapshot：替换语义（patch 整字段覆盖；调用方读取+追加）', () => {
    let p = createProblem('整理发票')
    // 2026-11-28 审计（D-4）：authorized 是结构化条目（{tool,file}），不是字符串——
    // 生产写入方 MainWorkspace.tsx:539 即传对象；原测试用字符串从未被类型检查。
    p = updateProblemSnapshot(p, { authorized: [{ tool: 'write', file: '/tmp/a.txt' }] })
    expect(p.snapshot?.authorized).toEqual([{ tool: 'write', file: '/tmp/a.txt' }])
    // 调用方追加模式（MainWorkspace：读取 → 展开 → 传新数组）
    p = updateProblemSnapshot(p, {
      authorized: [...(p.snapshot?.authorized ?? []), { tool: 'write', file: '/tmp/b.txt' }],
      pending: ['确认分类'],
    })
    expect(p.snapshot?.authorized).toEqual([
      { tool: 'write', file: '/tmp/a.txt' },
      { tool: 'write', file: '/tmp/b.txt' },
    ])
    expect(p.snapshot?.pending).toEqual(['确认分类'])
    expect(p.snapshot?.goal).toBe('整理发票') // 未改字段保留
  })

  it('updateProblemSnapshot：旧数据无快照 → 从 title 兜底创建', () => {
    const old = { id: 'p1', title: '旧问题', status: 'executing' as const, updatedAt: '10:00' }
    const updated = updateProblemSnapshot(old, { decisions: ['方案 A'] })
    expect(updated.snapshot?.goal).toBe('旧问题')
    expect(updated.snapshot?.decisions).toEqual(['方案 A'])
  })

  // 2026-11-30 全量审计 P1-10：同标题复跑必须改绑当前会话——
  // 验收记录按 sessionId 存，沿用旧会话会让旧验收为这一轮的新交付背书（或反被拦住）。
  describe('reopenProblemForRerun（P1-10）', () => {
    const at = { updatedAt: '12:34', updatedAtIso: '2026-11-30T12:34:00.000Z' }

    it('复跑 → sessionId 换成当前会话，不是旧会话', () => {
      const old = { ...createProblem('做登录页', 'sess-old'), id: 'p42' }
      const next = reopenProblemForRerun(old, { text: '做登录页', sessionId: 'sess-new', ...at })
      expect(next.sessionId).toBe('sess-new')
      expect(next.id).toBe('p42') // 同一问题实例（台账不新增）
      expect(next.status).toBe('understanding')
    })

    it('复跑 → 快照记录新目标且在待办末尾（保留既有待办，去重）', () => {
      const old = {
        ...createProblem('做登录页', 'sess-old'),
        snapshot: {
          goal: '做登录页',
          decisions: [],
          authorized: [],
          pending: ['旧待办', '做登录页'],
        },
      }
      const next = reopenProblemForRerun(old, { text: '做登录页', sessionId: 'sess-new', ...at })
      expect(next.snapshot?.goal).toBe('做登录页')
      expect(next.snapshot?.pending).toEqual(['旧待办', '做登录页'])
    })

    it('复跑无会话（旧数据）→ 不保留旧 sessionId（宁可无会话也不指向错误会话）', () => {
      const old = { ...createProblem('做登录页', 'sess-old'), id: 'p43' }
      const next = reopenProblemForRerun(old, { text: '做登录页', ...at })
      expect(next.sessionId).toBeUndefined()
    })

    it('复跑 → updatedAtIso 更新（同步冲突按最新活动判定）', () => {
      const old = {
        ...createProblem('做登录页', 'sess-old'),
        updatedAtIso: '2026-11-01T00:00:00.000Z',
      }
      const next = reopenProblemForRerun(old, { text: '做登录页', sessionId: 'sess-new', ...at })
      expect(next.updatedAtIso).toBe('2026-11-30T12:34:00.000Z')
    })
  })
})

// 2026-12-17（ADR-030）：问题台账 7 态全部赋值——纯函数派生矩阵（每个状态都有真实流程事实入口）。
describe('deriveProblemStatus（ADR-030 7 态派生）', () => {
  const base: ProblemFlowFacts = {
    closed: false,
    failed: false,
    pending: 'none',
    working: false,
    planConfirmed: false,
    delivered: false,
  }
  const derive = (patch: Partial<ProblemFlowFacts>) => deriveProblemStatus({ ...base, ...patch })

  it('理解中：刚创建/分析中（未确认方案、无待决策、无交付）', () => {
    expect(derive({})).toBe('understanding')
    expect(derive({ working: true })).toBe('understanding') // 分析中运行
  })

  it('方案待确认：pending=plan（方案卡在等用户）', () => {
    expect(derive({ pending: 'plan', working: false })).toBe('awaiting-plan')
  })

  it('待你操作：授权卡 / 强制澄清 / 旧目标卡待决策', () => {
    expect(derive({ pending: 'approval', planConfirmed: true, working: true })).toBe(
      'awaiting-input',
    )
    expect(derive({ pending: 'system_clarify' })).toBe('awaiting-input')
    expect(derive({ pending: 'goal' })).toBe('awaiting-input')
  })

  it('执行中：方案已确认（运行中或等待续跑）', () => {
    expect(derive({ planConfirmed: true, working: true })).toBe('executing')
    expect(derive({ planConfirmed: true, working: false })).toBe('executing')
  })

  it('已交付：交付包就绪（不依赖 planConfirmed）或解决确认卡待决策', () => {
    expect(derive({ planConfirmed: true, delivered: true })).toBe('delivered')
    expect(derive({ delivered: true })).toBe('delivered')
    expect(derive({ pending: 'resolution', planConfirmed: true })).toBe('delivered')
  })

  it('运行中优先于交付包：已写入但回合未收口仍是执行中', () => {
    expect(derive({ planConfirmed: true, working: true, delivered: true })).toBe('executing')
  })

  it('失败可恢复：最后回合失败（失败包出现）——优先于执行中/待决策/交付', () => {
    expect(derive({ failed: true, planConfirmed: true, working: false })).toBe('failed-recoverable')
    expect(derive({ failed: true, pending: 'plan' })).toBe('failed-recoverable')
    expect(derive({ failed: true, delivered: true })).toBe('failed-recoverable')
  })

  it('已关闭：终态优先于一切（失败/待决策也不覆盖）', () => {
    expect(derive({ closed: true })).toBe('closed')
    expect(derive({ closed: true, failed: true, pending: 'plan' })).toBe('closed')
  })

  it('7 态全部可达（穷举矩阵覆盖 7 个输出——防收敛回 2 态）', () => {
    const seen = new Set([
      derive({}),
      derive({ pending: 'plan' }),
      derive({ pending: 'approval' }),
      derive({ planConfirmed: true, working: true }),
      derive({ delivered: true }),
      derive({ closed: true }),
      derive({ failed: true }),
    ])
    expect([...seen].sort()).toEqual(
      [
        'awaiting-input',
        'awaiting-plan',
        'closed',
        'delivered',
        'executing',
        'failed-recoverable',
        'understanding',
      ].sort(),
    )
  })
})
