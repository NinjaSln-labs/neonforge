// L1 领域逻辑测试——意图确认重设计 S1（测试域 DDD §9.2/§9.5）
// 组织原则：describe = 不变量（Inv 1-8 穷举矩阵）+ 值对象 + 状态空间；it = 场景/状态组合（不按缺陷号命名——坑号留注释）
// 覆盖矩阵（§9.2 追溯关系）：每个不变量 describe 顶部标注承载函数
import { describe, it, expect } from 'vitest'
import {
  initialState,
  userDecided,
  noteUserTextReply,
  detectUnproductiveDialogue,
  forcedClarifyUnderlying,
  approvalDecided,
  userConfirmed,
  userRejected,
  setPending,
  approvalGranted,
  applyToolResult,
  deriveDecisionPoint,
  sessionGate,
  actionGate,
  canExecute,
  classifyReadonly,
  verifyCompletion,
  buildEvidenceBackfill,
  evidenceGuideMaxAttempts,
  completionEvidenceComplete,
  decideProgressGuarantee,
  derivePlannedFiles,
  inPlannedFiles,
  plannedComplete,
  isSideEffectAction,
  isLocalhostCommand,
  shouldStopContinuation,
  actionNeedsApproval,
  type ConversationState,
  type GoalProposal,
  type PlanProposal,
  type CompletionClaim,
  type CompletionEvidence,
  type ApprovalRequest,
  type RejectReason,
  type ActionAttribute,
  type PendingKind,
} from '../../src/domain/conversationState'

// —— 测试夹具（值对象——§9.2 测试对象 1：构造即校验） ——
const goal = (statement: string, assumptions: string[] = []): GoalProposal => ({
  statement,
  assumptions: assumptions.map((text) => ({ text, source: 'model_inference' })),
})
const plan = (
  files: Array<{ path: string; reason: string }>,
  extra: Partial<PlanProposal> = {},
): PlanProposal => ({
  summary: '方案',
  files,
  assumptions: [],
  verificationPlan: [],
  ...extra,
})
const evidence = (e: Partial<CompletionEvidence> = {}): CompletionEvidence => ({
  verification: [{ command: 'ls /test', passed: true }],
  diffs: [],
  pendingQuestions: [],
  ...e,
})
const claim = (c: Partial<CompletionClaim> = {}): CompletionClaim => ({
  summary: '做完了',
  evidence: evidence(),
  ...c,
})
const approvalReq = (r: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  toolName: 'bash',
  subject: 'rm -rf /',
  reason: '高危',
  risk: 'high',
  ...r,
})
const reason = (kind: RejectReason['kind'], text?: string, target?: string): RejectReason => ({
  kind,
  text,
  ...(target ? { target } : {}),
})

// 目标+方案已确认的基准态（多数门控/派生测试前置）
// P3b（ADR-024）：plan 确认 fail-closed——必须置真实方案 pending（合并卡一次确认=目标+方案）
function confirmed(s: ConversationState = initialState(), files: string[] = []): ConversationState {
  return userConfirmed(
    setPending(s, 'plan', {
      proposal: plan(
        files.map((f) => ({ path: f, reason: '测试' })),
        { goal: '基准目标' },
      ),
      since: 'fixture',
    }),
    'plan',
  )
}

// 全确认态（goal+plan+resolution）
function fullyConfirmed(s: ConversationState = initialState()): ConversationState {
  return userDecided(confirmed(s), 'resolution', { confirm: true })
}

// ============================================================================
// Inv 1 决策唯一输入：状态推进只能由用户决策发生（承载：userDecided/approvalDecided——§3.4）
// ============================================================================
describe('Inv 1 决策唯一输入——无决策无推进', () => {
  it('确认点推进只经 userDecided（goal/plan/resolution）', () => {
    expect(userDecided(initialState(), 'goal', { confirm: true }).goalConfirmed).toBe(true)
    expect(confirmed().planConfirmed).toBe(true)
    expect(userDecided(confirmed(), 'resolution', { confirm: true }).resolutionConfirmed).toBe(true)
  })

  it('非决策路径不推进确认位（applyToolResult/setPending/approvalGranted）', () => {
    let s = initialState()
    s = applyToolResult(s, { name: 'write', ok: true, file: '/test/a.js' })
    s = setPending(s, 'goal')
    s = approvalGranted(s, ['/test/b.js'])
    expect(s.goalConfirmed).toBe(false)
    expect(s.planConfirmed).toBe(false)
    expect(s.resolutionConfirmed).toBe(false)
  })

  it('目标确认 = 任务边界（进度/清单/达成/拒绝记忆清零——继承 userConfirmed goal 语义）', () => {
    let s = confirmed()
    s = approvalDecided(s, approvalReq(), { confirm: false, reason: reason('direction') })
    s = applyToolResult(s, { name: 'write', ok: true, file: '/test/a.js' })
    expect(s.deniedApprovals.length).toBe(1)
    const next = userDecided(s, 'goal', { confirm: true })
    expect(next.goalConfirmed).toBe(true)
    expect(next.planConfirmed).toBe(false)
    expect(next.resolutionConfirmed).toBe(false)
    expect(next.plannedFiles.size).toBe(0)
    expect(next.producedFiles.size).toBe(0)
    expect(next.filesApproved).toBe(false)
    expect(next.deniedApprovals.length).toBe(0)
    expect(next.decisionContent).toBeUndefined()
  })

  it('plan 确认蕴含目标确认（P3b 合并卡：一次确认置双位）', () => {
    const next = userDecided(
      setPending(initialState(), 'plan', { proposal: plan([]), since: 't' }),
      'plan',
      { confirm: true },
    )
    expect(next.goalConfirmed).toBe(true)
    expect(next.planConfirmed).toBe(true)
  })

  it('plan 确认 fail-closed：无真实方案的 pending（纯占位）只解冻不置位', () => {
    const next = userDecided(setPending(initialState(), 'plan'), 'plan', { confirm: true })
    expect(next.planConfirmed).toBe(false)
    expect(next.goalConfirmed).toBe(false)
    expect(next.pending).toBe('none')
  })

  it('原状态不可变（返回新实例）', () => {
    const s = initialState()
    const next = userDecided(s, 'goal', { confirm: true })
    expect(s.goalConfirmed).toBe(false)
    expect(next.goalConfirmed).toBe(true)
  })
})

// ============================================================================
// Inv 2 决策点确定性：同一（状态×提议×动作）→ 同一决策点（纯函数；模型文本不参与）
// ============================================================================
describe('Inv 2 决策点确定性——deriveDecisionPoint 纯函数', () => {
  it('P3b：目标提议不再派生决策点（目标卡退场——与方案并存时直接走 plan）', () => {
    const s = initialState()
    // goal 提议被忽略；plan 提议存在 → 合并卡入口
    expect(
      deriveDecisionPoint(s, { goal: goal('做一个游戏'), plan: plan([]), completion: claim() }),
    ).toBe('plan')
    // 仅 goal 提议 → none（模型必须用 propose_plan 提交合并卡）
    expect(deriveDecisionPoint(s, { goal: goal('做一个游戏') })).toBe('none')
  })

  it('目标已确认 && 方案提议存在 && 方案未确认 → plan', () => {
    const s = userConfirmed(initialState(), 'goal')
    expect(deriveDecisionPoint(s, { plan: plan([{ path: '/test/a.js', reason: 'x' }]) })).toBe(
      'plan',
    )
  })

  it('目标+方案已确认 && 存在需授权动作 → approval', () => {
    const s = confirmed()
    expect(deriveDecisionPoint(s, {}, [{ kind: 'out-of-plan', basis: 'plan-list' }])).toBe(
      'approval',
    )
    expect(deriveDecisionPoint(s, {}, [{ kind: 'hazardous', basis: 'command-chain' }])).toBe(
      'approval',
    )
    // 只读/清单内/网络只读动作不触发授权决策点
    expect(deriveDecisionPoint(s, {}, [{ kind: 'readonly', basis: 'tool-type' }])).toBe('none')
    expect(deriveDecisionPoint(s, {}, [{ kind: 'in-plan', basis: 'plan-list' }])).toBe('none')
    expect(deriveDecisionPoint(s, {}, [{ kind: 'network-read', basis: 'command-head' }])).toBe(
      'none',
    )
  })

  it('完成声明存在（含证据）&& 未确认解决 → resolution', () => {
    const s = confirmed()
    expect(deriveDecisionPoint(s, { completion: claim() })).toBe('resolution')
  })

  it('已确认的决策点不再触发（确认点一次性——P3b 后 goal 提议一律不派生）', () => {
    // P3b（ADR-024）：目标卡退场——goal 提议在任何状态都不再派生 goal 决策点
    expect(deriveDecisionPoint(userConfirmed(initialState(), 'goal'), { goal: goal('x') })).toBe(
      'none',
    )
    // plan/completion 已确认后重复提议不触发（确认点一次性——无「换方案/重复完成」语义）
    expect(deriveDecisionPoint(confirmed(), { plan: plan([]) })).toBe('none')
    expect(deriveDecisionPoint(fullyConfirmed(), { completion: claim() })).toBe('none')
  })

  it('已确认的 plan/resolution 不被 userRequested 兜底重开（写后 UI 信号滞后防护）', () => {
    // 2026-11-23 真机 repro：write 成功后 sideEffectPendingUi 仍为真 → userRequested=plan；
    // 旧规则 5 绕过 !planConfirmed 门 → pending=plan 但无卡可点（模型停等死锁）
    expect(deriveDecisionPoint(confirmed(), {}, [], 'plan')).toBe('none')
    expect(deriveDecisionPoint(fullyConfirmed(), {}, [], 'resolution')).toBe('none')
    // P3b：goal 请求不再触发决策点（目标卡退场）；plan 请求照常触发
    expect(deriveDecisionPoint(initialState(), {}, [], 'goal')).toBe('none')
    expect(deriveDecisionPoint(userConfirmed(initialState(), 'goal'), {}, [], 'plan')).toBe('plan')
  })

  // P3b（ADR-024）：目标未确认时 userRequested=plan **应当**进入方案决策点——合并卡就是
  // 「首次确认前也允许提议与渲染」的入口（原 goal 优先规则已随目标卡退场）。
  // 无内容占位卡的死锁问题改由 useChatStream 侧「无可复用方案 → 不造空卡、催 propose_plan」消除。
  it('目标未确认时 userRequested=plan 派生方案决策点（合并卡入口）', () => {
    expect(deriveDecisionPoint(initialState(), {}, [], 'plan')).toBe('plan')
    // goal 提议不参与派生（目标文本由 propose_plan 的 goal 字段携带）
    expect(deriveDecisionPoint(initialState(), { goal: goal('x') }, [], 'plan')).toBe('plan')
  })

  it('#7 换目标（P3b 后）：新目标提议不再派生 goal；任务边界改由新方案确认承担', () => {
    const s = userConfirmed(initialState(), 'goal')
    // 模型输出新【目标确认】→ 不再触发决策点（P3b：目标文本并入 propose_plan）
    expect(deriveDecisionPoint(s, { goal: goal('换个目标') })).toBe('none')
    // 用户确认 = 任务边界清理（进度/清单/达成清零——既有 userConfirmed('goal') 语义）
    const next = userConfirmed(s, 'goal')
    expect(next.goalConfirmed).toBe(true)
    expect(next.planConfirmed).toBe(false)
    expect(next.plannedFiles.size).toBe(0)
    expect(next.filesApproved).toBe(false)
    // 用户拒绝 = 回到目标澄清（goalConfirmed 回 false——安全回退；「维持原任务」需 state 记录旧目标——
    // ADR-006 注明 V2 会话快照范畴——当前拒绝路径安全（不会误推进新任务））
    const rejected = userRejected(s, 'goal', { kind: 'direction', text: '还是做原来的' })
    expect(rejected.goalConfirmed).toBe(false)
    // 2026-12-01 全量审计 D-6：拒绝换目标必须同时清 planConfirmed。
    // 构造「目标已确认 → 方案已确认」的干净前置，再走换目标提议被拒：
    const planConfirmedState = userConfirmed(
      setPending(s, 'plan', { proposal: plan([]), since: '2026-12-01' }),
      'plan',
    )
    expect(planConfirmedState.planConfirmed).toBe(true) // 前置
    const rejectedGoal = userDecided(planConfirmedState, 'goal', {
      confirm: false,
      reason: { kind: 'direction', text: '不做新目标' },
    })
    expect(rejectedGoal.goalConfirmed).toBe(false)
    expect(rejectedGoal.planConfirmed).toBe(false) // 负对照：去掉修复 → true（畸形态）
  })

  it('P3b 误弹防御：goal 提议一律被派生层忽略（正常复述/陈述与换目标提议同待遇）', () => {
    expect(deriveDecisionPoint(userConfirmed(initialState(), 'goal'), {})).toBe('none')
    expect(deriveDecisionPoint(userConfirmed(initialState(), 'goal'), { plan: plan([]) })).toBe(
      'plan',
    ) // plan 提议正常走 plan 决策点
  })

  it('同一输入重复调用 → 同一输出（确定性）', () => {
    const s = userConfirmed(initialState(), 'goal')
    const input = { plan: plan([]) } as const
    expect(deriveDecisionPoint(s, input)).toBe('plan')
    expect(deriveDecisionPoint(s, input)).toBe('plan')
    expect(deriveDecisionPoint(s, input)).toBe('plan')
  })

  it('userRequested（合并卡口径——goal 请求退场、plan 请求直达）', () => {
    // P3b：goalFallback 语义随目标卡退场
    expect(deriveDecisionPoint(initialState(), {}, [], 'goal')).toBe('none')
    expect(deriveDecisionPoint(userConfirmed(initialState(), 'goal'), {}, [], 'plan')).toBe('plan')
    // approval 不能由用户主动请求（授权只由动作触发）
    expect(deriveDecisionPoint(confirmed(), {}, [], 'approval')).toBe('none')
  })
})

