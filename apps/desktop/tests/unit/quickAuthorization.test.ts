import { describe, it, expect } from 'vitest'
import {
  authorizeQuickTask,
  autoConfirmPlan,
  beginNewTask,
  canAutoConfirmPlan,
  clearQuickAuthorization,
  initialState,
  planConfirmIsNewTask,
  setPending,
  userConfirmed,
  type ConversationState,
  type PlanProposal,
} from '../../src/domain/conversationState'

// ADR-023 快速路径领域层矩阵：授权创建/不创建、一次性、cautious 拒绝、根外/空清单拒绝、
// 新任务边界语义（planConfirmIsNewTask / beginNewTask）、自动确认的确认位与清单派生。
// 不变量 1 的机械防线：模型可声明 intent=quick，但 canAutoConfirmPlan 必须见到授权才放行。
describe('ADR-023 quickAuthorization（授权只能由用户发送动作创建）', () => {
  const root = '/test/proj'
  const plan: PlanProposal = {
    summary: '新建 result.txt',
    files: [{ path: 'result.txt', reason: '交付文件' }],
    assumptions: [],
    verificationPlan: ['cat result.txt'],
    goal: '创建 result.txt，内容为 OK',
  }

  it('创建授权：写入 instruction/policy/since/rootPath，autoConfirmed=false', () => {
    const s = authorizeQuickTask(initialState(), {
      instruction: '创建 result.txt',
      policy: 'standard',
      since: '2026-12-05T00:00:00Z',
      rootPath: root,
    })
    expect(s.quickAuthorization).toEqual({
      instruction: '创建 result.txt',
      policy: 'standard',
      since: '2026-12-05T00:00:00Z',
      rootPath: root,
      autoConfirmed: false,
    })
  })

  it('空指令 → 不创建（fail-closed）；无根可创建但确认时 no-root 拒绝', () => {
    const a = authorizeQuickTask(initialState(), {
      instruction: '   ',
      policy: 'standard',
      since: 'x',
      rootPath: root,
    })
    expect(a.quickAuthorization).toBeUndefined()
    // 从零开始首条消息时项目目录未建（rootPath=''）——授权可创建（命令不丢），
    // fail-closed 下沉到 confirm 时刻：canAutoConfirmPlan 对未知根一律 no-root。
    const b = authorizeQuickTask(initialState(), {
      instruction: '做点事',
      policy: 'standard',
      since: 'x',
      rootPath: '',
    })
    expect(b.quickAuthorization?.instruction).toBe('做点事')
    expect(canAutoConfirmPlan(b, plan, { rootPath: null, policy: 'standard' })).toEqual({
      ok: false,
      reason: 'no-root',
    })
  })

  it('canAutoConfirmPlan：无授权 → no-auth；cautious → cautious；已消耗 → used', () => {
    expect(
      canAutoConfirmPlan(initialState(), plan, { rootPath: root, policy: 'standard' }),
    ).toEqual({ ok: false, reason: 'no-auth' })
    const withAuth = authorizeQuickTask(initialState(), {
      instruction: 'x',
      policy: 'standard',
      since: 'x',
      rootPath: root,
    })
    expect(canAutoConfirmPlan(withAuth, plan, { rootPath: root, policy: 'cautious' })).toEqual({
      ok: false,
      reason: 'cautious',
    })
    const used: ConversationState = {
      ...withAuth,
      quickAuthorization: { ...withAuth.quickAuthorization!, autoConfirmed: true },
    }
    expect(canAutoConfirmPlan(used, plan, { rootPath: root, policy: 'standard' })).toEqual({
      ok: false,
      reason: 'used',
    })
  })

  it('canAutoConfirmPlan：空清单/根外文件 → 拒绝（不变量 6 边界）', () => {
    const withAuth = authorizeQuickTask(initialState(), {
      instruction: 'x',
      policy: 'standard',
      since: 'x',
      rootPath: root,
    })
    expect(
      canAutoConfirmPlan(withAuth, { ...plan, files: [] }, { rootPath: root, policy: 'standard' }),
    ).toEqual({ ok: false, reason: 'empty' })
    expect(
      canAutoConfirmPlan(
        withAuth,
        { ...plan, files: [{ path: '/etc/passwd', reason: 'x' }] },
        { rootPath: root, policy: 'standard' },
      ),
    ).toEqual({ ok: false, reason: 'root-out' })
  })

  it('autoConfirmPlan：首任务（未确认目标）→ 自动确认 + 清单位于根内 + 授权消耗', () => {
    const s = authorizeQuickTask(initialState(), {
      instruction: '创建 result.txt',
      policy: 'standard',
      since: 'x',
      rootPath: root,
    })
    const next = autoConfirmPlan(s, plan, root)
    expect(next.goalConfirmed).toBe(true)
    expect(next.planConfirmed).toBe(true)
    expect(next.resolutionConfirmed).toBe(false)
    expect(next.pending).toBe('none')
    expect(next.confirmedGoalText).toBe(plan.goal)
    expect([...next.plannedFiles]).toEqual(['result.txt'])
    expect(next.quickAuthorization?.autoConfirmed).toBe(true)
  })

  it('一次性：重复 autoConfirmPlan 不改变语义（授权已消耗——由调用方 canAutoConfirmPlan 拦）', () => {
    const s = authorizeQuickTask(initialState(), {
      instruction: 'x',
      policy: 'standard',
      since: 'x',
      rootPath: root,
    })
    const once = autoConfirmPlan(s, plan, root)
    expect(canAutoConfirmPlan(once, plan, { rootPath: root, policy: 'standard' })).toEqual({
      ok: false,
      reason: 'used',
    })
  })

  it('planConfirmIsNewTask：首任务/已解决后/目标文本变化 → 新任务；同目标修订 → 非新任务', () => {
    const fresh = initialState()
    expect(planConfirmIsNewTask(fresh, plan)).toBe(true)
    const confirmedGoal = userConfirmed(fresh, 'goal')
    expect(planConfirmIsNewTask({ ...confirmedGoal, confirmedGoalText: plan.goal! }, plan)).toBe(
      false,
    )
    // 已解决后 → 新任务
    expect(planConfirmIsNewTask({ ...confirmedGoal, resolutionConfirmed: true }, plan)).toBe(true)
    // 目标文本变化 → 新任务
    expect(planConfirmIsNewTask({ ...confirmedGoal, confirmedGoalText: '旧目标' }, plan)).toBe(true)
  })

  it('beginNewTask：清进度/清单/拒绝记忆，确认位归位', () => {
    const dirty: ConversationState = {
      ...initialState(),
      goalConfirmed: true,
      planConfirmed: true,
      resolutionConfirmed: true,
      plannedFiles: new Set(['a.js']),
      producedFiles: new Set(['a.js']),
      filesApproved: true,
      deniedApprovals: [{ toolName: 'bash', subject: 'rm x' }],
    }
    const next = beginNewTask(dirty)
    expect(next.planConfirmed).toBe(false)
    expect(next.resolutionConfirmed).toBe(false)
    expect(next.plannedFiles.size).toBe(0)
    expect(next.producedFiles.size).toBe(0)
    expect(next.filesApproved).toBe(false)
    expect(next.deniedApprovals).toEqual([])
  })

  it('同任务修订：autoConfirmPlan 不清进度，仅追加清单', () => {
    const base = autoConfirmPlan(
      authorizeQuickTask(initialState(), {
        instruction: 'x',
        policy: 'standard',
        since: 'x',
        rootPath: root,
      }),
      plan,
      root,
    )
    const produced = { ...base, producedFiles: new Set(['result.txt']) }
    const auth2 = authorizeQuickTask(produced, {
      instruction: '再加一个文件',
      policy: 'standard',
      since: 'x2',
      rootPath: root,
    })
    const next = autoConfirmPlan(auth2, { ...plan, files: [{ path: 'b.txt', reason: 'x' }] }, root)
    expect(next.producedFiles.has('result.txt')).toBe(true)
    expect(next.plannedFiles.has('b.txt')).toBe(true)
  })

  it('clearQuickAuthorization 幂等；卡片确认清授权', () => {
    const s = authorizeQuickTask(initialState(), {
      instruction: 'x',
      policy: 'auto',
      since: 'x',
      rootPath: root,
    })
    expect(clearQuickAuthorization(s).quickAuthorization).toBeUndefined()
    // 无授权时 clear 是恒等（返回同一引用——节省对象分配）
    const none = initialState()
    expect(clearQuickAuthorization(none)).toBe(none)
    // 卡片「确认目标」是任务边界——授权不得跨过人工确认
    const pendingGoal = setPending(initialState(), 'goal', {
      proposal: { statement: '目标', assumptions: [] },
      since: 'x',
    })
    const confirmed = userConfirmed(
      { ...pendingGoal, quickAuthorization: s.quickAuthorization },
      'goal',
    )
    expect(confirmed.quickAuthorization).toBeUndefined()
  })
})