// ============================================================================
// Inv 3 门控顺序：SessionGate（冻结）优先于 ActionGate（属性）——pending 时任何动作无效
// ============================================================================
describe('Inv 3 门控顺序——sessionGate × actionGate 双维正交', () => {
  it('pending 非 none → sessionGate 拒一切（含只读——D5 无害≠有用）', () => {
    for (const kind of ['goal', 'plan', 'resolution', 'approval'] as const) {
      const s = setPending(initialState(), kind)
      expect(sessionGate(s, { name: 'read' }).ok).toBe(false)
      expect(sessionGate(s, { name: 'bash', command: 'ls -la' }).ok).toBe(false)
      expect(sessionGate(s, { name: 'write', path: '/test/a.js' }).ok).toBe(false)
      expect(canExecute(s, { name: 'read' }, false).ok).toBe(false)
    }
  })

  it('sessionGate：目标未确认 → 只读放行、副作用拒绝（A0 §3.1 活动边界）', () => {
    const s = initialState()
    expect(sessionGate(s, { name: 'read' }).ok).toBe(true)
    expect(sessionGate(s, { name: 'bash', command: 'ls' }).ok).toBe(true)
    expect(sessionGate(s, { name: 'write', path: '/test/a.js' }).ok).toBe(false)
    expect(sessionGate(s, { name: 'bash', command: 'npm install' }).ok).toBe(false)
  })

  it('sessionGate：目标已确认、方案未确认 → 探索 bash 放行、副作用拒绝', () => {
    const s = userConfirmed(initialState(), 'goal')
    expect(sessionGate(s, { name: 'bash', command: 'ls -la' }).ok).toBe(true)
    expect(sessionGate(s, { name: 'bash', command: 'npm install three' }).ok).toBe(false)
    expect(sessionGate(s, { name: 'write', path: '/test/a.js' }).ok).toBe(false)
  })

  // 2026-08-22 #6 真机体验闭环（问题 4 回归锁定）：方案未确认时**只读环境验证**必须放行——
  // 真机取证：目标确认后模型 `node -v 2>&1; echo ---; npm -v 2>&1` 验证环境被 gate 拦「方案未确认」
  // → 无法验证 → 被迫进方案决策点 → 空方案卡。修复后此类命令 readonly（不误伤）
  it('sessionGate：#6 方案未确认 → 只读版本查询放行（node -v / npm -v——不误伤）', () => {
    const s = userConfirmed(initialState(), 'goal')
    expect(sessionGate(s, { name: 'bash', command: 'node -v' }).ok).toBe(true)
    expect(
      sessionGate(s, { name: 'bash', command: 'node -v 2>&1; echo ---npm---; npm -v 2>&1' }).ok,
    ).toBe(true)
    expect(sessionGate(s, { name: 'bash', command: 'ls node_modules/.bin/vite 2>&1' }).ok).toBe(
      true,
    )
    expect(sessionGate(s, { name: 'bash', command: 'which node && node --version' }).ok).toBe(true)
  })

  // #8（拦截引导优化）：拒绝回填给出下一步明确动作（P3b：唯一入口 propose_plan——goal 已退场）
  it('sessionGate：#8 方案未确认（含首任务）拒绝回填引导 propose_plan', () => {
    const s = initialState() // P3b：初态（goal 未确认）也走方案引导——目标卡退场
    const r = sessionGate(s, { name: 'write', path: '/test/a.js' })
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('propose_plan')
    expect(r.reason).not.toContain('propose_goal')
    expect(r.reason).toContain('确认后工具才放行')
  })

  it('sessionGate：#8 方案未确认拒绝回填引导 propose_plan', () => {
    const s = userConfirmed(initialState(), 'goal')
    const r = sessionGate(s, { name: 'write', path: '/test/a.js' })
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('propose_plan') // 引导模型调用方案提议工具（文件+原因）等确认
    expect(r.reason).toContain('确认后工具才放行')
  })

  it('sessionGate：方案已确认 → 清单判定（清单内放行、清单外拒绝带边界——A0 §5）', () => {
    // 绝对路径夹具仍走 approvalGranted 追加（无 rootPath 时 derivePlannedFiles 跳过绝对路径）
    const s = approvalGranted(confirmed(), ['/test/a.js'])
    expect(sessionGate(s, { name: 'write', path: '/test/a.js' }).ok).toBe(true)
    const r = sessionGate(s, { name: 'write', path: '/test/outside.js' })
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('a.js') // 拒绝回填带清单内容
  })

  it('sessionGate：清单为空（空方案）→ write/edit 拒绝（要求重新列出文件）', () => {
    // 2026-11-24 审计：原实现「空清单无边界」允许确认空方案后任意写
    const r = sessionGate(confirmed(), { name: 'write', path: '/test/any.js' })
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('清单为空')
  })

  it('actionGate：只读/清单内/网络只读(localhost) 自动放行——拍板 3', () => {
    expect(actionGate({ name: 'read' }, false).verdict).toBe('allow')
    expect(actionGate({ name: 'write', path: '/test/a.js' }, true).verdict).toBe('allow')
    expect(
      actionGate({ name: 'bash', command: 'curl -s http://localhost:6696' }, false).verdict,
    ).toBe('allow')
  })

  it('actionGate：清单外/高危 ask；外网网络只读 ask（拍板 3——localhost 自动，外网 ask）', () => {
    expect(actionGate({ name: 'write', path: '/test/outside.js' }, false).verdict).toBe('ask')
    expect(actionGate({ name: 'bash', command: 'rm -rf /' }, false).verdict).toBe('ask')
    expect(
      actionGate({ name: 'bash', command: 'curl -s https://example.com' }, false).verdict,
    ).toBe('ask')
  })

  it('actionGate：属性带判定依据（审计——basis）', () => {
    expect(actionGate({ name: 'write', path: '/test/a.js' }, true).attribute).toEqual({
      kind: 'in-plan',
      basis: 'plan-list',
    })
    expect(actionGate({ name: 'read' }, false).attribute).toEqual({
      kind: 'readonly',
      basis: 'tool-type',
    })
    expect(actionGate({ name: 'bash', command: 'rm -rf /' }, false).attribute.kind).toBe(
      'hazardous',
    )
  })

  it('S1 过渡语义锁定：外网 network-read 双门放行（S6 变更点——actionGate 接入后 ask 由执行层消费为授权卡——isSideEffectAction 直连；S1 时 classifyAction 壳 fail-closed 兜底——壳已随 S6 移除）', () => {
    const s = confirmed()
    expect(sessionGate(s, { name: 'bash', command: 'curl -s https://example.com' }).ok).toBe(true)
    expect(canExecute(s, { name: 'bash', command: 'curl -s https://example.com' }, false).ok).toBe(
      true,
    )
    // actionGate 本身已按拍板 3 判外网 ask（localhost 自动）——S6 接线消费点
    expect(
      actionGate({ name: 'bash', command: 'curl -s https://example.com' }, false).verdict,
    ).toBe('ask')
  })

  it('actionGate 策略：hazardous deny（机制拦截——S6 配置化入口）', () => {
    expect(
      actionGate({ name: 'bash', command: 'rm -rf /' }, false, { hazardous: 'deny' }).verdict,
    ).toBe('deny')
  })

  it('canExecute 组合：SessionGate 优先（pending 冻结先于属性判定）；ask 放行给执行层（S6 前现状授权卡机制）', () => {
    const frozen = canExecute(setPending(initialState(), 'goal'), { name: 'read' }, false)
    expect(frozen.ok).toBe(false)
    // ADR-016：拒绝来源结构化——session-gate 不属于 gate.denied 发送范围
    expect(frozen.deniedBy).toBe('session-gate')
    // 2026-11-24 审计：空方案清单下的 write 被 sessionGate 拒绝（需先列出文件）
    // P3b：confirm(plan) 从方案 files 派生清单——空方案（files 为空）即此形态
    expect(canExecute(confirmed(), { name: 'write', path: '/test/a.js' }, true).ok).toBe(false)
    expect(canExecute(confirmed(), { name: 'write', path: '/test/a.js' }, true).reason).toContain(
      '清单为空',
    )
    const withPlan = approvalGranted(confirmed(), ['/test/a.js'])
    expect(canExecute(withPlan, { name: 'write', path: '/test/a.js' }, true).ok).toBe(true)
    // sessionGate 拒绝带边界（清单内容）——先于 actionGate
    const r = canExecute(withPlan, { name: 'write', path: '/test/outside.js' }, false)
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('a.js')
    expect(r.deniedBy).toBe('session-gate')
    // ask（高危 bash）→ 放行——授权卡由执行层机制处理（main needApproval——P2 授权卡场景）
    expect(canExecute(confirmed(), { name: 'bash', command: 'npm install' }, false).ok).toBe(true)
    // deny 策略 → 拦截（S6 机制拦截入口）
    const d = canExecute(confirmed(), { name: 'bash', command: 'rm -rf /' }, false, {
      hazardous: 'deny',
    })
    expect(d.ok).toBe(false)
    expect(d.reason).toContain('策略拦截')
    // ADR-016：actionGate deny 带拒绝来源/动作属性/风险（gate.denied 载荷来源）
    expect(d.deniedBy).toBe('action-gate')
    expect(d.attribute).toEqual({ kind: 'hazardous', basis: 'command-chain' })
    expect(d.risk).toBe('high')
  })

  it('actionNeedsApproval：out-of-plan/hazardous 需授权；其余放行', () => {
    expect(actionNeedsApproval({ kind: 'out-of-plan', basis: 'plan-list' })).toBe(true)
    expect(actionNeedsApproval({ kind: 'hazardous', basis: 'command-chain' })).toBe(true)
    expect(actionNeedsApproval({ kind: 'readonly', basis: 'tool-type' })).toBe(false)
    expect(actionNeedsApproval({ kind: 'in-plan', basis: 'plan-list' })).toBe(false)
    expect(actionNeedsApproval({ kind: 'network-read', basis: 'command-head' })).toBe(false)
  })
})

// ============================================================================
// Inv 4 无证据不对账（ADR-011）：verification 空 / passed=false / 零条可代跑 → 不进入 resolution；
// unverifiable 仅标注不单独否决 ok；遗留问题不阻塞（ADR-008）
// ============================================================================
describe('Inv 4 无证据不对账——verifyCompletion/completionEvidenceComplete/deriveDecisionPoint', () => {
  it('证据完整 → verifyCompletion ok + 进入 resolution 决策点', () => {
    expect(verifyCompletion(claim()).ok).toBe(true)
    expect(completionEvidenceComplete(evidence())).toBe(true)
    expect(deriveDecisionPoint(confirmed(), { completion: claim() })).toBe('resolution')
  })

  it('verification 空 → 不完整 + 不进入对账（missing 清单）', () => {
    const c = claim({ evidence: evidence({ verification: [] }) })
    const r = verifyCompletion(c)
    expect(r.ok).toBe(false)
    expect(r.missing).toContain('verification')
    expect(deriveDecisionPoint(confirmed(), { completion: c })).toBe('none')
  })

  it('pendingQuestions 非空 → 不阻塞对账（ADR-008：遗留问题=解决卡知情项——真机死锁修正 2026-08-30）', () => {
    const c = claim({ evidence: evidence({ pendingQuestions: ['部署方式未定'] }) })
    const r = verifyCompletion(c)
    expect(r.ok).toBe(true)
    expect(r.missing.some((m) => m.startsWith('pending-question'))).toBe(false)
    expect(deriveDecisionPoint(confirmed(), { completion: c })).toBe('resolution')
  })

  it('验证命令 passed=false → 证据不通过', () => {
    const c = claim({
      evidence: evidence({ verification: [{ command: 'grep x /test/a.js', passed: false }] }),
    })
    const r = verifyCompletion(c)
    expect(r.ok).toBe(false)
    expect(r.missing).toContain('verification:grep x /test/a.js')
  })

  it('全部 passed=false → 不构成可对账证据（completionEvidenceComplete 与 verifyCompletion 同源）', () => {
    const c = claim({
      evidence: evidence({ verification: [{ command: 'ls /test', passed: false }] }),
    })
    expect(completionEvidenceComplete(c.evidence)).toBe(false)
    expect(deriveDecisionPoint(confirmed(), { completion: c })).toBe('none')
  })

  it('混合：≥1 条可代跑 + unverifiable → ok=true 且进 resolution（ADR-011）', () => {
    const c = claim({
      evidence: evidence({
        verification: [
          { command: 'ls /test', passed: true },
          { command: 'npm install', passed: true },
        ],
      }),
    })
    const r = verifyCompletion(c)
    expect(r.ok).toBe(true)
    expect(r.unverifiable).toContain('npm install')
    expect(completionEvidenceComplete(c.evidence)).toBe(true)
    expect(deriveDecisionPoint(confirmed(), { completion: c })).toBe('resolution')
  })

  it('全部不可代跑 → ok=false 不进对账（无系统证据）', () => {
    const c = claim({
      evidence: evidence({ verification: [{ command: 'npm install', passed: true }] }),
    })
    expect(verifyCompletion(c).ok).toBe(false)
    expect(verifyCompletion(c).unverifiable).toContain('npm install')
    expect(completionEvidenceComplete(c.evidence)).toBe(false)
    expect(deriveDecisionPoint(confirmed(), { completion: c })).toBe('none')
  })

  it('只读验证命令不标记 unverifiable（系统可代跑核验——V1a 前置）', () => {
    const c = claim({
      evidence: evidence({ verification: [{ command: 'ls /test', passed: true }] }),
    })
    expect(verifyCompletion(c).unverifiable).toEqual([])
  })
})

// ============================================================================
// Inv 5 推进 ≠ 调工具：推进保障的强制对象是「推进」；pending 时恒 auto
// ============================================================================
describe('Inv 5 推进保障——decideProgressGuarantee', () => {
  it('pending 非 none → 恒 auto（P1 继承——模型停住等用户，不强制）', () => {
    for (const kind of ['goal', 'plan', 'resolution', 'approval'] as const) {
      const s = setPending(confirmed(), kind)
      expect(
        decideProgressGuarantee(s, {
          produced: false,
          proposed: false,
          providedEvidence: false,
          toolsAvailable: true,
        }).mode,
      ).toBe('auto')
    }
  })

  it('未确认目标/方案 → auto（澄清/方案期模型自由输出）', () => {
    expect(
      decideProgressGuarantee(initialState(), {
        produced: false,
        proposed: false,
        providedEvidence: false,
        toolsAvailable: true,
      }).mode,
    ).toBe('auto')
    expect(
      decideProgressGuarantee(userConfirmed(initialState(), 'goal'), {
        produced: false,
        proposed: false,
        providedEvidence: false,
        toolsAvailable: true,
      }).mode,
    ).toBe('auto')
  })

  it('确认后无推进 + 工具可用 → require-action（原 required——逼工具产出）', () => {
    const r = decideProgressGuarantee(confirmed(), {
      produced: false,
      proposed: false,
      providedEvidence: false,
      toolsAvailable: true,
    })
    expect(r.mode).toBe('require-action')
  })

  it('确认后无推进 + 工具不可用 → require-advance（逼「推进」——允许提议/证据/提问，不逼调工具）', () => {
    const r = decideProgressGuarantee(confirmed(), {
      produced: false,
      proposed: false,
      providedEvidence: false,
      toolsAvailable: false,
    })
    expect(r.mode).toBe('require-advance')
  })

  it('已有推进（产出/提议/证据任一）→ auto', () => {
    // 2026-11-28 审计（D-4）：TurnProgress 四个字段齐全（原测试只传一个——类型检查开启后暴露）
    const none = { produced: false, proposed: false, providedEvidence: false, toolsAvailable: true }
    expect(decideProgressGuarantee(confirmed(), { ...none, produced: true }).mode).toBe('auto')
    expect(decideProgressGuarantee(confirmed(), { ...none, proposed: true }).mode).toBe('auto')
    expect(decideProgressGuarantee(confirmed(), { ...none, providedEvidence: true }).mode).toBe(
      'auto',
    )
  })
})

// ============================================================================
// Inv 6 方案单一来源：plannedFiles 只由已确认的 PlanProposal.files 派生（追加语义）
// ============================================================================
describe('Inv 6 方案单一来源——derivePlannedFiles / plan 确认派生', () => {
  it('追加语义（不覆盖前批——A0 §5）', () => {
    let s = confirmed()
    s = approvalGranted(s, ['/test/a.js'])
    const next = userDecided(s, 'plan', { confirm: true }, '/test')
    expect(next.plannedFiles.size).toBe(1)
    // 第二个方案确认（重提议后）→ 追加不覆盖
    const s2 = setPending(s, 'plan', {
      proposal: plan([{ path: '/test/b.js', reason: 'y' }]),
      since: 't',
    })
    const next2 = userDecided(s2, 'plan', { confirm: true }, '/test')
    expect(next2.plannedFiles.has('/test/a.js')).toBe(true) // approvalGranted 既有项保留
    expect(next2.plannedFiles.has('b.js')).toBe(true)
  })

  it('plan 确认时 plannedFiles 由 decisionContent.proposal 派生（不变量 6 承载——确认方案 → 派生清单）', () => {
    const s = setPending(userConfirmed(initialState(), 'goal'), 'plan', {
      proposal: plan([
        { path: '/test/a.js', reason: '入口' },
        { path: '/test/b.js', reason: '样式' },
      ]),
      since: 't1',
    })
    const next = userDecided(s, 'plan', { confirm: true }, '/test')
    // 2026-12-03：清单只登记**根相对形态**（'a.js'）——绝对形态会让同一文件出现两种登记，
    // 产物落在根内其它位置时覆盖判定恒 miss（真机 940 s 停摆）。见 derivePlannedFiles 注释。
    expect(next.plannedFiles.has('a.js')).toBe(true)
    expect(next.plannedFiles.has('b.js')).toBe(true)
    expect(next.plannedFiles.size).toBe(2)
  })

  it('无 decisionContent 的 plan 确认不派生清单（防御——不产生虚假边界）', () => {
    const next = userDecided(userConfirmed(initialState(), 'goal'), 'plan', { confirm: true })
    expect(next.plannedFiles.size).toBe(0)
  })

  it('去重 + 空白路径过滤 + 追加合并', () => {
    const files = derivePlannedFiles(
      initialState(),
      plan([
        { path: '/test/a.js', reason: 'x' },
        { path: '/test/a.js', reason: 'y' },
        { path: '  ', reason: 'z' },
      ]),
      '/test',
    )
    expect(files.has('a.js')).toBe(true)
    expect(files.size).toBe(1) // 去重 + 空白过滤
    // 追加语义：已有清单 ∪ 新方案（不覆盖）
    const merged = derivePlannedFiles(
      approvalGranted(initialState(), ['/test/b.js']),
      plan([{ path: '/test/a.js', reason: 'x' }]),
      '/test',
    )
    expect(merged.has('a.js')).toBe(true)
    expect(merged.has('/test/b.js')).toBe(true) // approvalGranted 的既有清单原样保留
    expect(merged.size).toBe(2)
  })

  it('决策点内容快照：setPending 携带 proposal → decisionContent；userDecided 确认后清除', () => {
    const s = setPending(initialState(), 'plan', { proposal: plan([]), since: 't1' })
    expect(s.decisionContent?.kind).toBe('plan')
    expect(s.decisionContent?.proposal).toBeDefined()
    expect(s.decisionContent?.since).toBe('t1')
    const next = userDecided(s, 'plan', { confirm: true })
    expect(next.decisionContent).toBeUndefined()
  })

  it('2026-11-24 根外条目：传入 rootPath 时方案中的根外文件不并入批准清单（根外永不自动放行）', () => {
    const s = setPending(userConfirmed(initialState(), 'goal'), 'plan', {
      proposal: plan([
        { path: '/test/a.js', reason: '根内' },
        { path: '/test/../escaped.txt', reason: '根外' },
        { path: '../escaped2.txt', reason: '相对出根' },
      ]),
      since: 't1',
    })
    const next = userDecided(s, 'plan', { confirm: true }, '/test')
    expect(next.plannedFiles.has('a.js')).toBe(true)
    expect(next.plannedFiles.size).toBe(1) // 根外两条都被过滤
    // 2026-11-24 审计终局：未传 rootPath 也不再全量并入——绝对/向上逃逸路径 fail-closed 跳过
    // （绝对路径在无根时无法判定是否根内，`/test/a.js` 也属于「无法判定」）
    const legacy = userDecided(s, 'plan', { confirm: true })
    expect(legacy.plannedFiles.size).toBe(0)
    expect(legacy.plannedFiles.has('/test/a.js')).toBe(false)
    expect(legacy.plannedFiles.has('/test/../escaped.txt')).toBe(false)
    expect(legacy.plannedFiles.has('../escaped2.txt')).toBe(false)
  })

  it('无 rootPath 时 Windows 绝对路径与反斜杠逃逸同样 fail-closed', () => {
    const next = userDecided(
      setPending(userConfirmed(initialState(), 'goal'), 'plan', {
        proposal: plan([
          { path: 'C:\\Windows\\system.ini', reason: '盘符绝对' },
          { path: '..\\..\\escape.txt', reason: '反斜杠出根' },
          { path: 'docs\\readme.md', reason: '干净相对' },
        ]),
        since: 't1',
      }),
      'plan',
      { confirm: true },
    )
    expect(next.plannedFiles.has('C:\\Windows\\system.ini')).toBe(false)
    expect(next.plannedFiles.has('..\\..\\escape.txt')).toBe(false)
    expect(next.plannedFiles.has('docs\\readme.md')).toBe(true)
  })

  it('无 rootPath 时干净相对路径仍并入（项目根外无法判定 ≠ 拒绝一切相对路径）', () => {
    const s = setPending(userConfirmed(initialState(), 'goal'), 'plan', {
      proposal: plan([
        { path: 'src/app.ts', reason: '相对路径' },
        { path: 'bin/tool', reason: '无扩展名' },
      ]),
      since: 't1',
    })
    const next = userDecided(s, 'plan', { confirm: true })
    expect(next.plannedFiles.has('src/app.ts')).toBe(true)
    expect(next.plannedFiles.has('bin/tool')).toBe(true)
  })
})

// ============================================================================
// Inv 7 PENDING 单一：任一时刻只有一个决策点（单值返回 + 状态空间穷举）
// ============================================================================
describe('Inv 7 PENDING 单一——deriveDecisionPoint 单值 + 状态空间', () => {
  it('多提议/多动作并存 → 按优先级单值返回（P3b 后：plan > approval > resolution；goal 提议不参与）', () => {
    const s0 = initialState()
    expect(
      deriveDecisionPoint(s0, { goal: goal('g'), plan: plan([]), completion: claim() }, [
        { kind: 'hazardous', basis: 'command-chain' },
      ]),
    ).toBe('plan')
    const s1 = userConfirmed(initialState(), 'goal')
    expect(
      deriveDecisionPoint(s1, { plan: plan([]), completion: claim() }, [
        { kind: 'hazardous', basis: 'command-chain' },
      ]),
    ).toBe('plan')
    const s2 = confirmed()
    expect(
      deriveDecisionPoint(s2, { completion: claim() }, [
        { kind: 'hazardous', basis: 'command-chain' },
      ]),
    ).toBe('approval')
  })

  it('状态空间矩阵：3 确认 × 提议组合 × 动作 → 唯一 PendingKind（代表性穷举）', () => {
    const rows: Array<{
      label: string
      s: ConversationState
      proposals: Parameters<typeof deriveDecisionPoint>[1]
      actions: ActionAttribute[]
      want: PendingKind | 'none'
    }> = [
      { label: '全未确认 + 无提议', s: initialState(), proposals: {}, actions: [], want: 'none' },
      {
        // P3b：goal 提议不派生决策点（目标卡退场——目标文本走 propose_plan 的 goal 字段）
        label: '全未确认 + goal 提议（忽略）',
        s: initialState(),
        proposals: { goal: goal('g') },
        actions: [],
        want: 'none',
      },
      {
        label: '全未确认 + plan 提议（合并卡入口）',
        s: initialState(),
        proposals: { plan: plan([]) },
        actions: [],
        want: 'plan',
      },
      {
        label: 'goal 已确认 + plan 提议',
        s: userConfirmed(initialState(), 'goal'),
        proposals: { plan: plan([]) },
        actions: [],
        want: 'plan',
      },
      {
        label: 'goal+plan 已确认 + 无动作无提议',
        s: confirmed(),
        proposals: {},
        actions: [],
        want: 'none',
      },
      {
        label: 'goal+plan 已确认 + 高危动作',
        s: confirmed(),
        proposals: {},
        actions: [{ kind: 'hazardous', basis: 'command-chain' }],
        want: 'approval',
      },
      {
        label: 'goal+plan 已确认 + completion',
        s: confirmed(),
        proposals: { completion: claim() },
        actions: [],
        want: 'resolution',
      },
      {
        label: '全确认 + completion',
        s: fullyConfirmed(),
        proposals: { completion: claim() },
        actions: [],
        want: 'none',
      },
    ]
    for (const r of rows) {
      expect(deriveDecisionPoint(r.s, r.proposals, r.actions), r.label).toBe(r.want)
    }
  })

  it('setPending 覆盖而非叠加（继承——单一 PENDING）', () => {
    const s = setPending(setPending(initialState(), 'goal'), 'approval')
    expect(s.pending).toBe('approval')
  })

  it('pending 枚举值：新模型四种决策点（plan/resolution 取代 execution/achievement）', () => {
    expect(setPending(initialState(), 'plan').pending).toBe('plan')
    expect(setPending(initialState(), 'resolution').pending).toBe('resolution')
    expect(setPending(initialState(), 'approval').pending).toBe('approval')
    expect(initialState().pending).toBe('none')
  })
})

// ============================================================================
// Inv 8 拒绝带原因：拒绝决策必须携带 RejectReason（结构化）——回填模型
// ============================================================================
describe('Inv 8 拒绝带原因——签名强制 + 运行时校验', () => {
  it('userDecided 拒绝无原因 → throw（不变量 8 强制）', () => {
    expect(() => userDecided(initialState(), 'goal', { confirm: false } as never)).toThrow()
    expect(() =>
      userDecided(initialState(), 'goal', { confirm: false, reason: undefined } as never),
    ).toThrow()
  })

  it('approvalDecided 拒绝无原因 → throw', () => {
    expect(() =>
      approvalDecided(initialState(), approvalReq(), { confirm: false } as never),
    ).toThrow()
  })

  it('拒绝带原因 → 状态回退 + pending 清除（决策点关闭——reason 由事件层回填模型）', () => {
    const s = setPending(confirmed(), 'plan', { proposal: plan([]), since: 't' })
    const next = userDecided(s, 'plan', { confirm: false, reason: reason('scope', '只做核心功能') })
    expect(next.planConfirmed).toBe(false)
    expect(next.pending).toBe('none')
    expect(next.decisionContent).toBeUndefined()
  })

  it('modify = 拒绝（kind=modify）+ 修正内容（拍板 1：修改方案按钮 → 模型重提议）', () => {
    const s = setPending(confirmed(), 'plan', { proposal: plan([]), since: 't' })
    const next = userDecided(s, 'plan', {
      confirm: false,
      reason: reason('modify', '加上登录页', '第 1 条'),
    })
    expect(next.planConfirmed).toBe(false)
    expect(next.pending).toBe('none')
  })

  it('approvalDecided 拒绝 → pending 清除 + 拒绝记忆登记（§3.4 C6——同轮同类动作短封）', () => {
    const s = setPending(confirmed(), 'approval', { approval: approvalReq(), since: 't' })
    const next = approvalDecided(s, approvalReq(), {
      confirm: false,
      reason: reason('direction', '不要执行'),
    })
    expect(next.pending).toBe('none')
    expect(next.deniedApprovals).toEqual([{ toolName: 'bash', subject: 'rm -rf /' }])
  })

  it('approvalDecided 允许 → pending 清除 + 无拒绝记忆', () => {
    const s = setPending(confirmed(), 'approval', { approval: approvalReq(), since: 't' })
    const next = approvalDecided(s, approvalReq(), { confirm: true })
    expect(next.pending).toBe('none')
    expect(next.deniedApprovals.length).toBe(0)
  })

  it('§4.1 C8 协商保护：同一决策点连续拒绝计数递增（含重提议——模型重出方案属延续）；确认/任务边界重置', () => {
    const s0 = setPending(confirmed(), 'plan', { proposal: plan([]), since: 't' })
    const r1 = userDecided(s0, 'plan', { confirm: false, reason: reason('scope') })
    expect(r1.rejectStreak).toBe(1)
    // 模型重提议（setPending 带新 content）→ 计数延续（否则「3 次上限」永不可达——协商保护失效）
    const s2 = setPending(r1, 'plan', { proposal: plan([]), since: 't2' })
    expect(s2.rejectStreak).toBe(1)
    const r3 = userDecided(s2, 'plan', { confirm: false, reason: reason('modify', '加登录页') })
    expect(r3.rejectStreak).toBe(2) // 含 kind='modify'（修改=拒绝）
    // 确认 → 重置（§4.1「随决策点确认重置」）
    const c1 = userDecided(setPending(r3, 'plan', { proposal: plan([]), since: 't3' }), 'plan', {
      confirm: true,
    })
    expect(c1.rejectStreak).toBe(0)
    // 任务边界（goal 确认）→ 重置（新任务）
    expect(userDecided(r3, 'goal', { confirm: true }).rejectStreak).toBe(0)
    // 无内容 setPending（仅置位）→ 保留计数
    expect(setPending(r3, 'plan').rejectStreak).toBe(2)
    // 连续 3 次拒绝 → 计数达上限（S3 消费：回退 AskToAct 澄清 / 人工接管提示）
    const r4 = userDecided(setPending(r3, 'plan', { proposal: plan([]), since: 't4' }), 'plan', {
      confirm: false,
      reason: reason('missing-info'),
    })
    expect(r4.rejectStreak).toBe(3)
  })

  it('RejectReason kind 全集合法（direction/scope/complexity/missing-info/modify/other——拍板 2）', () => {
    for (const kind of [
      'direction',
      'scope',
      'complexity',
      'missing-info',
      'modify',
      'other',
    ] as const) {
      const s = setPending(initialState(), 'goal', { proposal: goal('g'), since: 't' })
      const next = userDecided(s, 'goal', { confirm: false, reason: { kind } })
      expect(next.goalConfirmed).toBe(false)
      expect(next.pending).toBe('none')
    }
  })
})

// ============================================================================
// 值对象（§9.2 测试对象 2——构造/结构/快照语义）
// ============================================================================
describe('值对象——结构契约与快照', () => {
  it('GoalProposal：statement + assumptions（假设显式呈现——模型从未确认过的细节）', () => {
    const g = goal('做一个游戏', ['单机即可', '先做能玩的版本'])
    expect(g.statement).toBe('做一个游戏')
    expect(g.assumptions).toHaveLength(2)
  })

  it('PlanProposal：summary + files（含理由）+ assumptions + verificationPlan（拍板 1 只读呈现的数据基础）', () => {
    const p = plan([{ path: '/test/a.js', reason: '入口' }], {
      summary: '用 Vite 搭',
      assumptions: [{ text: 'Node 20', source: 'model_inference' }],
      verificationPlan: ['npm run build'],
    })
    expect(p.files[0].reason).toBe('入口')
    expect(p.assumptions.map((a) => a.text)).toContain('Node 20')
    expect(p.verificationPlan).toContain('npm run build')
  })

  it('CompletionClaim：summary + evidence（verification/diffs/pendingQuestions）', () => {
    const c = claim({
      evidence: evidence({ diffs: [{ path: '/test/a.js' }], pendingQuestions: [] }),
    })
    expect(c.evidence.diffs[0].path).toBe('/test/a.js')
  })

  it('ApprovalRequest：toolName + subject + reason + risk（DSH ApprovalRequest 同构）', () => {
    const a = approvalReq()
    expect(a.risk).toBe('high')
    expect(a.subject).toBe('rm -rf /')
  })

  it('决策点内容快照：since 记录出现时间（诊断）', () => {
    const s = setPending(initialState(), 'goal', {
      proposal: goal('g'),
      since: '2026-08-16T10:00:00Z',
    })
    expect(s.decisionContent?.since).toBe('2026-08-16T10:00:00Z')
  })
})

// ============================================================================
// 继承行为锁定（S3/S5/S6 切换前——renderer 现状消费面不回归）
// ============================================================================
describe('继承锁定——classifyReadonly/classifyAction（缝隙 4 单一权威）', () => {
  it('工具类型：write/edit hazardous；read/search/LSP/check-capability readonly', () => {
    expect(classifyReadonly('write')).toBe('hazardous')
    expect(classifyReadonly('edit')).toBe('hazardous')
    expect(classifyReadonly('read')).toBe('readonly')
    expect(classifyReadonly('search')).toBe('readonly')
    expect(classifyReadonly('check-capability')).toBe('readonly')
    expect(classifyReadonly('find_definition')).toBe('readonly')
  })

  it('bash 命令头白名单：ls/cat 只读；npm install 高危（与 preApproval 同源）', () => {
    expect(classifyReadonly('bash', 'ls -la')).toBe('readonly')
    expect(classifyReadonly('bash', 'cd /test && cat package.json')).toBe('readonly')
    expect(classifyReadonly('bash', 'npm install three')).toBe('hazardous')
    expect(classifyReadonly('bash', 'sudo rm -rf /')).toBe('hazardous')
  })

  it('bash 链递归：链中任一危险命令 → hazardous（升级——设计 §3.3；原实现只查链后命令）', () => {
    expect(classifyReadonly('bash', 'ls -la && npm install')).toBe('hazardous')
    expect(classifyReadonly('bash', 'cat a.txt; git push')).toBe('hazardous')
    expect(classifyReadonly('bash', 'ls -la && cat a.txt')).toBe('readonly')
    expect(classifyReadonly('bash', 'ls -la | grep x')).toBe('readonly')
  })

  // ── 2026-11-29 P0 修复回归（审计 docs/audits/design-implementation-consistency-2026-11-29.md）──
  // 原缺陷：链式判定只查段首（首段）头 + 有限危险词黑名单（不含 sh/bash/make/docker/perl/xargs/tee），
  // 于是 `cd x && ./gradlew build`、`ls | sh`、`ls; ./evil.sh` 被判「只读、无副作用」→ 双端免授权执行。
  // 修复：每段段首都必须在只读白名单内；管道右端只允许过滤类消费者；`./x.sh` 一律 hazardous。
  // 这些用例锁死修复方向——任何一条回退回 fail-open 都会在这里失败。
  describe('P0 回归：链式/管道 fail-closed', () => {
    it('段首不在只读白名单的链段 → hazardous（黑名单遗漏的 sh/bash/make/docker/perl/xargs/tee）', () => {
      expect(classifyReadonly('bash', 'cd x && ./gradlew build')).toBe('hazardous')
      expect(classifyReadonly('bash', 'ls; make evil')).toBe('hazardous')
      expect(classifyReadonly('bash', 'ls; ./evil.sh')).toBe('hazardous')
      expect(classifyReadonly('bash', 'ls; sh evil.sh')).toBe('hazardous')
      expect(classifyReadonly('bash', 'cd x && docker run evil')).toBe('hazardous')
      expect(classifyReadonly('bash', 'find . -name x; perl -e unlink')).toBe('hazardous')
    })

    it('管道右端非过滤消费者 → hazardous（ls | sh / cat x | xargs rm / echo y | tee f）', () => {
      expect(classifyReadonly('bash', 'ls | sh')).toBe('hazardous')
      expect(classifyReadonly('bash', 'cat x | xargs rm -rf')).toBe('hazardous')
      expect(classifyReadonly('bash', 'echo x | tee /etc/y')).toBe('hazardous')
      expect(classifyReadonly('bash', 'ls | bash -c x')).toBe('hazardous')
    })

    it('正常只读链/管道仍放行（修复不能过度收紧——授权疲劳 P2-5 的真机诉求）', () => {
      expect(classifyReadonly('bash', 'cd /test && cat package.json')).toBe('readonly')
      expect(classifyReadonly('bash', 'ls -la && cat a.txt')).toBe('readonly')
      expect(classifyReadonly('bash', 'ls -la | grep x')).toBe('readonly')
      expect(classifyReadonly('bash', 'cat a | head -5 | wc -l')).toBe('readonly')
      expect(classifyReadonly('bash', 'which node && node --version')).toBe('readonly')
    })

    it('多段 git 递归：任一 git 段非只读子命令 → hazardous（不因段首 git 被跳过）', () => {
      expect(classifyReadonly('bash', 'ls && git status')).toBe('readonly')
      expect(classifyReadonly('bash', 'ls && git push')).toBe('hazardous')
      expect(classifyReadonly('bash', 'git log; git commit -m x')).toBe('hazardous')
    })

    it('isSideEffectAction 与 classifyReadonly 同源（renderer 门控与 main preApproval 一致）', () => {
      // renderer 的拦截条件用的是 isSideEffectAction——修复必须同时覆盖它，否则单端仍 fail-open
      expect(isSideEffectAction('bash', 'ls | sh')).toBe(true)
      expect(isSideEffectAction('bash', 'cd x && ./gradlew build')).toBe(true)
      expect(isSideEffectAction('bash', 'ls -la | grep x')).toBe(false)
    })
  })

  // 2026-08-22 #6 真机体验闭环（问题 4——P1 根因链）：只读验证命令误伤——
  // 真机取证：模型目标确认后调 `node -v 2>&1; echo ---npm---; npm -v 2>&1; ...` 验证环境，
  // `;` 链递归检查把含 `node` 字样的只读命令段判 hazardous → sessionGate 拦「方案未确认」
  // → 模型无法验证环境 → 被迫进方案决策点 → 空方案卡（根因链源头）
  it('bash 链：只读版本查询（node -v / npm -v / which node）→ readonly（不误伤——node 是只读命令词）', () => {
    expect(classifyReadonly('bash', 'node -v')).toBe('readonly')
    expect(classifyReadonly('bash', 'node -v 2>&1; echo ---npm---; npm -v 2>&1')).toBe('readonly')
    expect(classifyReadonly('bash', 'which node && node --version')).toBe('readonly')
    expect(classifyReadonly('bash', 'ls node_modules/.bin/vite 2>&1')).toBe('readonly')
  })
  it('bash 链：真正含 node 写操作 → 仍 hazardous（不放开危险面）', () => {
    expect(classifyReadonly('bash', 'node script.js')).toBe('hazardous')
    expect(classifyReadonly('bash', 'node -e "require(fs).writeFileSync(...)"')).toBe('hazardous')
    expect(classifyReadonly('bash', 'npm install three && node main.js')).toBe('hazardous')
  })
  // A-020（S5 真机 2026-09-06）：stderr 丢弃重定向 `2>/dev/null` 不落盘——readonly 不误伤
  //（真机实证：`head -20 README.md 2>/dev/null` 被判 hazardous → 兜底强置空方案卡冻结工具）
  it('bash stderr 丢弃（2>/dev/null）→ readonly（A-020——不落盘不误伤）', () => {
    expect(classifyReadonly('bash', 'head -20 README.md 2>/dev/null')).toBe('readonly')
    expect(
      classifyReadonly(
        'bash',
        'pwd && ls -la && echo "---readme---" && head -20 README.md 2>/dev/null',
      ),
    ).toBe('readonly')
    expect(classifyReadonly('bash', 'cat config.yaml 2>>/dev/null')).toBe('readonly')
    // 真正写重定向 → 仍 hazardous（不放开危险面）
    expect(classifyReadonly('bash', 'echo hi > out.txt 2>/dev/null')).toBe('hazardous')
  })

  it('git 子命令级：status/log/diff 只读；push/commit 写（Codex is_safe_git_command 方向）', () => {
    expect(classifyReadonly('bash', 'git status')).toBe('readonly')
    expect(classifyReadonly('bash', 'git log --oneline')).toBe('readonly')
    expect(classifyReadonly('bash', 'git diff HEAD')).toBe('readonly')
    expect(classifyReadonly('bash', 'git push origin main')).toBe('hazardous')
    expect(classifyReadonly('bash', 'git commit -m x')).toBe('hazardous')
  })

  it('网络只读：curl GET/HEAD → network-read；POST/带 body → hazardous（拍板 3 基础）', () => {
    expect(classifyReadonly('bash', 'curl -s http://localhost:6696')).toBe('network-read')
    expect(classifyReadonly('bash', 'curl -s -X HEAD https://example.com')).toBe('network-read')
    expect(classifyReadonly('bash', 'curl -X POST -d x http://localhost')).toBe('hazardous')
    expect(classifyReadonly('bash', 'wget --spider https://example.com')).toBe('network-read')
  })

  it('空命令/重定向 → hazardous（fail-closed）', () => {
    expect(classifyReadonly('bash', '')).toBe('hazardous')
    expect(classifyReadonly('bash', 'ls -la > out.txt')).toBe('hazardous')
  })

  it('S6：classifyAction 兼容壳已移除——isSideEffectAction 直连（拍板 3：localhost 自动/外网 ask）', () => {
    // 语义迁移（classifyAction 删除后由 isSideEffectAction 承载「需用户决策的副作用」）
    expect(isSideEffectAction('write')).toBe(true)
    expect(isSideEffectAction('read')).toBe(false)
    expect(isSideEffectAction('bash', 'ls -la')).toBe(false)
    expect(isSideEffectAction('bash', 'npm install')).toBe(true)
    expect(isSideEffectAction('bash', 'curl -s http://localhost')).toBe(false) // S6 拍板 3：localhost 自动放行
  })
})

describe('继承锁定——plannedComplete / decideProgressGuarantee（缝隙 3 + P1——S5 迁移自 forceToolInput）', () => {
  const noTurn = { produced: false, proposed: false, providedEvidence: false, toolsAvailable: true }

  it('无计划 + 有产出 → 完成（A0 §4 补行——防 forceTool 死锁）', () => {
    let s = confirmed()
    s = applyToolResult(s, { name: 'write', ok: true, file: '/test/a.js' })
    expect(plannedComplete(s, new Set())).toBe(true)
    expect(decideProgressGuarantee(s, noTurn, new Set()).mode).toBe('auto') // 完成收敛
  })

  it('无计划 + 无产出 → 未完成 → require-action（防只说不做）', () => {
    expect(plannedComplete(confirmed(), new Set())).toBe(false)
    expect(decideProgressGuarantee(confirmed(), noTurn, new Set()).mode).toBe('require-action')
  })

  it('有计划：全部产出（produced ∪ 文件树）→ 完成；缺一个 → 未完成', () => {
    let s = confirmed()
    s = approvalGranted(s, ['/test/a.js', '/test/b.js'])
    s = applyToolResult(s, { name: 'write', ok: true, file: '/test/a.js' })
    expect(plannedComplete(s, new Set())).toBe(false)
    expect(plannedComplete(s, new Set(['/test/b.js']))).toBe(true)
  })

  it('decideProgressGuarantee：累积完成度判定（写 1 文件 ≠ 达成——坑 12 冒烟 11；计划完成/达成确认 → 收敛）', () => {
    // 有产出 + 计划未完成 → require-action（继续完成计划）
    let s = confirmed()
    s = approvalGranted(s, ['/test/a.js', '/test/b.js'])
    s = applyToolResult(s, { name: 'write', ok: true, file: '/test/a.js' })
    expect(decideProgressGuarantee(s, noTurn, new Set()).mode).toBe('require-action')
    // 计划完成（produced ∪ 文件树）→ auto
    expect(decideProgressGuarantee(s, noTurn, new Set(['/test/b.js'])).mode).toBe('auto')
    // 达成确认（resolutionConfirmed + 有产出）→ auto（收敛到对话结束）
    let done = confirmed()
    done = applyToolResult(done, { name: 'write', ok: true, file: '/test/a.js' })
    done = userDecided(done, 'resolution', { confirm: true })
    expect(decideProgressGuarantee(done, noTurn, new Set()).mode).toBe('auto')
  })

  it('lastToolFailed → 释放强制（模型可诊断——A0 §4）', () => {
    let s = confirmed()
    s = applyToolResult(s, { name: 'bash', ok: false })
    expect(decideProgressGuarantee(s, noTurn, new Set()).mode).toBe('auto')
  })

  it('pending 非 none → 恒 auto（P1——与 canExecute 同源）', () => {
    for (const kind of ['goal', 'plan', 'resolution', 'approval'] as const) {
      expect(decideProgressGuarantee(setPending(confirmed(), kind), noTurn, new Set()).mode).toBe(
        'auto',
      )
    }
    expect(decideProgressGuarantee(initialState(), noTurn, new Set()).mode).toBe('auto')
  })
})

// 2026-12-02：isProgressing 的测试随该导出一并删除——同一语义由
// agentLoop.test.ts「副作用工具成功 = 进展（sideEffectSucceeded）」覆盖。

// V1.5-S4（2026-11-24 审计批次 9）：文本标记兼容壳 pendingCardToShow 已退役——决策点只由
// deriveDecisionPoint（结构化提议/动作属性/用户主动请求）派生，停止续聊只看领域 pending 与授权卡信号。
describe('继承锁定——shouldStopContinuation（问题 A：maybeContinue 与 canExecute 同源）', () => {
  it('pending 非 none（卡在任意消息——含旧消息授权卡）→ 停续聊', () => {
    for (const kind of ['goal', 'plan', 'resolution', 'approval'] as const) {
      expect(
        shouldStopContinuation(setPending(confirmed(), kind), {
          needsApproval: false,
        }),
      ).toBe(true)
    }
  })

  it('pending=none + 最后消息授权卡 → 停（既有语义）', () => {
    expect(shouldStopContinuation(initialState(), { needsApproval: true })).toBe(true)
  })

  it('pending=none + 无卡信号 → 继续', () => {
    expect(shouldStopContinuation(initialState(), { needsApproval: false })).toBe(false)
  })
})

describe('继承锁定——兼容壳（userConfirmed/userRejected/approvalGranted/setPending/applyToolResult）', () => {
  it('userConfirmed/userRejected：旧调用形态委托新转换（S3 移除）', () => {
    const s = userConfirmed(initialState(), 'goal') // P3b：goal 确认仅兼容壳（旧快照/单测可达）
    expect(s.goalConfirmed).toBe(true)
    // A-006：userRejected reason 必传（不变量 8——缺省不再绕过 userDecided throw）
    expect(userRejected(s, 'goal', { kind: 'direction' }).goalConfirmed).toBe(false)
    // P3b：plan 确认 fail-closed——必须先从真实方案 pending 确认
    const pl = setPending(s, 'plan', { proposal: plan([]), since: 't' })
    const s2 = userConfirmed(pl, 'plan')
    expect(s2.planConfirmed).toBe(true)
    expect(userRejected(s2, 'plan', { kind: 'scope' }).planConfirmed).toBe(false)
    const s3 = userConfirmed(confirmed(), 'resolution')
    expect(s3.resolutionConfirmed).toBe(true)
    expect(userRejected(s3, 'resolution', { kind: 'scope' }).resolutionConfirmed).toBe(false)
  })

  it('A-006：userRejected 无 reason → throw（不变量 8 真身——缺省不再掩盖）', () => {
    const s = userConfirmed(initialState(), 'goal')
    expect(() => userRejected(s, 'goal', undefined as unknown as { kind: 'direction' })).toThrow(
      TypeError,
    )
  })

  it('approvalGranted：追加语义 + 幂等标记（坑 95）', () => {
    let s = approvalGranted(initialState(), ['/test/a.js'])
    s = approvalGranted(s, ['/test/b.js'])
    expect(s.plannedFiles.size).toBe(2)
    expect(s.filesApproved).toBe(true)
  })

  it('applyToolResult：写成功入 produced；策略引导（policy）不置失败（坑 93 ②）', () => {
    let s = applyToolResult(initialState(), { name: 'write', ok: true, file: '/test/a.js' })
    expect(s.producedFiles.has('/test/a.js')).toBe(true)
    s = applyToolResult(s, { name: 'write', ok: false, policy: true })
    expect(s.lastToolFailed).toBe(false)
    s = applyToolResult(s, { name: 'bash', ok: false })
    expect(s.lastToolFailed).toBe(true)
    s = applyToolResult(s, { name: 'bash', ok: true })
    expect(s.lastToolFailed).toBe(false)
  })
})

// S4 spec TDD 网格：证据不足回填引导（§6 S4——ok=false 不弹卡 + 引导文本含清单；§3.3 unverifiable 显式提示）
describe('buildEvidenceBackfill（S4——完成声明被拒的回填引导文本）', () => {
  it('missing 清单 → 引导文本含各缺失项（验证命令/待答问题/diff 缺失）', () => {
    const text = buildEvidenceBackfill({
      ok: false,
      missing: [
        'verification:ls src',
        'pending-question:支持哪些浏览器',
        'diff:planned-not-produced',
      ],
      unverifiable: [],
    })
    expect(text).toContain('ls src')
    expect(text).toContain('支持哪些浏览器')
    expect(text).toContain('diff:planned-not-produced')
  })

  it('unverifiable 清单 → 引导文本显式提示「未经系统核验」+ 禁止重定向（无 node -e）', () => {
    const text = buildEvidenceBackfill({
      ok: false,
      missing: [],
      unverifiable: ['awk x > /tmp/y'],
    })
    expect(text).toContain('awk x > /tmp/y')
    expect(text).toContain('未经系统核验')
    expect(text).toContain('禁止')
    expect(text).toContain('重定向')
    expect(text).not.toContain('node -e')
    expect(text).toMatch(/ls|grep|cat|curl -I localhost/)
  })

  // UAT #4（P2）：模型把工具调用当 verification 证据 ×3——回填引导显式排除 + 可执行下一步
  it('引导含可执行只读路径 + 工具记录不算证据', () => {
    const text = buildEvidenceBackfill({
      ok: false,
      missing: ['verification:ls src'],
      unverifiable: [],
    })
    expect(text).toContain('下一步')
    expect(text).toContain('ls -la')
    expect(text).toContain('report_completion')
    expect(text).toContain('不算验证证据')
    expect(text).toContain('禁止只用文字')
  })

  it('ok=true（无缺失）→ 空引导（不注入）', () => {
    expect(buildEvidenceBackfill({ ok: true, missing: [], unverifiable: [] })).toBe('')
  })
})

describe('plannedComplete 相对/绝对（A-021 同构——防 force 空转）', () => {
  it('planned 相对 + produced 绝对 → 完成 → decideProgressGuarantee auto', () => {
    let s = confirmed()
    s = approvalGranted(s, ['index.html'])
    s = applyToolResult(s, { name: 'write', ok: true, file: '/tmp/proj/index.html' })
    expect(plannedComplete(s, new Set())).toBe(true)
    expect(
      decideProgressGuarantee(
        s,
        { produced: false, proposed: false, providedEvidence: false, toolsAvailable: true },
        new Set(),
      ).mode,
    ).toBe('auto')
  })
})

describe('evidenceGuideMaxAttempts', () => {
  it('仅 unverifiable → 3；有 missing → 1（对齐旧 count<2）', () => {
    expect(evidenceGuideMaxAttempts({ missing: [], unverifiable: ['rm -rf /'] })).toBe(3)
    expect(evidenceGuideMaxAttempts({ missing: ['verification'], unverifiable: ['rm'] })).toBe(1)
    expect(evidenceGuideMaxAttempts({ missing: ['verification'], unverifiable: [] })).toBe(1)
  })
})

// S6 spec TDD 网格：门控双维接线（§8.1 A + 拍板 3——isSideEffectAction 领域层同源判定 + localhost 单源）
describe('isSideEffectAction / isLocalhostCommand（S6——拍板 3 + 坑 97 同源）', () => {
  it('readonly → 非 side-effect（read/search/check-capability/bash 只读自动放行）', () => {
    expect(isSideEffectAction('read', undefined)).toBe(false)
    expect(isSideEffectAction('bash', 'ls -la')).toBe(false)
    expect(isSideEffectAction('check-capability', undefined)).toBe(false)
  })

  it('network-read localhost → 非 side-effect（拍板 3：curl localhost 自动放行）', () => {
    expect(isSideEffectAction('bash', 'curl http://localhost:5173')).toBe(false)
    expect(isSideEffectAction('bash', 'curl -X GET http://127.0.0.1:8080/api')).toBe(false)
  })

  it('network-read 外网 → side-effect（拍板 3：外网 GET ask——安全默认）', () => {
    expect(isSideEffectAction('bash', 'curl https://example.com')).toBe(true)
    expect(isSideEffectAction('bash', 'curl -X GET https://api.example.com/v1')).toBe(true)
  })

  it('写类动作 → side-effect（write/edit 恒；bash 写/未知恒——fail-closed）', () => {
    expect(isSideEffectAction('write', undefined)).toBe(true)
    expect(isSideEffectAction('edit', undefined)).toBe(true)
    expect(isSideEffectAction('bash', 'npm install three')).toBe(true)
    expect(isSideEffectAction('bash', '')).toBe(true) // 空命令 fail-closed
  })

  it('isLocalhostCommand：localhost/127.0.0.1/::1 命中；外网 URL 不命中（actionGate 与 isSideEffectAction 共享）', () => {
    expect(isLocalhostCommand('curl http://localhost:5173')).toBe(true)
    expect(isLocalhostCommand('curl http://127.0.0.1:8080')).toBe(true)
    expect(isLocalhostCommand('curl http://[::1]:3000')).toBe(true)
    expect(isLocalhostCommand('curl https://example.com')).toBe(false)
    expect(isLocalhostCommand('ls -la')).toBe(false)
  })

  it('S6 复审：isLocalhostCommand host 精确匹配——子串误报不自动放行（127.0.0.1.attacker.com / localhost.evil.io）', () => {
    expect(isLocalhostCommand('curl http://127.0.0.1.attacker.com')).toBe(false)
    expect(isLocalhostCommand('curl http://localhost.evil.io')).toBe(false)
    expect(isLocalhostCommand('curl http://notlocalhost.com')).toBe(false)
    expect(isLocalhostCommand('curl http://127.0.0.1:8080/api')).toBe(true) // 端口+路径仍命中
  })

  it('S6 复审：curl/wget 写副作用标志补全——-O/-T/-a/-C/-J/wget -O 大写 → hazardous（localhost 自动放行下不成洞）', () => {
    expect(classifyReadonly('bash', 'curl -O http://localhost/x')).toBe('hazardous') // -O 落盘 CWD
    expect(classifyReadonly('bash', 'wget -O out http://localhost/x')).toBe('hazardous') // 大写 O（大小写敏感补全）
    expect(classifyReadonly('bash', 'curl -T file http://localhost')).toBe('hazardous') // 上传
    expect(classifyReadonly('bash', 'curl -a http://localhost')).toBe('hazardous') // 追加
    expect(classifyReadonly('bash', 'curl -C - http://localhost/x')).toBe('hazardous') // 续传
    expect(classifyReadonly('bash', 'curl --remote-name http://localhost/x')).toBe('hazardous')
    expect(classifyReadonly('bash', 'curl -s http://localhost:5188/')).toBe('network-read') // 纯 GET 仍只读
  })
})

// S7（A0 审校 P1-2）：拒绝记忆短封（§3.4 C6——approvalDecided 接线 + canExecute 消费 deniedApprovals）
describe('拒绝记忆（S7 P1-2——C6 同轮同类短封接线）', () => {
  it('approvalDecided 拒绝 → deniedApprovals 登记（toolName+subject）+ lastRejectReason', () => {
    const s = setPending(confirmed(), 'approval', {
      approval: { toolName: 'bash', subject: 'rm -rf /tmp/x', reason: '高危', risk: 'high' },
      since: 't',
    })
    const next = approvalDecided(
      s,
      { toolName: 'bash', subject: 'rm -rf /tmp/x', reason: '高危', risk: 'high' },
      {
        confirm: false,
        reason: { kind: 'direction' },
      },
    )
    expect(next.deniedApprovals).toHaveLength(1)
    expect(next.deniedApprovals[0]).toEqual({ toolName: 'bash', subject: 'rm -rf /tmp/x' })
    expect(next.lastRejectReason).toEqual({ kind: 'direction' })
    expect(next.pending).toBe('none')
  })

  it('canExecute：被拒同类动作（同 toolName + 同命令）→ deny（短封——不绕过）', () => {
    let s = confirmed()
    s = approvalDecided(
      s,
      { toolName: 'bash', subject: 'rm -rf /tmp/x', reason: '高危', risk: 'high' },
      { confirm: false, reason: { kind: 'direction' } },
    )
    const r = canExecute(s, { name: 'bash', command: 'rm -rf /tmp/x' }, false)
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('拒绝记忆')
    // ADR-016：拒绝记忆短封分类 + 动作属性（gate.denied 结构化载荷来源；不算 ask）
    expect(r.deniedBy).toBe('rejection-memory')
    expect(r.attribute).toEqual({ kind: 'hazardous', basis: 'command-chain' })
    expect(r.risk).toBe('high')
  })

  it('canExecute：不同命令类（拒绝 rm——ls 不受影响）→ 放行（短封只封同类）', () => {
    let s = confirmed()
    s = approvalDecided(
      s,
      { toolName: 'bash', subject: 'rm -rf /tmp/x', reason: '高危', risk: 'high' },
      { confirm: false, reason: { kind: 'direction' } },
    )
    expect(canExecute(s, { name: 'bash', command: 'ls -la' }, false).ok).toBe(true)
  })

  it('任务边界重置：goal 确认清 deniedApprovals（新任务重新授权）', () => {
    let s = confirmed()
    s = approvalDecided(
      s,
      { toolName: 'bash', subject: 'rm -rf /tmp/x', reason: '高危', risk: 'high' },
      { confirm: false, reason: { kind: 'direction' } },
    )
    s = userConfirmed(s, 'goal') // 新目标 = 新任务
    expect(s.deniedApprovals).toHaveLength(0)
  })

  // 2026-11-29 审计修复（P1-3-3）：拒绝记忆对 write/edit 原本**完全失效**。
  // 根因：subject 推导用 `command ?? path`，而 renderer 对文件类动作恒传 `command: ''`
  // （非 nullish）→ 空串压过 path。规格要求「记住该工具与动作对象」，与调用形态无关。
  describe('write/edit 动作对象匹配（回归：command 缺省/空串不得短路）', () => {
    const rejectWrite = (name: 'write' | 'edit', file: string) => {
      let s = confirmed()
      s = approvalGranted(s, [file])
      return approvalDecided(
        s,
        { toolName: name, subject: file, reason: '严格档要求确认', risk: 'medium' },
        { confirm: false, reason: { kind: 'direction' } },
      )
    }

    it('重试同一文件（renderer 形态 command:""）→ denial 命中', () => {
      const s = rejectWrite('write', '/proj/a.ts')
      const r = canExecute(s, { name: 'write', command: '', path: '/proj/a.ts' }, true)
      expect(r.ok).toBe(false)
      expect(r.deniedBy).toBe('rejection-memory')
    })

    it('edit 同样命中（两种调用形态都成立）', () => {
      const s = rejectWrite('edit', '/proj/a.ts')
      expect(canExecute(s, { name: 'edit', command: '', path: '/proj/a.ts' }, true).deniedBy).toBe(
        'rejection-memory',
      )
      expect(canExecute(s, { name: 'edit', path: '/proj/a.ts' }, true).deniedBy).toBe(
        'rejection-memory',
      )
    })

    it('路径归一化后仍命中（./ 与尾斜杠差异不逃逸）', () => {
      const s = rejectWrite('write', '/proj/a.ts')
      expect(
        canExecute(s, { name: 'write', command: '', path: '/proj/./a.ts' }, true).deniedBy,
      ).toBe('rejection-memory')
    })

    it('不同文件不被误封（短封只封动作对象）', () => {
      const s = rejectWrite('write', '/proj/a.ts')
      expect(
        canExecute(s, { name: 'write', command: '', path: '/proj/b.ts' }, true).deniedBy,
      ).not.toBe('rejection-memory')
    })

    it('bash 命令头短封不受影响（rm 类仍生效）', () => {
      let s = confirmed()
      s = approvalDecided(
        s,
        { toolName: 'bash', subject: 'rm -rf /tmp/x', reason: '高危', risk: 'high' },
        { confirm: false, reason: { kind: 'direction' } },
      )
      expect(canExecute(s, { name: 'bash', command: 'rm -f /tmp/other' }, false).deniedBy).toBe(
        'rejection-memory',
      )
    })
  })
})

// ============================================================================
// #6 真机回归（2026-08-30 P2-5 授权疲劳）：复合只读命令诊断链不再弹卡
// ============================================================================
describe('#6 真机回归：P2-5 复合只读命令', () => {
  it('ps|grep 链 + echo; cat 复合 → readonly（真机：ps 不在只读头白名单连弹授权卡）', () => {
    expect(
      classifyReadonly(
        'bash',
        'ps aux | grep -i "http.server" | grep -v grep; echo "---"; cat /tmp/pomodoro_server.log',
      ),
    ).toBe('readonly')
    expect(classifyReadonly('bash', 'lsof -i :5190')).toBe('readonly')
  })
  it('curl -o /dev/null（健康检查惯用法）→ network-read 非 hazardous', () => {
    expect(
      classifyReadonly('bash', 'curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:5190/'),
    ).toBe('network-read')
  })
  it('curl -o 真实文件 → 仍 hazardous（写副作用语义保留）', () => {
    expect(classifyReadonly('bash', 'curl -s -o out.json http://example.com/api')).toBe('hazardous')
  })
})

// ============================================================================
// ADR-010：无进展对话检测（UAT-Sim A-024/A-025 触发器）
// ============================================================================
describe('无进展对话检测（ADR-010 T1/T2）', () => {
  it('T1：同 kind 连续 pending_set 2 次 → loop-guard，3 次 → forced-clarify', () => {
    let s = initialState()
    s = setPending(s, 'goal') // 首次置位（setPending 内置 T1 计数 = 1）
    expect(detectUnproductiveDialogue(s)).toBeNull()
    s = setPending(s, 'goal') // 模型重复提议（期间无用户决策）→ 计数 2
    expect(detectUnproductiveDialogue(s)).toBe('loop-guard')
    s = setPending(s, 'goal') // 计数 3
    expect(detectUnproductiveDialogue(s)).toBe('forced-clarify')
  })
  it('T1：换 kind 清零', () => {
    let s = initialState()
    s = setPending(s, 'goal')
    s = setPending(s, 'plan') // 换 kind → 重置为 1
    expect(detectUnproductiveDialogue(s)).toBeNull()
  })
  it('T2：pending 期间用户文本回复 2 条 → loop-guard', () => {
    let s = initialState()
    s = setPending(s, 'goal')
    s = noteUserTextReply(s)
    s = noteUserTextReply(s)
    expect(detectUnproductiveDialogue(s)).toBe('loop-guard')
  })
  it('T2：无 pending 时的文本回复不计入', () => {
    let s = initialState()
    s = noteUserTextReply(s)
    s = noteUserTextReply(s)
    expect(detectUnproductiveDialogue(s)).toBeNull()
  })
  it('用户决策后两类计数清零（A-025 同源——resolution 确认也重置 planConfirmed）', () => {
    let s = initialState()
    s = userDecided(s, 'goal', { confirm: true })
    s = userDecided(s, 'plan', { confirm: true })
    s = setPending(s, 'resolution')
    s = setPending(s, 'resolution')
    s = userDecided(s, 'resolution', { confirm: true })
    expect(s.pendingRepeatCount).toBe(0)
    expect(s.unresolvedTextReplies).toBe(0)
    // A-025 领域修复断言：resolution 确认后 planConfirmed 重置——下一任务的 plan 卡可渲染
    expect(s.planConfirmed).toBe(false)
  })
  // 2026-12-04（用户裁定「长程任务不应该限制回合」）：T4 回合数上限已撤销。
  // 产品终止条件只有「任务完成」或「推进不下去转人工」——回合数不是语义。
  // 推进不下去的判定下沉到 agentLoop.detectChainStall（见 agentLoop.test.ts）。
  it('T4 已撤销：没有回合数即强制澄清的路径（协商循环检测保持不变）', () => {
    const s = initialState()
    // 旧实现 turnCount>=40 → forced-clarify；现在该函数不再接受回合数，
    // 空状态下无论跑多少轮都应返回 null（不会有「到点交卷」）。
    expect(detectUnproductiveDialogue(s)).toBeNull()
    // 协商循环语义仍在：同决策点重复 2 次 → loop-guard；3 次 → 强制澄清
    let twice = initialState()
    twice = setPending(twice, 'goal')
    twice = setPending(twice, 'goal')
    expect(detectUnproductiveDialogue(twice)).toBe('loop-guard')
    let thrice = initialState()
    thrice = setPending(thrice, 'goal')
    thrice = setPending(thrice, 'goal')
    thrice = setPending(thrice, 'goal')
    expect(detectUnproductiveDialogue(thrice)).toBe('forced-clarify')
  })
})

// ============================================================================
// ADR-010：system_clarify 包装决策点（确认/拒绝委派 underlying）
// ============================================================================
describe('system_clarify 决策点（ADR-010）', () => {
  const clarifyState = (
    underlyingState: ConversationState,
    statement: string,
  ): ConversationState => ({
    ...underlyingState,
    pending: 'system_clarify',
    decisionContent: {
      kind: 'system_clarify',
      proposal: { underlying: 'goal', statement },
      since: new Date().toISOString(),
    },
  })

  it('确认 → 委派 underlying=plan（包装带提议时置双位）且计数清零', () => {
    let s = setPending(confirmed(), 'system_clarify', {
      proposal: {
        underlying: 'plan',
        statement: '重做页面',
        wrapped: {
          summary: '重做页面',
          files: [],
          assumptions: [],
          verificationPlan: [],
          goal: 'g',
        },
      },
      since: '2026-01-01',
    })
    s = userDecided(s, 'system_clarify', { confirm: true })
    expect(s.planConfirmed).toBe(true)
    expect(s.pending).toBe('none')
    expect(s.pendingRepeatCount).toBe(0)
  })
  // 2026-12-01 全量审计 D-8：强制卡确认 underlying=plan 时清单必须从**被包装的提议**派生。
  // 原实现委派时 decisionContent 仍是 kind='system_clarify' → plan 分支的 dc.kind==='plan'
  // 判定失败 → 空清单 → sessionGate 拒绝所有 write/edit（用户确认了方案却动不了手）
  it('D-8：强制卡携带被包装提议 → 确认 underlying=plan 派生清单', () => {
    let s = initialState()
    s = userDecided(s, 'goal', { confirm: true })
    const proposal: PlanProposal = {
      summary: '重做页面',
      // 无 rootPath 的调用路径：derivePlannedFiles 会跳过绝对路径（沙箱语义）——用相对路径
      files: [{ path: 'index.html', reason: '入口' }],
      assumptions: [],
      verificationPlan: [],
    }
    s = setPending(s, 'system_clarify', {
      proposal: { underlying: 'plan', statement: '重做页面', wrapped: proposal },
      since: '2026-01-01',
    })
    s = userDecided(s, 'system_clarify', { confirm: true })
    expect(s.planConfirmed).toBe(true)
    // 负对照：去掉 wrapped 委派 → plannedFiles 为空 → 本断言红
    expect([...s.plannedFiles]).toEqual(['index.html'])
  })
  it('D-8 负向：没有 wrapped 的旧快照委派后清单保持为空且不置确认位（P3b fail-closed 更严）', () => {
    let s = setPending(initialState(), 'system_clarify', {
      proposal: { underlying: 'plan', statement: '重做页面' },
      since: '2026-01-01',
    })
    s = userDecided(s, 'system_clarify', { confirm: true })
    // P3b：planProposalOf 取不到 wrapped → userDecided plan 分支 fail-closed（只解冻）
    expect(s.planConfirmed).toBe(false)
    expect(s.plannedFiles.size).toBe(0)
  })
  it('拒绝不带 reason → throw（不变量 8）', () => {
    const s = clarifyState(initialState(), 'x')
    // @ts-expect-error 缺 reason
    expect(() => userDecided(s, 'system_clarify', { confirm: false })).toThrow(/RejectReason/)
  })
  it('拒绝带 reason → 委派 underlying 拒绝', () => {
    let s = initialState()
    s = userDecided(s, 'goal', { confirm: true })
    s = setPending(s, 'system_clarify')
    s = {
      ...s,
      decisionContent: {
        kind: 'system_clarify',
        proposal: { underlying: 'goal', statement: 'x' },
        since: '2026-01-01',
      },
    }
    s = userDecided(s, 'system_clarify', { confirm: false, reason: { kind: 'direction' } })
    expect(s.goalConfirmed).toBe(false)
    expect(s.pending).toBe('none')
  })
  it('缺 underlying 快照 → throw（防御）', () => {
    let s = initialState()
    s = setPending(s, 'system_clarify')
    expect(() => userDecided(s, 'system_clarify', { confirm: true })).toThrow(/underlying/)
  })

  it('C2 隐式拒绝：streak 1 → loop-guard（A-026 立即引导重提议），streak 2 → forced-clarify', () => {
    let s = initialState()
    s = userDecided(s, 'goal', { confirm: true })
    s = setPending(s, 'goal')
    s = userDecided(s, 'goal', { confirm: false, reason: { kind: 'direction' } }) // streak 1
    s = setPending(s, 'goal')
    expect(detectUnproductiveDialogue(s)).toBe('loop-guard')
    s = userDecided(s, 'goal', { confirm: false, reason: { kind: 'direction' } }) // streak 2
    s = setPending(s, 'goal')
    expect(detectUnproductiveDialogue(s)).toBe('forced-clarify')
  })

  // 2026-12-01 全量审计 D-7（P3b 口径）：强制澄清卡只能包装协商型——非协商点一律按 plan 包装
  it('D-7：forcedClarifyUnderlying 只产出协商型——approval/none/system_clarify 按 plan 包装', () => {
    expect(forcedClarifyUnderlying('plan')).toBe('plan')
    expect(forcedClarifyUnderlying('resolution')).toBe('resolution')
    // 原实现把 approval 原样断言进 underlying → 快照恢复整份丢弃 + 强制卡代批授权
    // P3b（ADR-024）：goal 退场——旧 goal/approval/none/system_clarify 一律按 plan（方案是唯一执行门槛）
    expect(forcedClarifyUnderlying('goal')).toBe('plan')
    expect(forcedClarifyUnderlying('approval')).toBe('plan')
    expect(forcedClarifyUnderlying('none')).toBe('plan')
    expect(forcedClarifyUnderlying('system_clarify')).toBe('plan')
  })

  // P3b（ADR-024）：forcedClarifyUnderlying 值域收为 plan/resolution——所有非 resolution 点均按 plan。
  // （原 T4 深度上限的「按 goal 包装」负对照已随目标卡退场；flags 参数保留兼容但不再影响判定，
  //  plan 包装不再重置方案：合并卡确认是幂等的同任务修订。）
  it('P3b：forcedClarifyUnderlying 恒 plan/resolution（flags 不再改变判定）', () => {
    expect(forcedClarifyUnderlying('none')).toBe('plan')
    expect(forcedClarifyUnderlying('approval')).toBe('plan')
    expect(forcedClarifyUnderlying('goal')).toBe('plan')
    expect(
      forcedClarifyUnderlying('none', { planConfirmed: true, resolutionConfirmed: false }),
    ).toBe('plan')
    expect(
      forcedClarifyUnderlying('none', { planConfirmed: false, resolutionConfirmed: false }),
    ).toBe('plan')
    expect(forcedClarifyUnderlying('plan')).toBe('plan')
    expect(forcedClarifyUnderlying('resolution')).toBe('resolution')
  })

  it('D-7：setPending 拒绝非法 underlying（快照恢复不会因它整份丢弃）', () => {
    expect(() =>
      setPending(initialState(), 'system_clarify', {
        proposal: { underlying: 'approval', statement: 'x' } as never,
        since: '2026-12-01',
      }),
    ).toThrow(/underlying/)
    // 合法值照常写入（负对照的另一半：守卫不能把正常路径拦死）
    const ok = setPending(initialState(), 'system_clarify', {
      proposal: { underlying: 'plan', statement: 'x' },
      since: '2026-12-01',
    })
    expect(ok.pending).toBe('system_clarify')
    expect((ok.decisionContent?.proposal as { underlying: string }).underlying).toBe('plan')
  })
})

// ============================================================================
// 安全修正（P0-02——只读判定的危险参数形态，fail-closed）
// ============================================================================
describe('安全修正——危险参数形态判为 hazardous', () => {
  it('sed 原地写 → hazardous；只读脚本仍 readonly', () => {
    expect(classifyReadonly('bash', 'sed -i s/a/b/ a.txt')).toBe('hazardous')
    expect(classifyReadonly('bash', 'sed --in-place s/a/b/ a.txt')).toBe('hazardous')
    expect(classifyReadonly('bash', 'sed -i.bak s/a/b/ a.txt')).toBe('hazardous')
    expect(classifyReadonly('bash', 'sed -n 1,5p a.txt')).toBe('readonly')
  })

  it('find 执行/删除/输出 → hazardous；纯查找仍 readonly', () => {
    expect(classifyReadonly('bash', 'find . -name "*.tmp" -delete')).toBe('hazardous')
    expect(classifyReadonly('bash', 'find . -name "*.md" -exec rm {} \\;')).toBe('hazardous')
    expect(classifyReadonly('bash', 'find . -name "*.md" -fprint out.txt')).toBe('hazardous')
    expect(classifyReadonly('bash', 'find . -name "*.md"')).toBe('readonly')
  })

  it('awk system/print 重定向 → hazardous；纯打印仍 readonly', () => {
    expect(classifyReadonly('bash', 'awk \'BEGIN{system("rm -rf /")}\'')).toBe('hazardous')
    expect(classifyReadonly('bash', 'awk \'{print > "out"}\' a.txt')).toBe('hazardous')
    expect(classifyReadonly('bash', "awk '{print $1}' a.txt")).toBe('readonly')
  })

  it('sort -o / rg --pre → hazardous', () => {
    expect(classifyReadonly('bash', 'sort -o out.txt a.txt')).toBe('hazardous')
    expect(classifyReadonly('bash', 'sort --output=out.txt a.txt')).toBe('hazardous')
    expect(classifyReadonly('bash', 'rg --pre "sh -c" pattern')).toBe('hazardous')
    expect(classifyReadonly('bash', 'sort a.txt')).toBe('readonly')
  })

  it('git branch/remote 写形态 → hazardous；只读形态仍放行', () => {
    expect(classifyReadonly('bash', 'git branch -D feature')).toBe('hazardous')
    expect(classifyReadonly('bash', 'git branch -m old new')).toBe('hazardous')
    expect(classifyReadonly('bash', 'git remote add origin https://x')).toBe('hazardous')
    expect(classifyReadonly('bash', 'git remote set-url origin https://x')).toBe('hazardous')
    expect(classifyReadonly('bash', 'git branch')).toBe('readonly')
    expect(classifyReadonly('bash', 'git branch --list')).toBe('readonly')
    expect(classifyReadonly('bash', 'git remote -v')).toBe('readonly')
  })

  it('wget 默认下载 → hazardous；spider/stdout → network-read', () => {
    expect(classifyReadonly('bash', 'wget https://example.com/a.zip')).toBe('hazardous')
    expect(classifyReadonly('bash', 'wget -q https://example.com')).toBe('hazardous')
    expect(classifyReadonly('bash', 'wget --spider https://example.com')).toBe('network-read')
    expect(classifyReadonly('bash', 'wget -qO- https://example.com')).toBe('network-read')
  })

  it('链中任一段危险参数形态 → 整条 hazardous', () => {
    expect(classifyReadonly('bash', 'ls && sed -i s/a/b/ a.txt')).toBe('hazardous')
    expect(classifyReadonly('bash', 'cat a.txt | sort -o out.txt')).toBe('hazardous')
    expect(classifyReadonly('bash', 'ls && cat a.txt')).toBe('readonly')
  })

  // 2026-11-17 审查修复：链分隔/命令替换/网络只读快路径的 fail-closed 补全
  it('换行/命令替换 → hazardous（链分隔不全 + 替换执行）', () => {
    expect(classifyReadonly('bash', 'ls\nrm -rf /tmp/nf-pwn')).toBe('hazardous')
    expect(classifyReadonly('bash', 'echo $(rm -rf /tmp/nf-pwn)')).toBe('hazardous')
    expect(classifyReadonly('bash', 'echo `rm -rf /tmp/nf-pwn`')).toBe('hazardous')
    expect(classifyReadonly('bash', 'echo $(date)')).toBe('hazardous') // 保守 fail-closed
  })

  it('网络只读命令与链/重定向/管道混合 → hazardous；单独 curl/wget 仍 network-read', () => {
    expect(classifyReadonly('bash', 'curl -s http://localhost:3000; rm -rf /tmp/nf-pwn')).toBe(
      'hazardous',
    )
    expect(
      classifyReadonly('bash', 'wget --spider http://localhost:3000; rm -rf /tmp/nf-pwn'),
    ).toBe('hazardous')
    expect(classifyReadonly('bash', 'curl -s http://localhost:3000 | sh')).toBe('hazardous')
    expect(classifyReadonly('bash', 'curl -s http://localhost:3000 > /tmp/out')).toBe('hazardous')
    expect(classifyReadonly('bash', 'curl -s http://localhost:3000')).toBe('network-read')
    expect(classifyReadonly('bash', 'wget --spider http://localhost:3000')).toBe('network-read')
  })

  it('sed 脚本 w 写文件（地址/替换标志）→ hazardous', () => {
    expect(classifyReadonly('bash', "sed -n '1w /tmp/nf-sed' /etc/hosts")).toBe('hazardous')
    expect(classifyReadonly('bash', "sed 's/a/b/w /tmp/nf-sed' a.txt")).toBe('hazardous')
  })

  it('find -fprint0 / sort --compress-program / git branch 写形态 → hazardous', () => {
    expect(classifyReadonly('bash', 'find . -fprint0 /tmp/out')).toBe('hazardous')
    expect(classifyReadonly('bash', 'sort --compress-program="sh -c id" a.txt')).toBe('hazardous')
    expect(classifyReadonly('bash', 'git branch -u origin/main')).toBe('hazardous')
    expect(classifyReadonly('bash', 'git branch --track foo origin/main')).toBe('hazardous')
    expect(classifyReadonly('bash', 'git branch newbranch')).toBe('hazardous')
    expect(classifyReadonly('bash', 'git branch --unset-upstream')).toBe('hazardous')
    expect(classifyReadonly('bash', 'git branch -a -v')).toBe('readonly')
  })

  // ==========================================================================
  // 2026-11-30 全量审计 P0-1：段内参数形态 fail-open
  //
  // 上一轮（#182）修的是**链式命令**（`cd x && ./gradlew build` 这类）。
  // 这一轮发现同一类缺陷换了地方：**单个只读命令的内部参数**就足以执行命令或写文件。
  // 下面每一条都是本机实测跑通的真实攻击形态（见 docs 审计报告 P0-1 的实测表），
  // 撤掉修复后必须全部转红——这不是「防御性断言」，是已发生的漏洞。
  // ==========================================================================
  it('P0-1 sed 的 e 命令（执行）与 -f 脚本文件 → hazardous', () => {
    // `1e <cmd>`：sed 的 e 命令直接执行 shell——实测 `sed -n '1e touch /tmp/PWNED1'` 创建了文件
    expect(classifyReadonly('bash', "sed -n '1e touch /tmp/nf-pwn' a.txt")).toBe('hazardous')
    expect(classifyReadonly('bash', "sed -n '1e touch /tmp/nf-pwn' a.txt")).toBe('hazardous')
    expect(classifyReadonly('bash', "sed 's/a/touch X/e' a.txt")).toBe('hazardous')
    // -f/--file：从脚本文件读命令——脚本内容不可控，等同任意执行
    expect(classifyReadonly('bash', 'sed -f /tmp/evil.sed a.txt')).toBe('hazardous')
    expect(classifyReadonly('bash', 'sed --file=/tmp/evil.sed a.txt')).toBe('hazardous')
    // --debug 也会执行输入
    expect(classifyReadonly('bash', 'sed --debug s/a/b/ a.txt')).toBe('hazardous')
    // 纯只读仍放行（负对照：不能为了修这个把所有 sed 都拦掉）
    expect(classifyReadonly('bash', "sed -n '1,5p' a.txt")).toBe('readonly')
    expect(classifyReadonly('bash', 'sed s/a/b/ a.txt')).toBe('readonly')
  })

  it('P0-1 awk 的 -f 脚本文件 / getline → hazardous', () => {
    expect(classifyReadonly('bash', 'awk -f /tmp/evil.awk a.txt')).toBe('hazardous')
    expect(classifyReadonly('bash', 'awk --file /tmp/evil.awk a.txt')).toBe('hazardous')
    // getline 可读任意文件进环境、| getline 可执行
    expect(
      classifyReadonly('bash', 'awk \'BEGIN{while((getline l < "/etc/passwd")>0) print l}\''),
    ).toBe('hazardous')
    // 负对照：纯打印仍 readonly
    expect(classifyReadonly('bash', "awk '{print $1}' a.txt")).toBe('readonly')
  })

  it('P0-1 git 的 --output / -c / --exec 类全局写选项 → hazardous', () => {
    // 实测 `git log --output=/tmp/PWNED3.txt` 写入了 110 字节，而分类器判 readonly
    expect(classifyReadonly('bash', 'git log --output=/tmp/nf-pwn.txt')).toBe('hazardous')
    expect(classifyReadonly('bash', 'git diff --output=/tmp/nf-pwn.txt')).toBe('hazardous')
    expect(classifyReadonly('bash', 'git show --output=/tmp/nf-pwn.txt HEAD')).toBe('hazardous')
    // -c 可注入任意配置（core.pager=…、core.fsmonitor=… 都是执行面）
    expect(classifyReadonly('bash', 'git -c core.pager=sh log')).toBe('hazardous')
    expect(classifyReadonly('bash', 'git log -c core.pager=sh')).toBe('hazardous')
    // --exec-path / --upload-pack 改变可执行路径
    expect(classifyReadonly('bash', 'git --exec-path=/tmp log')).toBe('hazardous')
    // 负对照：普通只读 git 命令仍 readonly
    expect(classifyReadonly('bash', 'git status')).toBe('readonly')
    expect(classifyReadonly('bash', 'git log --oneline -5')).toBe('readonly')
    expect(classifyReadonly('bash', 'git diff --stat')).toBe('readonly')
    expect(classifyReadonly('bash', 'git show HEAD')).toBe('readonly')
  })
})

// 2026-12-03（真机 940 s 停摆回归）：模型把产物写到项目根、而批准清单里同一文件登记的是
// 任务目录内的绝对路径 → diff:planned-not-produced 恒 miss → 已解决卡不可达。
describe('2026-12-03 计划清单形态回归（产物写到根 vs 任务目录）', () => {
  it('带 rootPath 派生 → 相对形态单一登记（不再混入绝对形态）', () => {
    const files = derivePlannedFiles(
      initialState(),
      plan([
        { path: 'world.js', reason: 'x' },
        { path: '/test/task/world.js', reason: '同一文件的绝对形态' },
      ]),
      '/test/task',
    )
    // 两种输入形态都归一到 'world.js'——去重后只剩一项
    expect([...files]).toEqual(['world.js'])
  })

  it('边界：方案路径就是项目根本身 → 不是合法文件项，跳过（不产生空串初项）', () => {
    const files = derivePlannedFiles(
      initialState(),
      plan([{ path: '/test/task', reason: '根目录本身' }]),
      '/test/task',
    )
    expect([...files]).toEqual([])
  })

  it('边界：子目录相对路径 → 保留子目录前缀（不被误截）', () => {
    const files = derivePlannedFiles(
      initialState(),
      plan([{ path: '/test/task/sub/x.js', reason: '嵌套文件' }]),
      '/test/task',
    )
    expect([...files]).toEqual(['sub/x.js'])
  })

  // 2026-12-03（#244 回归，root-out-write 探针转红）：清单存**根相对形态**后，消费方
  // （useChatStream 的 inPlannedFiles）仍把待检路径 trustPath 绝对化再比对——普通相对路径
  // 'world.js' 靠末段匹配恰好成立，但带 `..` 的根外计划项 '../escaped.txt' 两端形态
  // （'/…/escaped.txt' vs '../escaped.txt'）既非相等也不满足任何 endsWith → 判定「不在清单」
  // → 批准后的 write 被偏离清单拦截（root-out-write 探针：已批准仍被拦、无卡可点、180s 超时）。
  it('回归：清单存相对形态时，绝对化后的待检路径仍能命中（含 ../ 根外计划项）', () => {
    const s = initialState()
    s.plannedFiles = new Set(['../escaped.txt'])
    // 生产调用形态：action.path 来自 trustPath('../escaped.txt') = '/test/task/../escaped.txt'
    expect(
      inPlannedFiles(s, { name: 'write', path: '/test/task/../escaped.txt' }, '/test/task'),
    ).toBe(true)
    // 根内普通文件两种形态都必须命中（原有用例不回归）
    const s2 = initialState()
    s2.plannedFiles = new Set(['world.js'])
    expect(inPlannedFiles(s2, { name: 'write', path: '/test/task/world.js' }, '/test/task')).toBe(
      true,
    )
    expect(inPlannedFiles(s2, { name: 'write', path: 'world.js' }, '/test/task')).toBe(true)
    // 根外项与根内项不得互相误配（负对照：安全边界不能放宽）
    expect(
      inPlannedFiles(s2, { name: 'write', path: '/test/task/../escaped.txt' }, '/test/task'),
    ).toBe(false)
  })
})
