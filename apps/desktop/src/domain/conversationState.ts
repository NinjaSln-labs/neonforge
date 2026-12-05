// 领域层：会话状态机（Conversation BC 聚合根 Task——A0 §2/§3/§4/§5）
// 2026-08-16 意图确认重设计 S1（intent-confirmation-domain-design.md §3/§4/§6）：
// - 值对象：GoalProposal/PlanProposal/CompletionClaim/CompletionEvidence/ApprovalRequest/RejectReason/ActionAttribute（§3.2）
// - 状态：executionConfirmed → planConfirmed（确认的是方案）；achievementConfirmed → resolutionConfirmed（确认的是「解决」）
//         pending 枚举 execution/achievement → plan/resolution；新增 decisionContent（决策点内容快照）+ deniedApprovals（拒绝记忆）
// - 转换唯一入口：userDecided（不变量 1/8）/ approvalDecided（§3.4）；userConfirmed/userRejected 降为兼容壳（S3 移除）
// - 派生：deriveDecisionPoint（不变量 2/7）/ sessionGate×actionGate（不变量 3）/ verifyCompletion（不变量 4）/
//         decideProgressGuarantee（不变量 5）/ derivePlannedFiles（不变量 6）
// - 继承：单一 PENDING、plannedFiles 追加语义、producedFiles、lastToolFailed、shouldStopContinuation（classifyAction 兼容壳 S6 已移除）
// 纯逻辑无 React 依赖——L1 可测。依赖关系：tools.ts preApproval 消费 classifyReadonly/isLocalhostCommand（同源——缝隙 4）。
// S5：turnPolicy.ts 已移除（decideTurnPolicy/TurnPolicyInput 语义并入 decideProgressGuarantee——§6 S5 唯一推进判定器）。

// ============================================================================
// 值对象（设计 §3.2）
// ============================================================================

// 路径解析单源（renderer trustPath / main resolvePath 共用；纯字符串无 node 依赖）
import { resolveSandboxPath } from './sandboxPath.js'

/** 假设来源（ADR-014）——确认卡可追溯「用户确认过」与「模型自行假定」 */
export type AssumptionSource = 'model_inference' | 'user_choice' | 'clarification'

/** 一条提议假设（文本 + 来源） */
export interface Assumption {
  text: string
  source: AssumptionSource
}

/** 目标提议（模型产出） */
export interface GoalProposal {
  statement: string // 一句话目标（原【目标确认】文本）
  assumptions: Assumption[] // 模型的关键假设（用户从未确认过的细节——必须显式呈现）
}

/** 方案提议（模型产出——替代 parseExecutionPlan 的裸文件集合） */
export interface PlanProposal {
  summary: string // 一句话方案
  files: Array<{ path: string; reason: string }> // 文件清单（含理由——A0 §5 派生源）
  assumptions: Assumption[] // 方案假设（技术选型/行为细节——用户审阅点）
  verificationPlan: string[] // 验证计划（怎么证明做成了——「已解决」的证据承诺）
  /**
   * 2026-12-05 ADR-023（快速路径）/ P3b ADR-024：合并卡目标文本。
   * P3b 起对 intent='plan'（重任务）也必填——重任务不再有独立目标卡，目标随方案卡一并确认；
   * quick 轻任务同义（系统按授权自动确认）。
   */
  goal?: string
  /** ADR-023：模型的任务大小声明（quick=轻任务——能否自动确认由 canAutoConfirmPlan 决定，
   *  模型不能自我授权；缺省/plan=走方案确认卡（P3b 起为合并卡）。 */
  intent?: 'quick' | 'plan'
}

/** 可核验证据条目 */
export interface VerificationItem {
  command: string
  output?: string
  passed?: boolean
}

/** 完成证据（不足 = 声明不完整——不变量 4） */
export interface CompletionEvidence {
  verification: VerificationItem[] // 可核验证据（Aider lint 循环/Cline verified 方向）
  diffs: Array<{ path: string }> // diff 对账（用户原始目标 vs 声称完成）
  pendingQuestions: string[] // 模型自己不确定/需要用户判断的事项
}

/** 完成声明（模型产出） */
export interface CompletionClaim {
  summary: string
  evidence: CompletionEvidence
}

/** 授权请求（动作门控产出——DSH ApprovalRequest 同构） */
export interface ApprovalRequest {
  toolName: string
  subject: string // 要执行什么（命令/写哪个文件）
  reason: string // 为什么需要授权（verbatim）
  risk: 'low' | 'medium' | 'high'
}

/** 拒绝原因类型（§2 Decision 三型之一——modify=修改决策） */
export type RejectKind = 'direction' | 'scope' | 'complexity' | 'missing-info' | 'modify' | 'other'

/** 拒绝原因（用户决策的一部分——Cline denial reason / Deep Code 回灌方向；不变量 8 必填） */
export interface RejectReason {
  kind: RejectKind
  text?: string // 自由文本 / 修正内容（modify 时）
  target?: string // 针对的具体内容（方案第几条/哪个文件/哪个假设）
}

/** 动作属性种类（门控判定结果——与模型自评无关） */
export type ActionKind = 'readonly' | 'in-plan' | 'out-of-plan' | 'network-read' | 'hazardous'

/** 动作属性判定依据（审计） */
export type ActionBasis =
  'tool-type' | 'command-head' | 'command-chain' | 'git-subcommand' | 'plan-list'

/** 动作属性（门控判定结果——§3.2） */
export interface ActionAttribute {
  kind: ActionKind
  basis: ActionBasis
}

/** 决策点种类 */
export type DecisionKind = 'goal' | 'plan' | 'approval' | 'resolution' | 'system_clarify'

/** ADR-010 强制澄清卡内容（系统触发——不经模型；underlying 指向被循环阻塞的真实决策点） */
export interface SystemClarifyProposal {
  underlying: 'goal' | 'plan' | 'resolution'
  statement: string // 被阻塞决策点的摘要（目标 statement / 方案 summary / 完成声明 summary）
  /** 2026-12-01 全量审计 D-8：被包装的原始提议（强制卡出现前 pending 上的决策内容快照）。
   *  没有它，确认 underlying=plan 时 userDecided 拿不到 PlanProposal → 清单不派生
   *  （文档承诺「方案确认后写入边界由清单决定」，却给了一个空清单）。 */
  wrapped?: GoalProposal | PlanProposal | CompletionClaim
}

// ============================================================================
// 会话级单一 PENDING（A0 §3.2——所有卡统一「等用户决策」；来源只是卡类型）
// ============================================================================
export type PendingKind = 'none' | DecisionKind

/** 决策点内容快照（决策点呈现与审计的唯一来源——run4「确认了什么无法追溯」解法） */
export interface DecisionContent {
  kind: DecisionKind
  proposal?: GoalProposal | PlanProposal | CompletionClaim | SystemClarifyProposal // 结构化内容
  approval?: ApprovalRequest // 授权请求内容
  since: string // 决策点出现时间（诊断）
  /** S4 完成对账的系统代跑结果（command → ok/output）——解决卡证据渲染与审计快照（2026-11-24 审计） */
  verification?: Record<string, { ok: boolean; output?: string }>
  /** 系统不可代跑的命令清单（仅标注，不否决） */
  unverifiable?: string[]
}

// === Task 聚合状态（单一来源） ===
export interface ConversationState {
  goalConfirmed: boolean
  planConfirmed: boolean // 原 executionConfirmed——用户确认的是「方案」（与 PlanProposal 对应）
  resolutionConfirmed: boolean // 原 achievementConfirmed——用户确认的是「问题解决」（「达成」是模型声明）
  pending: PendingKind
  plannedFiles: Set<string> // A0 §5 宿主边界（追加语义——只由已确认的 PlanProposal.files 派生，不变量 6）
  producedFiles: Set<string> // write/edit 成功累积（进度数据）
  filesApproved: boolean // 本任务已批准过 approve-files（幂等——坑 95；设计 §3.1 清单外保留字段）
  lastToolFailed: boolean // 上一轮工具执行失败（坑 93 ②：策略引导 policy 不置）
  decisionContent?: DecisionContent // 当前待决策内容快照（决策点呈现与审计唯一来源）
  deniedApprovals: Array<{ toolName: string; subject: string }> // 拒绝记忆（§3.4 C6——同轮同类动作短封，S6 actionGate 消费；任务边界重置）
  rejectStreak: number // 同一决策点连续拒绝计数（§4.1 C8——上限 3 超限回退澄清/人工接管；随确认/新提议重置；S3 消费）
  lastRejectReason?: RejectReason | null // S7（A0 审校 P1-4）：最近一次拒绝的原因（诊断——decision.resolved 载荷；confirm/其他转换清除为 null——ADR-013 快照显式空值）
  pendingRepeatCount: number // ADR-010 T1：同 kind 决策点连续 pending_set 次数（换 kind/决策清零）
  unresolvedTextReplies: number // ADR-010 T2：pending 存在期间用户连续文本回复数（决策清零）
  /** 2026-12-05 ADR-023 快速路径：当前任务已确认的目标文本（新任务边界判定 + 合并卡展示） */
  confirmedGoalText: string
  /** 2026-12-05 ADR-023 快速路径：用户发送动作授予的一次性执行授权（模型不可写——
   *  只有应用层的真实用户消息会创建它；详情见 authorizeQuickTask 注释）。 */
  quickAuthorization?: QuickAuthorization
}

/** 快速路径授权（ADR-023）：由**用户发送动作**创建，模型只能声明 intent 不能创建/扩权。
 *  - instruction：用户原始指令（审计链起点）
 *  - policy：创建时的粒度档（standard/auto；cautious 不创建）
 *  - since：创建时间
 *  - rootPath：创建时项目根（可为空——从零开始首条消息发送时目录尚未创建；确认时 canAutoConfirmPlan 仍要求已知根）
 *  - autoConfirmed：一次性消耗标记（autoConfirmPlan 置真；后续快速任务需新授权） */
export interface QuickAuthorization {
  instruction: string
  policy: 'standard' | 'auto'
  since: string
  rootPath: string
  autoConfirmed: boolean
}

export const initialState = (): ConversationState => ({
  goalConfirmed: false,
  planConfirmed: false,
  resolutionConfirmed: false,
  pending: 'none',
  plannedFiles: new Set(),
  producedFiles: new Set(),
  filesApproved: false,
  lastToolFailed: false,
  deniedApprovals: [],
  rejectStreak: 0,
  pendingRepeatCount: 0,
  unresolvedTextReplies: 0,
  confirmedGoalText: '',
})

// ============================================================================
// 转换（唯一入口——所有状态变化必须经过这里；返回新实例，原状态不可变）
// 不变量 1：状态推进只能由用户决策发生；不变量 8：拒绝必须带原因（签名强制 + 运行时校验）
// ============================================================================

/** 用户决策（设计 §3.4——confirm/reject 二元；modify = reject(kind='modify')+修正内容 → 模型重提议，不单列分支） */
export function userDecided(
  s: ConversationState,
  point: DecisionKind,
  decision: { confirm: true } | { confirm: false; reason: RejectReason },
  rootPath?: string | null,
): ConversationState {
  if (!decision.confirm && !decision.reason) {
    throw new TypeError('拒绝决策必须携带 RejectReason（不变量 8）')
  }
  // ADR-010：system_clarify 是系统触发的包装决策点——确认/拒绝直接委派 underlying（真实决策点）
  if (point === 'system_clarify') {
    const dc = s.decisionContent
    const underlying =
      dc?.kind === 'system_clarify'
        ? (dc.proposal as SystemClarifyProposal | undefined)?.underlying
        : undefined
    if (!underlying) {
      throw new TypeError('system_clarify 决策缺少 underlying（快照缺失/损坏）')
    }
    // ADR-010：强制卡 = 升级梯度终点：点卡上「我要重新描述」是明确的新一轮协商——由调用方（强制卡按钮）
    // 经 resetRejectStreak 重置；pending 期间的打字拒绝仍走 C2 累积（A-024 循环形态，不重置）。
    // 2026-12-01 全量审计 D-8：被包装的原始提议随委派一并交给 underlying 分支——
    // 否则确认 underlying=plan 时 dc.kind 仍是 system_clarify，清单派生分支命中不了，
    // 用户确认了方案却得到空清单（sessionGate 随后拒绝所有 write/edit）。
    const wrapped =
      dc?.kind === 'system_clarify'
        ? (dc.proposal as SystemClarifyProposal | undefined)?.wrapped
        : undefined
    const delegated = wrapped
      ? { ...s, decisionContent: { kind: underlying, proposal: wrapped, since: dc!.since } }
      : s
    return userDecided(delegated, underlying, decision, rootPath)
  }
  const next: ConversationState = { ...s, pending: 'none', decisionContent: undefined }
  // ADR-010：任何用户决策都终结「无进展对话」状态——两类计数清零
  next.pendingRepeatCount = 0
  next.unresolvedTextReplies = 0
  if (decision.confirm) {
    next.lastRejectReason = null // S7（P1-4）：确认清除拒绝原因（诊断字段只保留最近一次拒绝；ADR-013 显式 null）
    next.rejectStreak = 0 // §4.1 C8：决策点确认 → 连续拒绝计数重置
    if (point === 'goal') {
      // P3b（ADR-024）：目标卡已退场——本分支仅旧快照/单测可达（兼容壳）。
      // 目标确认 = 任务边界（A0 §9 目标驱动原点；对齐 clearTrust 语义）——新任务清零进度/清单/达成/拒绝记忆
      next.goalConfirmed = true
      next.planConfirmed = false
      next.resolutionConfirmed = false
      next.plannedFiles = new Set()
      next.producedFiles = new Set()
      next.filesApproved = false
      next.lastToolFailed = false
      next.deniedApprovals = []
      // ADR-023：目标文本入状态（合并卡展示与「同任务修订 vs 新任务」判定）
      const dcGoal = s.decisionContent
      if (dcGoal?.kind === 'goal' && dcGoal.proposal) {
        next.confirmedGoalText = (dcGoal.proposal as GoalProposal).statement ?? ''
      }
      // ADR-023：任何人工卡片确认都作废快速授权（授权语义只属于用户发送动作那一次）
      next.quickAuthorization = undefined
    }
    if (point === 'plan') {
      // P3b（ADR-024）：合并单卡——一次确认同时置目标+方案确认位；任务边界只在 isNewTask 时清理
      // （同任务修订保留产物/信任/清单进度）。isNewTask 必须由转换前状态判定。
      const p = planProposalOf(s.decisionContent)
      if (p) {
        const isNewTask = planConfirmIsNewTask(s, p)
        return applyPlanConfirmation(s, p, rootPath, { isNewTask, clearQuick: true })
      }
      // fail-closed：无可确认方案的 plan pending（纯占位/损坏快照）——只解冻，不置确认位、不派生清单。
      // 旧实现无条件置 goalConfirmed+planConfirmed，空清单确认后 sessionGate 空清单门必然拦死所有 write。
    }
    if (point === 'resolution') {
      next.resolutionConfirmed = true
      // A-025（UAT-Sim 2026-09-07）：resolution = 任务边界——planConfirmed 必须重置，否则同会话
      // 下一任务的执行确认卡渲染条件 `!planConfirmed` 恒假 → 卡不渲染（真机实证 seq 848/851）
      next.planConfirmed = false
    }
  } else {
    const reason = decision.reason
    if (point === 'goal') {
      next.goalConfirmed = false
      // 2026-12-01 全量审计 D-6：拒绝换目标 = 回到目标澄清（ADR-006 裁定）——
      // 方案确认位必须一起清。原实现只清 goalConfirmed，留下
      // `goalConfirmed=false / planConfirmed=true` 的畸形态：sessionGate 先撞目标门，
      // 用户重申原目标（goal 确认）又会把 planConfirmed 清成 false（任务边界），
      // 于是「方案已确认」的事实实际上从未被使用，却在下一次 goal 确认前短暂压制
      // plan 决策点派生（规则 2 的 !planConfirmed）——该组合在任何合法路径下都不可达。
      next.planConfirmed = false
    }
    if (point === 'plan') {
      next.planConfirmed = false
      // P3b（ADR-024）：合并卡拒绝 = 回到方案澄清——目标确认位一并清（对齐 D-6 语义：
      // 不存在「目标已确认但方案被拒」的停靠态）。confirmedGoalText 保留：模型重提议后再确认
      // 仍判为同一任务（不误触任务边界、不重置信任/产物）。
      next.goalConfirmed = false
    }
    if (point === 'resolution') next.resolutionConfirmed = false
    // §4.1 C8：同一决策点连续拒绝计数（含 kind='modify'——修改=拒绝）——超限处理（AskToAct 澄清/人工接管）S3 消费
    next.rejectStreak = s.rejectStreak + 1
    // S7（A0 审校 P1-4）：拒绝原因入状态（诊断——decision.resolved 载荷由 deriveStateEvents 读取；事件层回填模型）
    next.lastRejectReason = reason
  }
  return next
}

// ============================================================================
// ADR-010：无进展对话检测（T1 同决策点重复 / T2 pending 期间文本回复）
// 行业对标：cline 连续错误上限（mistake-tracker）、gemini-cli loop detection、reasonix storm-breaker；
// 上限挂「无进展重复」而非总轮数。（T4 总回合软上限已于 2026-12-04 撤销——ADR-021：
// 回合数不是终止条件；工具链「做了但白做」的停滞由 agentLoop.detectChainStall 承担。）
// ============================================================================

/** T1：决策点置位计数——同 kind 连续 +1，换 kind 则重置为 1。
 *  调用契约：必须在 pending 变更**之前**调用（比较的是旧 pending）——renderer setPendingState 内先 note 后改 pending */
export function notePendingSet(s: ConversationState, kind: PendingKind): ConversationState {
  const sameAsLast = s.pending === kind
  return { ...s, pendingRepeatCount: sameAsLast ? s.pendingRepeatCount + 1 : 1 }
}

/** T2：pending 存在期间用户文本回复 +1（用户在试图用文字确认/回应——A-024 主动检测）；无 pending 清零 */
export function noteUserTextReply(s: ConversationState): ConversationState {
  return { ...s, unresolvedTextReplies: s.pending !== 'none' ? s.unresolvedTextReplies + 1 : 0 }
}

// ============================================================================
// ADR-023：快速路径（按任务大小分流执行——轻任务零确认卡直执行）
// 不变量 1 的落地方式：授权只能由**用户发送动作**创建（应用层调用 authorizeQuickTask），
// 模型只能声明 intent（「我认为这是轻任务」），无法写入/扩展本授权；自动确认的每一步都要
// 同时通过 canAutoConfirmPlan 的检查（有授权、档位允许、未消耗、根已知、文件全在根内）。
// 安全网：危险动作永远单独确认（dangerousAction.ts 单一判定）+ 执行条可见改动 + 一键撤销。
// ============================================================================

/** 用户发送动作授予的一次性执行授权（应用层唯一入口——模型工具路径不可达）。
 *  2026-12-05 修正：创建时不强制要求 rootPath——从零开始的首条消息发送时项目目录尚未创建
 *  （rootPath 在 onUserMessage 后才落定），若此处 fail-closed 则真实用户的第一条轻任务
 *  永远不会直执行。根校验后移到 canAutoConfirmPlan（确认时必须已知根，否则 no-root 拒绝）。 */
export function authorizeQuickTask(
  s: ConversationState,
  a: { instruction: string; policy: 'standard' | 'auto'; since: string; rootPath?: string },
): ConversationState {
  const instruction = a.instruction.trim()
  if (!instruction) return s // fail-closed：无指令不授权
  return {
    ...s,
    quickAuthorization: {
      instruction,
      policy: a.policy,
      since: a.since,
      rootPath: a.rootPath ?? '',
      autoConfirmed: false,
    },
  }
}

/** 作废当前授权（用户说「先给我方案」、卡片确认、任务边界切换时调用）。 */
export function clearQuickAuthorization(s: ConversationState): ConversationState {
  if (!s.quickAuthorization) return s
  return { ...s, quickAuthorization: undefined }
}

/** 自动确认前检查（纯函数——不变量 1/6 的机械防线）。
 *  reason ∈ no-auth(无授权) | cautious(谨慎档) | used(已消耗) | no-root(缺根) | empty(空清单) | root-out(根外文件) */
export function canAutoConfirmPlan(
  s: ConversationState,
  p: PlanProposal,
  opts: { rootPath?: string | null; policy: 'cautious' | 'standard' | 'auto' },
):
  | { ok: true }
  | { ok: false; reason: 'no-auth' | 'cautious' | 'used' | 'no-root' | 'empty' | 'root-out' } {
  const auth = s.quickAuthorization
  if (!auth) return { ok: false, reason: 'no-auth' }
  if (opts.policy === 'cautious') return { ok: false, reason: 'cautious' }
  if (auth.autoConfirmed) return { ok: false, reason: 'used' }
  const rootPath = opts.rootPath ?? auth.rootPath
  if (!rootPath) return { ok: false, reason: 'no-root' }
  const files = p.files ?? []
  if (files.length === 0) return { ok: false, reason: 'empty' }
  for (const f of files) {
    const raw = String(f?.path ?? '').trim()
    if (!raw) return { ok: false, reason: 'empty' }
    const abs = resolveSandboxPath(rootPath, raw)
    if (!isPathInsideRoot(abs, rootPath)) return { ok: false, reason: 'root-out' }
  }
  return { ok: true }
}

/** 新任务边界判定（ADR-023：原「目标确认=任务边界」迁移到「新任务方案确认」）。
 *  P3b（ADR-024）：人工方案卡与快速自动确认共用——任务身份 = 已确认目标文本。
 *  - 首任务（无任何已确认目标）→ 新任务
 *  - 上一任务已解决 → 新任务
 *  - 合并卡目标文本变化 → 新任务
 *  同任务修订（目标相同——含「修改方案→重提议→再确认」）→ false（不重置信任/产物/清单）。
 *  注意：goalConfirmed 不再参与判定——方案拒绝会清它，保留目标文本即可判出「同任务修订」。 */
export function planConfirmIsNewTask(s: ConversationState, p: PlanProposal): boolean {
  if (s.resolutionConfirmed) return true
  if (!s.goalConfirmed && !s.confirmedGoalText.trim()) return true
  if (p.goal && s.confirmedGoalText && p.goal.trim() !== s.confirmedGoalText) return true
  return false
}

/** 新任务边界清理（原 userDecided('goal', confirm) 的清理职责——ADR-023 迁移目标）。
 *  pending 保持调用方掌控（autoConfirmPlan 会一并置 none）。 */
export function beginNewTask(s: ConversationState): ConversationState {
  return {
    ...s,
    planConfirmed: false,
    resolutionConfirmed: false,
    plannedFiles: new Set(),
    producedFiles: new Set(),
    filesApproved: false,
    lastToolFailed: false,
    deniedApprovals: [],
  }
}

/** P3b（ADR-024）：从决策快照取方案提议——kind plan 直取；system_clarify 取 wrapped。
 *  合并卡确认与任务边界判定的唯一取数点（D-8：包装时原始提议在 wrapped 里）。 */
export function planProposalOf(dc?: DecisionContent): PlanProposal | undefined {
  if (!dc) return undefined
  if (dc.kind === 'plan') {
    const p = dc.proposal as PlanProposal | undefined
    return p && Array.isArray(p.files) ? p : undefined
  }
  if (dc.kind === 'system_clarify') {
    const w = (dc.proposal as SystemClarifyProposal | undefined)?.wrapped as
      PlanProposal | undefined
    return w && Array.isArray(w.files) ? w : undefined
  }
  return undefined
}

/** P3b（ADR-024）：方案确认的共享转换核心——人工卡确认与快速自动确认同一条路径。
 *  - isNewTask **在调用前**由 planConfirmIsNewTask 判定（转换后 planConfirmed 恒真，无法再判）
 *  - 新任务：beginNewTask 清理进度/清单/拒绝记忆；同任务修订：不清（只追加清单）
 *  - 一次性置双确认位 + 从方案派生清单（不变量 6 唯一来源）+ 目标文本入状态 */
export function applyPlanConfirmation(
  s: ConversationState,
  p: PlanProposal,
  rootPath: string | null | undefined,
  opts: { isNewTask: boolean; clearQuick: boolean },
): ConversationState {
  const base = opts.isNewTask ? beginNewTask(s) : s
  const next: ConversationState = {
    ...base,
    goalConfirmed: true,
    planConfirmed: true,
    resolutionConfirmed: false,
    pending: 'none',
    decisionContent: undefined,
    plannedFiles: derivePlannedFiles(base, p, rootPath),
    confirmedGoalText: p.goal?.trim() || s.confirmedGoalText,
    quickAuthorization: opts.clearQuick ? undefined : s.quickAuthorization,
  }
  next.pendingRepeatCount = 0
  next.unresolvedTextReplies = 0
  next.rejectStreak = 0
  next.lastRejectReason = null
  return next
}

/** 自动确认（只由应用层在 canAutoConfirmPlan 通过后调用；一次性——消耗授权）。
 *  P3b（ADR-024）：与人工确认共用 applyPlanConfirmation（任务边界/清单/目标文本语义同源）；
 *  差别只有授权标记 autoConfirmed（不可再用）——确认位、清单派生不设旁路。 */
export function autoConfirmPlan(
  s: ConversationState,
  p: PlanProposal,
  rootPath: string,
): ConversationState {
  const isNewTask = planConfirmIsNewTask(s, p)
  const next = applyPlanConfirmation(s, p, rootPath, { isNewTask, clearQuick: false })
  next.quickAuthorization = s.quickAuthorization
    ? { ...s.quickAuthorization, autoConfirmed: true }
    : undefined
  return next
}

/** 触发判定：loop-guard（软重定向——引导模型让用户点卡）/ forced-clarify（系统强制澄清卡）/ null */
export function detectUnproductiveDialogue(
  s: ConversationState,
): 'loop-guard' | 'forced-clarify' | null {
  // rejectStreak 纳入（C2 隐式拒绝循环——A-024 真机机制：用户文本→隐式 reject(direction)→模型重提议→循环，
  // 每轮 reject 都走 userDecided 会清零 T1/T2 计数，唯 rejectStreak 持续累积）
  // rejectStreak 走更低阈值（1/2）：C2 隐式拒绝后模型常不重新提交提议（A-026——口头称卡已弹出），
  // 每一次拒绝都应立即注入「重新提交提议」引导；连续 2 次拒绝 = 协商失败 → 强制澄清卡
  if (s.rejectStreak >= 2) return 'forced-clarify'
  if (s.rejectStreak >= 1) return 'loop-guard'
  const repeated = Math.max(s.pendingRepeatCount, s.unresolvedTextReplies)
  // 2026-12-04（用户裁定「长程任务不应该限制回合」）：删除 T4（turnCount>=40 → forced-clarify）——
  // 回合数不是产品终止条件。工具链推进不下去由 agentLoop 的 detectChainStall 承担（只看进展）。
  if (repeated >= 3) return 'forced-clarify'
  if (repeated >= 2) return 'loop-guard'
  return null
}

/**
 * 2026-12-01 全量审计 D-7：强制澄清卡只能包装**协商型**决策点（goal/plan/resolution）。
 *
 * 原实现（useChatEngine.ts）把当前 pending 直接断言成 `'goal' | 'plan' | 'resolution'`，
 * 唯一调用点的真实取值域里还包含 `'approval'`——于是授权等待期间走到 forced-clarify 时
 * 会写入 `underlying: 'approval'`：
 *   ① taskSnapshot 的 parseSystemClarify 只接受 goal/plan/resolution → 快照恢复被整体丢弃
 *      （用户丢掉了任务状态、已批准清单和确认位——跨重启最贵的一类损失）；
 *   ② 强制卡的「确认执行」委派到 approval 没有含义，而它旁边的语义是方向确认——
 *      把逐次授权当成方向确认正是 2026-11-24 审计明令禁止的「澄清卡代批授权」。
 *
 * 授权卡本身就是决策点（main 的授权门 + 卡片自身承载内容），不需要方向澄清；
 * 因此强制卡对 approval 一律按 goal 包装（与 pending='none' 同语义：先对齐方向再往下走）。
 *
 * 2026-12-04 修复（41 回合深度探针暴露）：**T4 深度上限触发时 pending 是 'none'，
 * 但 goal 与 plan 早已确认**。此时按 goal 包装的后果是：用户点「确认」→
 * handleGoalConfirmed → `setPlanConfirmed(false)`（换目标重确认 = 新任务边界）——
 * **已确认的执行方案被静默作废**，任务再也到不了已解决卡（41 回合探针实测：
 * forced_clarify underlying=goal 之后 planConfirmed 从 true 变回 false，随后完结声明
 * 被 sessionGate 挡下，最终「任务未到达并确认已解决卡」）。
 *
 * 语义修正：goal 与 plan 都已确认时，强制卡的确认应表示「继续执行已确认的方案」
 * ——按 **plan** 包装（确认委派到 onPlanConfirmed，不清目标、不重置清单）；
 * 否则维持原行为（按 goal 包装 = 先对齐方向）。resolution 已确认时（任务该结束了
 * 却还在循环）仍按 goal 包装——那是「方向重新确认」的真实语义。
 *
 * 导出供单测直接锁定（生产调用点只有一处）。
 */
export function forcedClarifyUnderlying(
  pending: PendingKind,
  _flags?: { planConfirmed?: boolean; resolutionConfirmed?: boolean },
): 'plan' | 'resolution' {
  if (pending === 'resolution') return 'resolution'
  // P3b（ADR-024）：目标卡退场——值域收为 plan/resolution。plan / approval / none / system_clarify /
  // 旧 goal 一律按 plan 包装：方案是「继续/调整执行」唯一有内容的门槛（T4 语义保留：确认不了方案
  // 方向就不该继续动手）。
  return 'plan'
}

/** 授权决策（设计 §3.4 approvalDecided——允许清 pending；拒绝 + reason 登记拒绝记忆） */
export function approvalDecided(
  s: ConversationState,
  request: ApprovalRequest,
  decision: { confirm: true } | { confirm: false; reason: RejectReason },
): ConversationState {
  if (!decision.confirm && !decision.reason) {
    throw new TypeError('拒绝决策必须携带 RejectReason（不变量 8）')
  }
  const next: ConversationState = { ...s, pending: 'none', decisionContent: undefined }
  if (!decision.confirm) {
    // 拒绝记忆（§3.4 C6——机制层防绕过：同轮同类动作 actionGate 直接 deny——S6 消费）
    next.deniedApprovals = [
      ...s.deniedApprovals,
      { toolName: request.toolName, subject: request.subject },
    ]
    // S7（P1-4）：授权拒绝原因同样入诊断字段
    next.lastRejectReason = decision.reason
  } else {
    next.lastRejectReason = null
  }
  return next
}

// 兼容壳（S3 由 userDecided 直连取代——renderer 现状消费；缺省拒绝原因仅兼容旧调用，新代码一律显式带原因）
export function userConfirmed(
  s: ConversationState,
  point: 'goal' | 'plan' | 'resolution' | 'system_clarify',
  rootPath?: string | null,
): ConversationState {
  return userDecided(s, point, { confirm: true }, rootPath)
}

export function userRejected(
  s: ConversationState,
  point: 'goal' | 'plan' | 'resolution' | 'system_clarify',
  reason: RejectReason,
): ConversationState {
  // A-006：reason 必传——不变量 8 真身（userDecided throw）不得被兼容壳缺省绕过
  return userDecided(s, point, { confirm: false, reason })
}

// 卡弹出 → 会话进入 PENDING（A0 §3.2 单一 PENDING——pending 只有一个；不变量 7）
export function setPending(
  s: ConversationState,
  kind: Exclude<PendingKind, 'none'>,
  content?: Omit<DecisionContent, 'kind'>,
): ConversationState {
  // 2026-12-01 全量审计 D-7：system_clarify 的 underlying 只允许协商型决策点——
  // 非法值写入会让快照恢复整份丢弃（taskSnapshot.parseSystemClarify）。在写入口就拒绝，
  // 而不是等到恢复时才静默丢状态。
  if (kind === 'system_clarify' && content) {
    const underlying = (content.proposal as SystemClarifyProposal | undefined)?.underlying
    // P3b（ADR-024）：goal 仅为旧快照兼容保留（新写入应只剩 plan/resolution）——写入口接受
    if (
      underlying !== undefined &&
      underlying !== 'goal' &&
      underlying !== 'plan' &&
      underlying !== 'resolution'
    ) {
      throw new TypeError(`system_clarify 的 underlying 只能是 goal/plan/resolution：${underlying}`)
    }
  }
  // §4.1 C8 计数语义（S1.1 审计裁定）：模型重提议（新 content）属**同一决策点延续**——不重置计数
  // （否则「连续拒绝 3 次上限」因每次重提议清零而永远不触发——协商保护失效）；
  // 「随新提议重置」按 C2 语义 = 用户新意图（pending 期间新自由文本 → reject(direction)+新 GoalProposal）
  // 是**新决策点**——由应用层经 goal 确认边界/新任务重置（S3 接线）；领域层只承载计数
  // ADR-010 T1：同 kind 连续置位计数（换 kind 重置为 1——notePendingSet 比较旧 pending）；
  // 计数只增不清（清零唯二入口：userDecided / noteUserTextReply 的 none 分支），避免重提议洗掉循环证据
  const noted = notePendingSet(s, kind)
  return { ...noted, pending: kind, decisionContent: content ? { kind, ...content } : undefined }
}

// approve-files 批准 → 计划清单追加（A0 §5 追加语义——不覆盖前批）+ 幂等标记（坑 95）
// 兼容壳（S3 起由「plan 确认携带 PlanProposal」取代；approve-files 批量授权路径保留）
export function approvalGranted(s: ConversationState, files: string[]): ConversationState {
  const planned = new Set(s.plannedFiles)
  files.forEach((f) => planned.add(f))
  return { ...s, plannedFiles: planned, filesApproved: true, pending: 'none' }
}

// 工具结果 → 进度数据 + 失败标记（缝隙 6：诊断上下文汇入状态）
export function applyToolResult(
  s: ConversationState,
  r: { name: string; ok: boolean; needApproval?: boolean; policy?: boolean; file?: string },
): ConversationState {
  const next = { ...s }
  if (r.ok) {
    next.lastToolFailed = false
    if ((r.name === 'write' || r.name === 'edit') && r.file) {
      const produced = new Set(s.producedFiles)
      produced.add(r.file)
      next.producedFiles = produced
    }
  } else if (!r.needApproval && !r.policy) {
    next.lastToolFailed = true // 坑 93 ②：策略引导（policy）≠ 执行失败
  }
  return next
}

// ============================================================================
// 派生（纯函数——所有机制从此读取，不再各自推断）
// ============================================================================

// —— 动作属性判定（设计 §3.3 classifyReadonly——粒度升级：bash 链递归/git 子命令/网络只读） ——

// 只读命令头白名单（继承 main isReadOnlyBash fail-closed 判定——列表唯一）
// #6 真机 2026-08-30（P2-5 授权疲劳）：补 ps/lsof 等诊断只读头——真机 `ps aux | grep …` 授权卡连弹
export const BASH_READONLY_HEADS: ReadonlySet<string> = new Set([
  'ls',
  'cat',
  'head',
  'tail',
  'grep',
  'wc',
  'pwd',
  'echo',
  'which',
  'find',
  'sed',
  'awk',
  'cd',
  'stat',
  'file',
  'du',
  'df',
  'sort',
  'uniq',
  'rg',
  'tree',
  'diff',
  'history',
  'ps',
  'lsof',
  'uname',
  'whoami',
  'hostname',
  'id',
  'date',
])

// 2026-08-22 #6 真机体验闭环（问题 4——P1 根因链）：危险命令的**只读形态**排除——
// 真机取证：`node -v 2>&1; echo ---npm---; npm -v 2>&1` 验证环境被 `;` 链递归误判 hazardous
// （node/npm 是危险词，但 -v/--version 查询只读）→ sessionGate 拦「方案未确认」→ 模型无法验证
// 环境 → 被迫进方案决策点 → 空方案卡（根因链源头）。段级判定：段首危险命令 + 只读参数形态 → 非危险
const BASH_DANGEROUS_READONLY_SHAPE =
  /^(?:sudo\s+)?(node|npm|pnpm|yarn|python|python3)\s+(-v|--version|-V|-h|--help)\b|^which\s+[a-zA-Z0-9._-]+$/

// 段首命令词是否为危险命令（链递归用——**段首**匹配，非任意子串：`echo ---npm---` 的 npm 是参数不判危险）
// 2026-11-29 P0 修复：原 `BASH_SEGMENT_DANGEROUS_HEAD` 黑名单不再参与判定——黑名单漏了
// sh/bash/make/docker/perl/xargs/tee 等，导致 `cd x && ./gradlew build` / `ls | sh` 被判只读并免授权执行。
// 改为白名单（`isReadonlySegmentHead`）：段首**不在**只读白名单即视为非只读——不依赖清单是否完整。
//
// 管道右端的过滤类消费者（输出通到它们不产生副作用；通到 sh/xargs/tee 则会产生）：
const BASH_PIPE_FILTER_HEADS: ReadonlySet<string> = new Set([
  'grep',
  'head',
  'tail',
  'wc',
  'sort',
  'uniq',
  'less',
  'more',
])

// git 只读子命令（Codex is_safe_git_command 方向）
const GIT_READONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'status',
  'log',
  'diff',
  'show',
  'branch',
  'ls-files',
  'remote',
])

// P0-02：危险参数形态（参数级判定——只读命令头不等于只读）。
// 背景：sed/find/awk/sort/rg/git 的写能力在参数里，仅看命令头会把 `sed -i`、`find -delete`
// 判成只读而免授权（fail-open）。以下命中任一即 hazardous。
function segmentTokens(seg: string): { head: string; args: string[] } {
  const tokens = seg.trim().split(/\s+/).filter(Boolean)
  if (tokens[0] === 'sudo') tokens.shift()
  return { head: tokens[0] ?? '', args: tokens.slice(1) }
}

function hasDangerousArgumentShape(seg: string): boolean {
  const { head, args } = segmentTokens(seg)
  const joined = args.join(' ')
  switch (head) {
    case 'sed': {
      // -i / --in-place / 组合短标志（-ni）/ BSD 备份后缀（-i.bak）；脚本内 w 写文件命令（地址/替换标志形态）
      const inPlace = args.some(
        (t) => /^--in-place(?:=.*)?$/.test(t) || /^-([a-zA-Z.]*)i([a-zA-Z.]*)$/.test(t),
      )
      // 2026-11-17 审查修复：`1w file`（地址）与 `s/a/b/w file`（替换标志）都写文件——
      // 原正则只认段首/分号后的裸 `w`，漏掉地址前缀与 `/` 分隔的脚本形态。
      const writesFile = /(?:^|;|\s|\/|['"])\s*(?:\d+(?:,\d*)?)?\s*w\s+\S+/.test(joined)
      // 2026-11-30 全量审计 P0-1：**e（execute）与 -f（脚本文件）未覆盖**——
      // 本机实测 `sed -n '1e touch /tmp/PWNED1' f` 创建了文件，而分类器判 readonly → bash 免授权执行。
      // `e` 命令（地址或替换标志形态）执行任意 shell；`-f/--file` 从不可控文件读命令；
      // `--debug` 亦会执行输入。三者一律 hazardous。
      const executes = /(?:^|;|\s|\/|['"])\s*(?:\d+(?:,\d*)?)?\s*e(?:\s|$|['"])/.test(joined)
      const scriptFlag = args.some(
        (t) => t === '-f' || /^--file(?:=.*)?$/.test(t) || t === '--debug',
      )
      return inPlace || writesFile || executes || scriptFlag
    }
    case 'find':
      // -exec/-execdir 执行命令；-delete 删除；-fprint/-fprint0/-fprintf/-fls 写文件；-ok/-okdir 执行
      return args.some((t) =>
        /^(-exec|-execdir|-delete|-fprint|-fprint0|-fprintf|-fls|-ok|-okdir)$/.test(t),
      )
    case 'awk': {
      // system() 执行命令；print/printf 重定向到文件或管道到命令
      const executes = /system\s*\(|\bprint(?:f)?\s*(?:>|\|)/.test(joined)
      // 2026-11-30 全量审计 P0-1：`-f/--file` 从不可控脚本文件读命令；`getline` 可读任意文件/执行。
      const scriptFlag = args.some(
        (t) => t === '-f' || /^--file(?:=.*)?$/.test(t) || /^-E$/.test(t),
      )
      const getline = /\bgetline\b/.test(joined)
      return executes || scriptFlag || getline
    }
    case 'sort':
      // --compress-program 执行外部程序（原只拦 -o/--output）
      return args.some(
        (t) =>
          t === '-o' || /^--output(?:=.*)?$/.test(t) || /^--compress-program(?:=|\s|$)/.test(t),
      )
    case 'rg':
      return args.some((t) => /^--pre(?:=.*)?$/.test(t)) // --pre 执行外部命令
    case 'git': {
      // 2026-11-30 全量审计 P0-1：**全局写/执行选项**未覆盖——
      // 本机实测 `git log --output=/tmp/PWNED3.txt` 写入了文件，而只读子命令清单直接放行。
      // 这些选项对任何子命令都有效，必须在子命令判定**之前**拦：
      //   --output=<file> / -O<file>   写文件（log/diff/show 均有）
      //   -c <k=v>                     注入配置（core.pager/core.fsmonitor/core.hooksPath 都是执行面）
      //   --exec-path=<dir>            改变 git 查找子命令/辅助程序的路径
      //   --upload-pack / --receive-pack  指定远端执行的程序
      //   --config-env / --open-files-in-pager  同上类
      const globalWrite = args.some(
        (t) =>
          /^-O/.test(t) ||
          /^--output(?:=|$)/.test(t) ||
          t === '-c' ||
          /^--config-env(?:=|$)/.test(t) ||
          /^--exec-path(?:=|$)/.test(t) ||
          /^--upload-pack(?:=|$)/.test(t) ||
          /^--receive-pack(?:=|$)/.test(t) ||
          /^--open-files-in-pager(?:=|$)/.test(t),
      )
      if (globalWrite) return true
      const sub = args[0] ?? ''
      if (sub === 'branch') {
        // 创建/删除/重命名/复制/强制移动/设置上游都写引用；只读 = 查询标志（无位置参数）
        const READONLY_FLAGS = new Set([
          '-a',
          '--all',
          '-r',
          '--remotes',
          '-v',
          '-vv',
          '--verbose',
          '--list',
          '--show-current',
          '--column',
          '--no-column',
          '--color',
          '--no-color',
          '--ignore-case',
        ])
        const READONLY_VALUE_FLAGS = new Set([
          '--contains',
          '--no-contains',
          '--merged',
          '--no-merged',
          '--points-at',
          '--sort',
          '--format',
        ])
        const rest = args.slice(1)
        for (let i = 0; i < rest.length; i += 1) {
          const t = rest[i]!
          if (READONLY_VALUE_FLAGS.has(t)) {
            i += 1 // 查询值参数（commit/object/format）——只读
            continue
          }
          if ([...READONLY_VALUE_FLAGS].some((f) => t.startsWith(f + '='))) continue
          if (t.startsWith('--color=') || t.startsWith('--format=')) continue
          if (READONLY_FLAGS.has(t)) continue
          return true // 未知标志/位置参数 = 创建/修改分支
        }
        return false
      }
      if (sub === 'remote') {
        // 仅列出/查询只读；add/remove/rename/set-url/prune/set-head 均为写
        const rest = args.slice(1).filter((t) => t !== '-v' && t !== '--verbose')
        if (rest.length === 0) return false
        return !(
          rest[0] === 'show' ||
          rest[0] === 'get-url' ||
          rest[0] === '-h' ||
          rest[0] === '--help'
        )
      }
      return false
    }
    default:
      return false
  }
}

/** 段首是否为只读命令（2026-11-29 P0 修复：白名单语义，替代原危险词黑名单）。
 * 只读头在 `BASH_READONLY_HEADS` 内，或命中只读参数形态（`node -v` / `which x`）。
 * `git` 单独放行到这里——其子命令（含链段里的 `git push`）由下方 `gitSubcommandIsReadonly` 递归校验，
 * 否则 `cat a; git push` 会因段首 `git` 不在 `BASH_READONLY_HEADS` 而不被检查（漏判）。 */
function isReadonlySegmentHead(seg: string): boolean {
  const { head } = segmentTokens(seg)
  if (!head) return false
  if (head === 'git') return true
  if (BASH_READONLY_HEADS.has(head)) return true
  return BASH_DANGEROUS_READONLY_SHAPE.test(seg)
}

/** git 子命令只读判定（与 `hasDangerousArgumentShape` 的 git 分支同源：
 * `git remote` 裸调用 = 列出（只读）；`git remote show/get-url/-h/--help` 只读；其余 remote 子命令写。 */
function gitSubcommandIsReadonly(rest: string[]): boolean {
  const sub = rest[0] ?? ''
  if (!GIT_READONLY_SUBCOMMANDS.has(sub)) return false
  return !hasDangerousArgumentShape(`git ${rest.join(' ')}`)
}

/** 动作只读判定（升级版——设计 §3.3）：readonly / network-read / hazardous（fail-closed） */
export function classifyReadonly(name: string, command?: string): ActionKind {
  if (name === 'write' || name === 'edit') return 'hazardous'
  if (name !== 'bash') return 'readonly' // read/search/LSP/check-capability → 工具类型只读
  const c = String(command ?? '').trim()
  if (!c) return 'hazardous' // 空命令 fail-closed（非只读）
  // 2026-11-17 审查修复：命令替换/换行/进程替换可执行任意命令——原链分割只认 [;&|]，
  // `ls\nrm`、`echo $(rm)`、反引号均会被误判只读并自动执行。统一 fail-closed。
  if (/[\n\r]|`|\$\(|<\(|>\(/.test(c)) return 'hazardous'
  // 网络只读（curl/wget GET/HEAD 无写副作用 → network-read；拍板 3：localhost 自动放行，外网 ask——S6 策略落地在 actionGate）
  // 2026-11-17 审查修复：快路径仅在**单一命令**时成立——链/管道/重定向必须落回下方段级判定；
  // 否则 `curl localhost; rm -rf` 会因头上 localhost 被整条判 network-read 自动放行。
  const withoutStderr = c.replace(/2>&1|2>>1|2>>?\/dev\/null/g, '')
  const hasShellComposition = /[;&|<>]/.test(withoutStderr)
  const netMatch = c.match(/^(curl|wget)\s+/)
  if (netMatch && !hasShellComposition) {
    const tool = netMatch[1]
    if (tool === 'wget') {
      // P0-02：wget 默认下载落盘 → hazardous；只有 --spider / 输出到 stdout 才是网络只读
      if (/(?:^|\s)(?:--help|-h|--version|-V)(?:\s|$)/.test(c)) return 'readonly'
      const stdoutOnly = /(?:^|\s)(?:--spider|-O-|-qO-|--output-document=-)(?:\s|$)/.test(c)
      return stdoutOnly ? 'network-read' : 'hazardous'
    }
    const method = c.match(/-X\s+(GET|HEAD)\b|--request\s+(GET|HEAD)\b/)
    // 写副作用标志（S6 复审补全——curl -o/-O/-T/-a/-C/-J 与 wget -O 大小写敏感漏网→localhost 自动放行下成洞）：
    // -o/--output 输出文件；-O/--remote-name/-J 落盘 CWD；-T/--upload-file 上传（写远端）；-a/--append 追加；-C/--continue-at 续传
    // #6 真机 2026-08-30（P2-5）：`-o /dev/null` 例外——健康检查惯用法（不落盘），不计写副作用
    const hasBodyFlag =
      /-d\b|--data\b|--data-raw\b|-F\b|--form\b|-X\s+(POST|PUT|PATCH|DELETE)\b|-o(?!\s*\/dev\/null\b)|--output(?!\s*\/dev\/null\b)|--output-document\b|--remote-name\b|-J\b|-T\b|--upload-file\b|-a\b|--append\b|-C\b|--continue-at\b|-O\b|-K\b|--config\b|--cookie-jar\b|--trace(?:-ascii)?\b|--hsts\b/.test(
        c,
      ) // -O 大写（wget -O file——大小写敏感补全）；-K/--config/--cookie-jar/--trace/--hsts 均为写副作用
    if (!hasBodyFlag && (!method || method[1] === 'GET' || method[1] === 'HEAD'))
      return 'network-read'
    return 'hazardous'
  }
  // 重定向到文件 → 写副作用（2026-08-22 问题 4：排除 stderr 重定向 `2>&1`/`2>>1`——不写文件）
  // A-020（S5 真机）：stderr 丢弃 `2>/dev/null`/`2>>/dev/null` 同为不落盘——一并排除
  //（真机实证：`head -20 README.md 2>/dev/null` 被判 hazardous → 兜底强置空方案卡冻结工具——P1 ①）
  const stripped = c.replace(/2>&1|2>>1|2>>?\/dev\/null/g, '')
  if (/>\s*[^|]*$/m.test(stripped)) return 'hazardous'
  // 链递归：& / ; / | 分隔的每一段——段首为危险命令且非只读形态 → hazardous
  // 2026-08-22 问题 4：段级只读形态排除（node -v / npm --version / which node 查询 → 非危险）；
  // 段首匹配（echo ---npm--- 的 npm 是参数——不误伤）；
  // 链分隔：`2>&1` 中的 `&` 是 stderr 重定向不是链分隔——先保护再分割（原 `[;&|]` 把 2>&1 误拆成 2> 和 1）
  // 2026-11-29 P0 修复：**同时**记录每段的链操作符（前一段到本段的分隔符），管道段要单独判下游消费者。
  const protectedCmd = c.replace(/2>&1|2>>1|2>>?\/dev\/null/g, '§§§') // 保护 stderr 重定向（§ 非链分隔符）
  const segmentItems: Array<{ seg: string; link: string }> = []
  {
    const re = /([;&|]+)/g
    let last = 0
    let link = ''
    let m: RegExpExecArray | null
    while ((m = re.exec(protectedCmd)) !== null) {
      // 连续分隔符（如 `&&`）整体作为本段的 link
      const text = protectedCmd.slice(last, m.index)
      segmentItems.push({ seg: text, link })
      link = m[1]!
      last = m.index + m[0].length
    }
    segmentItems.push({ seg: protectedCmd.slice(last), link })
  }
  const segments = segmentItems.map((it) => it.seg.trim().replace(/§§§/g, '2>&1'))
  // P0-02：参数级危险形态——链中任一段命中即 hazardous（如 `ls && sed -i ...`）。
  // awk 引号内的 `print | "cmd"` 会被链分割误拆，先对整条命令做一次保守判定。
  if (/\bawk\b.*(?:system\s*\(|\bprint(?:f)?\s*\|)/.test(c)) return 'hazardous'
  if (segments.some((seg) => hasDangerousArgumentShape(seg))) return 'hazardous'
  // 2026-11-29 P0 修复（fail-closed）：**每一段**的段首都必须在只读白名单内才算只读。
  // 原实现只查首段头（`BASH_READONLY_HEADS.has(segments[0] 的头)`）+ 有限危险词黑名单，
  // 导致 `cd x && ./gradlew build`、`ls; make evil`、`ls; ./evil.sh` 被整体判只读并免授权执行。
  // git 段递归校验子命令（`cat a; git push` 不能因段首 git 被跳过）。
  for (const seg of segments) {
    if (!seg) continue // 空段（如末尾分隔符）
    if (!isReadonlySegmentHead(seg)) return 'hazardous'
    const { head, args } = segmentTokens(seg)
    if (head === 'git' && !gitSubcommandIsReadonly(args)) return 'hazardous'
  }
  // 管道下游：`ls | sh` / `cat x | xargs rm` / `echo y | tee f` 会产生副作用——右端只允许过滤类消费者。
  // 本段 `link` 是它**前面**的分隔符；`||` 链不在此列（两端都已被上面的段首白名单校验）。
  for (let i = 0; i < segmentItems.length; i += 1) {
    const item = segmentItems[i]!
    if (item.link === '|' && item.seg.trim()) {
      const { head } = segmentTokens(item.seg)
      if (!BASH_PIPE_FILTER_HEADS.has(head)) return 'hazardous'
    }
  }
  return 'readonly'
}

// S6（§8.1 A + 拍板 3）：classifyAction 兼容壳移除——由 classifyReadonly + isSideEffectAction 直连取代。
// network-read 语义升级：localhost 自动放行（非 side-effect）/ 外网 ask（side-effect——安全默认）。
// 判定统一领域层（坑 97——renderer 6 处 + main preApproval 全部同源消费）。

/** localhost 判定（拍板 3 单源——actionGate 与 isSideEffectAction 共享；S6 复审：**host 精确匹配**——
 * 防子串误报（127.0.0.1.attacker.com / localhost.evil.io 不得自动放行）——只认协议头后的 host 为
 * localhost/127.0.0.1/::1（可带端口） */
export function isLocalhostCommand(command: string): boolean {
  // 匹配 http(s):// 或裸 host 开头的 localhost/127.0.0.1/[::1]（host 段结束于 / : 空白——精确边界）
  return /(?:^|\s)(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$|\s)/.test(
    command,
  )
}

/** 动作是否构成「需用户决策的副作用」（S6 同源判定——renderer 确认卡/拦截 + main 授权流）：
 * readonly → 非（自动放行）；network-read localhost → 非（拍板 3 自动放行）；
 * network-read 外网 → 是（外网 GET ask——安全默认）；write/edit/hazardous → 是（恒——fail-closed） */
export function isSideEffectAction(name: string, command?: string): boolean {
  const kind = classifyReadonly(name, command)
  if (kind === 'readonly') return false
  if (kind === 'network-read') return !isLocalhostCommand(String(command ?? ''))
  return true
}

export interface ExecAction {
  name: string
  command?: string
  path?: string
}

/** 动作是否需授权（S1 判定：out-of-plan/hazardous 需授权——S6 actionGate 策略联动） */
export function actionNeedsApproval(a: ActionAttribute): boolean {
  return a.kind === 'out-of-plan' || a.kind === 'hazardous'
}

// —— 门控（双维正交——不变量 3：SessionGate 优先于 ActionGate） ——

/** 会话状态门（冻结 + 确认点前置——继承 canExecute 前半） */
export function sessionGate(
  s: ConversationState,
  action: ExecAction,
  rootPath?: string,
): { ok: boolean; reason: string } {
  if (s.pending !== 'none') {
    return { ok: false, reason: `会话等待用户决策（${s.pending}）——此动作无效` }
  }
  const kind = classifyReadonly(action.name, action.command)
  if (kind === 'readonly' || kind === 'network-read') return { ok: true, reason: '' }
  // 副作用（hazardous/write/edit）：确认点前置
  // #8（拦截引导优化）：拒绝回填给出**下一步明确动作**（对齐 sysPrompt ⑬⑭ 提议格式契约——
  // 模型被拦后按引导重提议，而非盲目重试）
  // P3b（ADR-024）：目标门退场——方案确认同时置双确认位；唯一前置 = 方案已确认（合并单卡）
  if (!s.planConfirmed) {
    return {
      ok: false,
      reason:
        '方案未确认——先调用 propose_plan 提交方案（goal 一句话目标+summary+文件清单及理由）等用户确认（确认后工具才放行）',
    }
  }
  // A0 §3.5：方案已确认 → 按计划清单判定（write/edit 新建/清单外 → 拒绝）
  // 2026-11-24 审计修复：原实现「清单为空 → 无文件边界」允许确认空方案后任意写——
  // 与设计「方案确认后写入必须在清单内」不符。空清单 = 没有可执行的文件计划，write/edit 一律拒绝，
  // 模型需重新 propose_plan 列出文件（bash 等非文件动作不受此条约束）。
  if ((action.name === 'write' || action.name === 'edit') && s.plannedFiles.size === 0) {
    return {
      ok: false,
      reason: '批准方案清单为空——先重新 propose_plan 列出要写的文件，用户确认后再动手',
    }
  }
  if ((action.name === 'write' || action.name === 'edit') && !inPlannedFiles(s, action, rootPath)) {
    const approved = [...s.plannedFiles].map((p) => p.split('/').pop()).join('、')
    return {
      ok: false,
      reason: `不在批准清单（已批准：${approved || '无'}）——改写清单内文件或再次调 approve-files 补充`,
    }
  }
  return { ok: true, reason: '' }
}

// P1-08：路径规范化（比较用）——统一分隔符、去 ./ 与前导尾斜杠、折叠重复分隔符
export function normalizeComparePath(p: unknown): string {
  const raw = String(p ?? '')
    .trim()
    .replace(/\\/g, '/')
  if (!raw) return ''
  const absolute = raw.startsWith('/')
  const segments: string[] = []
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (segments.length > 0 && segments[segments.length - 1] !== '..') segments.pop()
      else if (!absolute) segments.push('..')
      continue
    }
    segments.push(part)
  }
  return (absolute ? '/' : '') + segments.join('/')
}

// 清单匹配判定（Q5 单源——S3 统一：renderer 引用本函数，消除双实现；相对/绝对/目录尾斜杠兼容）
export function isPathInsideRoot(path: string, rootPath: string): boolean {
  const p = normalizeComparePath(path)
  const r = normalizeComparePath(rootPath)
  if (!p || !r || !p.startsWith('/')) return false
  return p === r || p.startsWith(r + '/')
}

/**
 * 清单匹配判定（Q5 单源——S3 统一：renderer 引用本函数，消除双实现；相对/绝对/目录尾斜杠兼容）
 *
 * 2026-12-03（#244 回归修复）：清单登记形态统一为「根相对」后（derivePlannedFiles 归一 +
 * approve-files 不再 trustPath 绝对化），匹配侧必须把两端拉回同一形态再比：
 * 待检路径来自 renderer 的 trustPath（绝对形态，如 `/test/task/../escaped.txt`），
 * 清单项是根相对（如 `../escaped.txt`）。普通相对项（`world.js`）靠末段匹配恰好成立，
 * 但带 `..` 的根外项（`../escaped.txt`）两端既不相等也不满足任何 endsWith →
 * 已批准的根外 write 被「不在批准清单」拦截（root-out-write 探针 180s 超时）。
 *
 * 修法：传入 rootPath 时，把两端都归成**根相对形态**（`toRootRelative`），再走原有
 * 相等/末段匹配。根内绝对 → 根相对；根外绝对保留 `..` 前缀（如 `/test/escaped.txt` → `../escaped.txt`），
 * 与登记侧形态完全一致。不传 rootPath 时保持原行为（纯逻辑单测/历史调用方不受影响）。
 */
export function inPlannedFiles(
  s: ConversationState,
  action: ExecAction,
  rootPath?: string,
): boolean {
  /** 绝对路径 → 根相对形态（含 `..` 前缀）；相对形态原样归一。 */
  const toRootRelative = (raw: unknown): string => {
    const f = normalizeComparePath(raw)
    if (!f || !rootPath) return f
    const r = normalizeComparePath(rootPath)
    if (!r) return f
    // 相对形态（含 `../x`）没有基准，原样比较——它与登记侧同为根相对，天然同形态。
    if (!f.startsWith('/')) return f
    if (f === r) return ''
    // 根内绝对 → 根相对（与登记侧一致）
    if (f.startsWith(r + '/')) return f.slice(r.length + 1)
    // 根外：算从根到目标的相对段（向上 `..` 的个数 + 目标段）
    const rootSegs = r.split('/').filter(Boolean)
    const fileSegs = f.split('/').filter(Boolean)
    let common = 0
    while (
      common < rootSegs.length &&
      common < fileSegs.length &&
      rootSegs[common] === fileSegs[common]
    ) {
      common++
    }
    const ups = rootSegs.length - common
    const rest = fileSegs.slice(common).join('/')
    return (ups > 0 ? '../'.repeat(ups) : '') + rest
  }
  const p = toRootRelative(action.path)
  if (!p) return false
  return [...s.plannedFiles].some((raw) => {
    const f = toRootRelative(raw)
    return f === p || f.endsWith('/' + p) || p.endsWith('/' + f)
  })
}

export interface ActionGatePolicy {
  /** 高危动作策略（S6 配置化——默认 ask；deny 为机制拦截） */
  hazardous?: 'ask' | 'deny'
  /** 网络只读策略（拍板 3：localhost 自动放行，外网 ask——S1 落地） */
  networkRead?: { allowLocalhost: boolean }
}

export interface ActionGateResult {
  verdict: 'allow' | 'ask' | 'deny'
  attribute: ActionAttribute
  risk: 'low' | 'medium' | 'high'
}

/** 动作属性门（属性判定 + 放行/询问/拦截——不变量 3 的第二维）
 *
 * 2026-12-01 全量审计 D-4：**生产没有 policy 生产者**——`useChatStream` 调用 `canExecute`
 * 时不传 policy，`hazardous` 因此恒为默认的 `'ask'`，`actionGate` 永不返回 `deny`。
 * 现行语义是「属性判定复用器」：
 *   · `allow` 只读 / 清单内写入 → 直接放行；
 *   · `ask` → `canExecute` 放行给执行层，由 main 的 needApproval 授权卡消费（真实「询问」）；
 *   · `deny` → 仅在显式传入 policy（如 `{ hazardous: 'deny' }`）时出现——供将来的策略来源
 *     （设置页「高危一律拒绝」之类）接线，今天没有 UI 生产者。
 * spec 的「以动作属性决定放行/询问/拦截」在此意义上成立：询问 = 授权卡，拦截 = policy deny。
 * 若将来补策略来源，唯一接线点是 `useChatStream` 的 `canExecute(..., policy)`。 */
export function actionGate(
  action: ExecAction,
  inPlanned: boolean,
  policy?: ActionGatePolicy,
): ActionGateResult {
  const kind = classifyReadonly(action.name, action.command)
  if (kind === 'readonly') {
    return { verdict: 'allow', attribute: { kind: 'readonly', basis: 'tool-type' }, risk: 'low' }
  }
  if (kind === 'network-read') {
    // 拍板 3：curl 对 localhost 自动放行，外网 GET ask（isLocalhostCommand 单源——isSideEffectAction 共享）
    const cmd = String(action.command ?? '')
    const localhost = isLocalhostCommand(cmd)
    const allowLocal = policy?.networkRead?.allowLocalhost ?? true
    if (allowLocal && localhost) {
      return {
        verdict: 'allow',
        attribute: { kind: 'network-read', basis: 'command-head' },
        risk: 'low',
      }
    }
    return {
      verdict: 'ask',
      attribute: { kind: 'network-read', basis: 'command-head' },
      risk: 'medium',
    }
  }
  if (action.name === 'write' || action.name === 'edit') {
    if (inPlanned) {
      return { verdict: 'allow', attribute: { kind: 'in-plan', basis: 'plan-list' }, risk: 'low' }
    }
    return {
      verdict: 'ask',
      attribute: { kind: 'out-of-plan', basis: 'plan-list' },
      risk: 'medium',
    }
  }
  // hazardous（bash 写/未知）
  const hazardous = policy?.hazardous ?? 'ask'
  return {
    verdict: hazardous,
    attribute: { kind: 'hazardous', basis: 'command-chain' },
    risk: 'high',
  }
}

/** 唯一门控入口（不变量 3：SessionGate 优先，通过后 ActionGate）
 * 注意：ask 不在此拒绝——授权卡机制在执行层（main 返回 needApproval——现状授权闭环）；
 * actionGate 的 ask/deny 全量接线在 S6（只读自动/越界 ask/高危 deny 进执行流）。S1 只拦 deny（策略级拦截）。
 * ADR-016：`deniedBy` 为结构化拒绝来源——`session-gate`（冻结/确认点/清单边界）、
 * `rejection-memory`（拒绝记忆短封）、`action-gate`（策略 deny）；后两者带动作属性/风险，
 * 供应用层发送 `gate.denied` 领域事件（ask 不产生该事件）。 */
export interface ExecuteGateResult {
  ok: boolean
  reason: string
  deniedBy?: 'session-gate' | 'rejection-memory' | 'action-gate'
  attribute?: ActionAttribute
  risk?: 'low' | 'medium' | 'high'
}

// ── 拒绝记忆匹配（2026-11-29 审计修复 P1-3-3）──
//
// 缺陷：subject 用 `command ?? path` 推导。renderer 恒传 `command: ''`（文件类动作没有命令，
// 但字段总在），空串不是 nullish → 永远压过 path → 拒绝记忆对 write/edit **完全失效**：
// 用户拒绝了某个文件，模型重试同一文件仍会重新弹卡。规格（execution-trust §授权与信任阶梯）
// 要求「记住该工具与动作对象」，即按**动作对象**匹配，与调用方怎么拼参数无关。

/** 一次动作可能被指向的全部对象（命令 / 路径），按调用形态归一化。
 *  write/edit 取 path；bash 取 command。两者都给时都算——
 *  宁可多匹配（短封偏严）也不要漏匹配（用户明确的拒绝被绕过）。 */
export function actionSubjects(action: ExecAction): string[] {
  const out: string[] = []
  const cmd = typeof action.command === 'string' ? action.command.trim() : ''
  if (cmd) out.push(cmd)
  const rawPath = action.path ?? (action as { filePath?: unknown }).filePath
  if (typeof rawPath === 'string' && rawPath.trim()) {
    const p = normalizeComparePath(rawPath)
    if (p) out.push(p)
  }
  return out
}

/** 一条拒绝记录是否命中某个动作对象。
 *  bash：同命令，或同命令头（「rm 类」短封——拒绝 `rm -rf x` 后 `rm -f y` 也封）。
 *  文件：归一化后全等（path 已被 normalizeComparePath 处理，忽略 ./ 与尾斜杠差异）。 */
function matchesDenied(deniedSubject: string, subject: string): boolean {
  if (deniedSubject === subject) return true
  const deniedNorm = normalizeComparePath(deniedSubject)
  if (deniedNorm && deniedNorm === subject) return true
  // 命令头匹配：仅当被拒对象形似命令（有空白分隔），且本对象以同一命令头起首
  const head = deniedSubject.split(/\s+/)[0] ?? ''
  return deniedSubject.includes(' ') && head.length > 0 && subject.startsWith(head + ' ')
}

export function canExecute(
  s: ConversationState,
  action: ExecAction,
  inPlanned: boolean,
  policy?: ActionGatePolicy,
  rootPath?: string,
): ExecuteGateResult {
  const gate = sessionGate(s, action, rootPath)
  if (!gate.ok) return { ...gate, deniedBy: 'session-gate' }
  // 2026-11-24 审计：清单为空不再等同于「无文件边界」——sessionGate 已拒绝空清单方案下的 write/edit；
  // 这里保持 inPlanned 原样（空清单时唯一能到达的非文件动作不受影响）。
  const effectiveInPlanned = inPlanned
  // 先算动作属性（纯函数）——拒绝记忆/策略 deny 的事件载荷复用同一判定（不重复 classify）
  const verdict = actionGate(action, effectiveInPlanned, policy)
  // S7（A0 审校 P1-2 接线——§3.4 C6 短封）：拒绝记忆——同任务内被拒绝的同类动作直接 deny
  // （「不要绕过」机制层落地——拒绝的 toolName+命令类匹配；任务边界重置（goal 确认清 deniedApprovals））
  const subjects = actionSubjects(action)
  const denied = s.deniedApprovals.some(
    (d) =>
      d.toolName === action.name &&
      (!d.subject || subjects.some((x) => matchesDenied(d.subject, x))),
  )
  if (denied)
    return {
      ok: false,
      reason: '动作已被你拒绝（拒绝记忆——同轮同类短封）',
      deniedBy: 'rejection-memory',
      attribute: verdict.attribute,
      risk: verdict.risk,
    }
  if (verdict.verdict === 'deny')
    return {
      ok: false,
      reason: `动作被策略拦截（${verdict.attribute.kind}）`,
      deniedBy: 'action-gate',
      attribute: verdict.attribute,
      risk: verdict.risk,
    }
  return { ok: true, reason: '' }
}

// —— 决策点派生（触发权重构——不变量 2：决策点 = 确定性纯函数；不变量 7：单值返回） ——

export interface DecisionProposals {
  goal?: GoalProposal
  plan?: PlanProposal
  completion?: CompletionClaim
}

/**
 * 决策点派生（设计 §3.3）：状态 × 提议 × 待执行动作 × 用户主动请求 → 唯一决策点
 * 规则（顺序命中）：plan → approval → resolution；userRequested（goalFallback 语义——用户无提议时主动发起确认）
 * P3b（ADR-024）：goal 决策点已退场（目标折入方案卡）——规则 1 删除；goal 提议字段仅为旧快照兼容保留。
 */
export function deriveDecisionPoint(
  state: ConversationState,
  proposals: DecisionProposals = {},
  pendingActions: ActionAttribute[] = [],
  userRequested?: DecisionKind,
): PendingKind | 'none' {
  // 1. 方案提议存在（或用户主动请求方案确认）&& 方案未确认 → plan
  //    合并单卡：不再要求 goalConfirmed 前置（首任务首次方案卡即可派生）。
  if (!state.planConfirmed && (proposals.plan !== undefined || userRequested === 'plan'))
    return 'plan'
  // 2. 方案已确认 && 存在需授权动作 → approval（不变量 3 同源：动作属性判定）
  if (state.planConfirmed && pendingActions.some(actionNeedsApproval)) return 'approval'
  // 3. 完成声明存在（含证据——不变量 4：无证据不进入对账）&& 未确认解决 → resolution
  if (!state.resolutionConfirmed && proposals.completion !== undefined) {
    if (completionEvidenceComplete(proposals.completion.evidence)) return 'resolution'
    return 'none' // 证据不足 → 不进入对账（引导由 S4 回填）
  }
  // 4. 用户主动请求（goalFallback 兜底——其余决策点）
  // 已确认的一次性决策点不再触发（plan/resolution 确认后，滞后的 UI 信号不得重开决策点——
  // 2026-11-23 真机 repro：write 成功后 UI 卡片状态未回填，sideEffectPendingUi 仍为真 →
  // 事件层把信号翻译成 userRequested=plan → 本规则绕过规则 1 的 !planConfirmed 门，
  // 置 pending=plan 而方案卡渲染条件仍要求 !planConfirmed → 无卡可点、模型停等死锁）
  if (userRequested && userRequested !== 'approval') {
    if (userRequested === 'goal') return 'none' // P3b：goal 决策点退场（旧信号不重开）
    if (userRequested === 'plan' && state.planConfirmed) return 'none'
    if (userRequested === 'resolution' && state.resolutionConfirmed) return 'none'
    return userRequested
  }
  return 'none'
}

// —— 完成对账（不变量 4：无证据不进入对账——verifyCompletion 纯逻辑部分 + V1a/V1b 系统核验 S2 扩展） ——

/** 验证命令是否系统可代跑：只读命令；网络只读仅限 localhost（P0-05——外网证据不自动代跑）。
 * 单源导出，main 侧 verification.ts 直接复用（避免两份判定漂移）。 */
export function isSystemVerifiable(command: string): boolean {
  const kind = classifyReadonly('bash', command)
  if (kind === 'readonly') return true
  return kind === 'network-read' && isLocalhostCommand(command)
}

/** 证据可核验性（不变量 4 单源——completionEvidenceComplete 与 verifyCompletion.ok 共用）：
 * verification 非空 + **至少一条**系统可代跑（`isSystemVerifiable`）。
 * ADR-011：unverifiable 仅标注，不单独否决；零条可代跑 → false。
 * ADR-008：pendingQuestions 不计入（遗留问题=知情项，非证据缺失）。 */
export function evidenceVerifiable(evidence: CompletionEvidence): boolean {
  if (evidence.verification.length === 0) return false
  // 2026-11-24 审计：passed=false 的证据不构成「可对账证据」——与 verifyCompletion（先记 missing）
  // 对齐，避免全失败声明仍经 deriveDecisionPoint 进入 resolution 决策点（双判定器分叉）。
  return evidence.verification.some(
    (item) => item.passed !== false && isSystemVerifiable(item.command),
  )
}

/** V1a：claim.output ↔ 代跑 stdout 对齐（ADR-011）——去空白后双向包含；空串不对齐 */
function outputAligns(claimed: string | undefined, actual: string | undefined): boolean {
  if (claimed == null || actual == null) return false
  const a = claimed.replace(/\s+/g, '').trim()
  const b = actual.replace(/\s+/g, '').trim()
  if (!a || !b) return false
  return a.includes(b) || b.includes(a)
}

/** 证据完整性判定（兼容壳——语义 = evidenceVerifiable；S4 接线时可由 verifyCompletion 直连取代） */
export function completionEvidenceComplete(evidence: CompletionEvidence): boolean {
  return evidenceVerifiable(evidence)
}

/** 系统核验数据（S2 V1a/V1b——verifyCompletion 第二参数；由 main 进程在 S4 接线时提供）
 * 领域层只消费「系统已核验」的同步快照（V1a 代跑执行在 main 侧——领域层保持纯逻辑 L1 可测） */
export interface SystemVerifier {
  /** V1a：只读验证命令的系统代跑结果（command → 复核 ok 与否；缺省 = 系统未核验——按模型自报 passed 计） */
  verificationResults: Record<string, { ok: boolean; output?: string }>
  /** V1b：diff 对账系统派生——从 plannedFiles/producedFiles 派生比对（非模型自述） */
  deriveDiffs(planned: Set<string>, produced: Set<string>): Array<{ path: string }>
  plannedFiles: Set<string>
  producedFiles: Set<string>
  /** V1b+：main 侧文件存在性事实（计划清单中实际存在的路径——bash 等非 write/edit 途径产出的文件
   * 也计入「已产出」；2026-11-24 真机：模型用 bash 创建/修改计划内文件后 diff 恒 missing → 已解决卡不可达）。 */
  existingFiles?: ReadonlySet<string>
}

/**
 * 完成声明核验（设计 §3.3 / ADR-011）：
 * ok = missing 空且至少一条可代跑（hasSystemEvidence）；unverifiable 可非空（仅标注）。
 * - 纯逻辑：verification 空 / passed=false → missing；非只读 → unverifiable（仍列出）
 * - V1a/V1b（systemState）：代跑 ok:false → missing；planned 未产出 → missing
 * - 全部不可代跑 → ok=false（无系统证据）；空 verification 不放宽
 * - ADR-008：pendingQuestions 不阻塞 ok
 */
export function verifyCompletion(
  claim: CompletionClaim,
  systemState?: SystemVerifier,
): {
  ok: boolean
  missing: string[]
  unverifiable: string[]
} {
  const missing: string[] = []
  const unverifiable: string[] = []
  if (claim.evidence.verification.length === 0) missing.push('verification')
  for (const item of claim.evidence.verification) {
    if (item.passed === false) missing.push(`verification:${item.command}`)
    // 非只读验证命令（系统不可代跑）→ unverifiable（拍板 4：标记 + 用户对账时提示「该证据未经系统核验」；
    // 与 evidenceVerifiable 同源——isSystemVerifiable）
    if (!isSystemVerifiable(item.command)) unverifiable.push(item.command)
  }
  // S2 V1a：系统代跑结果复核（只读命令——系统已核验且失败 → missing；「自报」降级为「系统复核」）
  // ADR-011：exit 非0 但 stdout 与 claim.output 对齐（如 grep -c → "0"）→ 不 missing
  if (systemState) {
    for (const item of claim.evidence.verification) {
      if (item.passed === false) continue // 已计 missing
      if (!isSystemVerifiable(item.command)) continue // 已计 unverifiable——系统不代跑
      const result = systemState.verificationResults[item.command]
      if (!result) continue
      const aligned = !result.ok && outputAligns(item.output, result.output)
      if (result.ok || aligned) continue
      if (!missing.includes(`verification:${item.command}`)) {
        missing.push(`verification:${item.command}`)
      }
    }
    // S2 V1b：diff 对账系统派生——planned 有文件未产出（不在 produced）→ missing（系统核对，非模型自述）
    // A-021 r2：覆盖判定从 produced 侧计数改为 **planned 侧逐项覆盖**——集合可能含同一文件的相对/绝对
    // 双形态登记（真机实证：propose_plan 注册时 rootPath 未注入 → 'index.html'；approve-files → 绝对），
    // 产生侧计数恒 < planned.size → 相对形态永远 not-produced → resolution 不可达（真机三连 evidence_missing）
    // 2026-11-24 审计：ADR-004 V1b 的 `deriveDiffs` 契约不再悬空——先派生「planned ∩ produced」，
    // 覆盖判定消费派生结果（导出纯函数 `deriveDiffs` 与接口字段同源；existingFiles 仍单独核对）。
    const derivedPaths = new Set(
      systemState
        .deriveDiffs(systemState.plannedFiles, systemState.producedFiles)
        .map((d) => d.path),
    )
    if (
      systemState.plannedFiles.size > 0 &&
      [...systemState.plannedFiles].some(
        (q) =>
          !matchesPlannedPath(q, derivedPaths) &&
          !(systemState.existingFiles && matchesPlannedPath(q, systemState.existingFiles)),
      )
    ) {
      missing.push('diff:planned-not-produced')
    }
  }
  const hasSystemEvidence = claim.evidence.verification.some((item) =>
    isSystemVerifiable(item.command),
  )
  return { ok: missing.length === 0 && hasSystemEvidence, missing, unverifiable }
}

/** V1b diff 对账系统派生（S4 单源——renderer/main 共用）：planned ∩ produced 匹配项。
 * verifyCompletion 消费语义（A-021 r2）：planned 逐项 matchesPlannedPath 覆盖判定。
 * A-021（S5 真机 2026-09-06）：plannedFiles 存在相对/绝对双形态登记（propose_plan 注册时 rootPath 尚未
 * 注入 → trustPath 保留相对 'index.html'；approve-files 批准 → 绝对）——精确匹配恒 miss → 相对项永远
 * not-produced → resolution 不可达（真机实证：report_completion 连续 3 次 evidence_missing 死锁）。
 * 修正：精确匹配外加路径末段边界匹配（'/…/index.html' 以 '/index.html' 结尾 = 同一文件）。 */
export function deriveDiffs(planned: Set<string>, produced: Set<string>): Array<{ path: string }> {
  return [...produced]
    .filter((raw) => {
      const p = normalizeComparePath(raw)
      return [...planned].some((qRaw) => {
        const q = normalizeComparePath(qRaw)
        return q !== '' && (q === p || p.endsWith('/' + q))
      })
    })
    .map((path) => ({ path }))
}

/** A-021：planned 清单项 q 是否已被 produced 产出覆盖——精确相等或 produced 末段边界匹配
 *（q 相对 'index.html'，produced '/…/index.html' → 同一文件；q 需非空——trustPath 空 fallback 不算已产出）
 * P1-08：比较前规范化路径（./、反斜杠、尾斜杠）；裸文件名（无目录）在多个候选时视为歧义 → 不通过（fail-closed） */
export function matchesPlannedPath(q: string, produced: ReadonlySet<string>): boolean {
  const nq = normalizeComparePath(q)
  if (!nq) return false
  const matches = [...produced].filter((pRaw) => {
    const p = normalizeComparePath(pRaw)
    return p === nq || p.endsWith('/' + nq)
  })
  if (matches.length === 0) return false
  if (!nq.includes('/') && matches.length > 1) return false
  return true
}

// —— 证据不足回填引导（S4——§6 S4 + §3.3：完成声明被拒 → 引导文本注入模型重新输出带证据声明） ——

/** verifyCompletion 结果 → 回填引导文本（ok=true → 空串——不注入；ok=false → 缺失/未核验清单显式列出）。
 * 纯函数（L1 可测）——注入时机与触发续轮由应用层（S4 接线）承担 */
export function buildEvidenceBackfill(v: {
  ok: boolean
  missing: string[]
  unverifiable: string[]
}): string {
  if (v.ok) return ''
  const lines: string[] = []
  if (v.missing.length > 0) lines.push(`证据不足：${v.missing.join('；')}`)
  if (v.unverifiable.length > 0) {
    lines.push(`以下证据未经系统核验：${v.unverifiable.join('；')}`)
    lines.push(
      '禁止在 verification 里使用重定向（>、>>）或写临时文件；请改用只读命令（如 ls、grep、cat、curl -I localhost）并重新提交 report_completion。',
    )
  }
  // 可执行下一步（UAT P1：抽象「补充证据」不够——模型在 force 下空转 write/read）
  lines.push(
    '下一步：① bash 跑一条只读命令（例：ls -la <产物相对路径>；或 grep -n . <文件> | head）；② 必须再次调用 report_completion 工具，把该 command 与真实 stdout 填进 verification（禁止只用文字声称完成）；③ 再提交。read/write/edit/open 工具记录不算验证证据；不确定事项写入 pending_questions。',
  )
  return lines.join('\n')
}

/** 静默回填次数上限（与 count++ 后 `<= max` 配对）。
 * missing 路径保持旧行为 1 次（原 `count < 2`）；仅 unverifiable（无 missing）允许多到 3 次换只读证据。 */
export function evidenceGuideMaxAttempts(v: { missing: string[]; unverifiable: string[] }): number {
  return v.unverifiable.length > 0 && v.missing.length === 0 ? 3 : 1
}

// —— 方案清单派生（不变量 6 承载：plannedFiles 只由已确认的 PlanProposal.files 派生——追加语义 A0 §5） ——

/** 返回 state.plannedFiles ∪ proposal.files（追加/去重——路径规范化由解析层 trustPath 承担，S2）
 * 2026-11-24 根外条目：已确认方案中的**根外**文件不并入写入批准清单（清单外/根外永不自动放行的
 * 数据侧防线）——调用方传入 rootPath 时过滤。
 * 2026-11-24 审计终局：rootPath 缺失时**不能**默认全量并入——绝对路径与向上逃逸路径结构上就无法
 * 判定在根内（fail-closed，跳过），只并入干净的相对路径；生产 renderer 恒传 rootPath
 * （ConversationPanel → useConversationState.confirm），此分支仅覆盖测试/旧调用/无项目根边界。
 * 追加语义不变：state 中已有清单（历史明确批准）保留。 */
export function derivePlannedFiles(
  s: ConversationState,
  proposal: PlanProposal,
  rootPath?: string | null,
): Set<string> {
  // 2026-12-03（940s 停摆根因）：清单只登记**项目根相对形态**。原实现直接存 proposal 里的原样
  // 路径（通常是 'world.js'），而 approve-files 批准时经 trustPath 绝对化成
  // '/…/任务目录/world.js' 再追加——同一文件两种形态并存。模型若把产物写到项目根
  // （'…/NeonForge/world.js'），绝对形态那一项永远 matchesPlannedPath 不上 →
  // verifyCompletion 恒报 diff:planned-not-produced → 已解决卡不可达（真机 940 s 停摆）。
  // 相对形态靠末段匹配天然覆盖根内任意位置，是唯一能跨「写到根 / 写到任务目录」的形态。
  const planned = new Set(s.plannedFiles)
  const toLogical = (raw: string): string => {
    const p = raw.trim()
    if (!rootPath) return p
    const abs = resolveSandboxPath(rootPath, p)
    if (!isPathInsideRoot(abs, rootPath)) return ''
    const normAbs = normalizeComparePath(abs)
    const normRoot = normalizeComparePath(rootPath)
    // 边界：src 就是项目根本身（无文件部分）→ 不是「一个文件」的合法计划项，跳过。
    // 用 slice(normRoot.length) 取余下部分（前面已保证 isPathInsideRoot，长度差恒 >= 0），
    // 再剥分隔符；若为空说明指向目录根，返回 ''。
    const inside = normAbs.slice(normRoot.length).replace(/^\/+/, '')
    return inside
  }
  for (const f of proposal.files ?? []) {
    if (!f || typeof f.path !== 'string' || !f.path.trim()) continue
    const p = f.path.trim()
    if (rootPath) {
      const logical = toLogical(p)
      if (!logical) continue // 根外 → 不并入（原有安全语义不变）
      planned.add(logical)
    } else {
      const norm = normalizeComparePath(p)
      const absolute = norm.startsWith('/') || /^[A-Za-z]:\//.test(norm)
      const escapesUp = norm === '..' || norm.startsWith('../')
      if (absolute || escapesUp) continue
      planned.add(p)
    }
  }
  return planned
}

// —— 推进保障（turnPolicy 重设计——不变量 5：推进 ≠ 逼调工具；pending 恒 auto——P1 继承） ——

export interface TurnProgress {
  produced: boolean // 有产出（write/edit 成功）
  proposed: boolean // 输出了结构化提议（目标/方案/完成声明——设计 §8.1 B 扩展维度）
  providedEvidence: boolean // 完成声明带证据（设计 §8.1 B 扩展维度）
  toolsAvailable: boolean // 工具可用（原 forceTool 前置条件）
}

export interface ProgressGuaranteeDecision {
  mode: 'require-action' | 'require-advance' | 'auto'
  reason: string
}

/** 推进保障判定（设计 §3.3 + §6 S5——替代 forceTool=required 语义；S5 起唯一推进判定器：
 * 吸收 turnPolicy 状态空间（lastToolFailed 失败诊断释放/plannedComplete 写完释放/resolutionConfirmed
 * 达成释放——坑 12 冒烟 11/12 完成度语义）+ S5 推进维度（proposed/providedEvidence））
 * projectFiles 可选（无 → plannedComplete 以 producedFiles 判定；renderer 传文件树快照） */
export function decideProgressGuarantee(
  s: ConversationState,
  turn: TurnProgress,
  projectFiles?: ReadonlySet<string>,
): ProgressGuaranteeDecision {
  // pending 非 none → 恒 auto（P1 继承：等用户决策不强制——模型停住等用户）
  if (s.pending !== 'none') return { mode: 'auto', reason: 'pending-user-decision' }
  // 未确认方案 → 不强制（澄清/方案期模型自由输出）
  // P3b（ADR-024）：goalConfirmed 门退场（方案确认蕴含目标确认）
  if (!s.planConfirmed) return { mode: 'auto', reason: 'not-confirmed' }
  // 失败诊断优先（坑 93——turnPolicy 继承：上一轮工具失败 → 释放强制，模型停下看 stderr 修正）
  if (s.lastToolFailed) return { mode: 'auto', reason: 'tool-failed-diagnose' }
  // 本轮推进（S5 维度：本轮产出/结构化提议/完成声明带证据）→ 不强制（模型在推进）
  if (turn.produced || turn.proposed || turn.providedEvidence)
    return { mode: 'auto', reason: 'has-progress' }
  // 累积完成度（turnPolicy 继承——坑 12 冒烟 11/12：写 1 文件 ≠ 任务达成；
  // 已有产出但计划未写完且未确认达成 → 逼继续；计划写完或达成确认 → 收敛 auto）
  const complete = plannedComplete(s, projectFiles ?? new Set())
  if (s.producedFiles.size > 0 && !complete && !s.resolutionConfirmed)
    return { mode: 'require-action', reason: 'goal-exec-until-achieved' }
  if (s.producedFiles.size > 0 && (complete || s.resolutionConfirmed))
    return { mode: 'auto', reason: 'produced-auto' }
  // 无产出无推进：工具可用 → 逼工具产出（原 required）；工具不可用 → 逼「推进」（允许提议/证据/提问——不逼调工具）
  if (turn.toolsAvailable)
    return { mode: 'require-action', reason: 'confirmed-no-progress-tools-available' }
  return { mode: 'require-advance', reason: 'confirmed-no-progress-no-tools' }
}

// ============================================================================
// 继承派生（renderer 现状消费——S3/S5 逐步切换）
// ============================================================================

// 计划完成度（A0 §4 表 + 补行：无计划时以 produced 为准——缝隙 3 无计划死锁）
// A-021 同构：planned/produced 可能相对↔绝对双形态——精确 .has 会让 force 永转（四档 T1 forced×15）
export function plannedComplete(s: ConversationState, projectFiles: ReadonlySet<string>): boolean {
  if (s.plannedFiles.size === 0) return s.producedFiles.size > 0
  return [...s.plannedFiles].every(
    (f) => matchesPlannedPath(f, s.producedFiles) || matchesPlannedPath(f, projectFiles),
  )
}

// S5 复审修正（坑 97 单源）：结构化提议信号唯一探测（【目标确认】/【执行方案】/【已达成】——
// agentLoop.evaluateTurnProgress 与 renderer proposalConsumed 共用——渲染层不再自写文本探测）
export function isStructuredProposal(text: string): boolean {
  return /【(目标确认|执行方案|已达成)/.test(text)
}

/** 已确认决策点的已消费提议（S5 复审——renderer 组装层单源判定）：提议信号 + 对应决策点已确认 →
 * 该提议已消费（确认执行后上轮方案提议不再计「本轮推进」——应逼执行——L3 根因 3 回归）；
 * 未确认的提议（pending 期/拒绝后重提议轮）仍算推进（auto——模型在走决策点流程）。
 * 注意：resolutionConfirmed 收敛态下【已达成】恒为已消费——证据维度无意义（累积完成度分支已 auto） */
export function isConsumedProposal(
  content: string,
  s: Pick<ConversationState, 'goalConfirmed' | 'planConfirmed' | 'resolutionConfirmed'>,
): boolean {
  if (!isStructuredProposal(content)) return false
  if (s.goalConfirmed && /【目标确认/.test(content)) return true
  if (s.planConfirmed && /【执行方案/.test(content)) return true
  if (s.resolutionConfirmed && /【已达成/.test(content)) return true
  return false
}

// S5：forceToolInput 已删除（decideTurnPolicy 语义并入 decideProgressGuarantee——§6 S5 唯一推进判定器；
// 状态空间由 stateRef 直读 + projectFiles 传参，不再经 TurnPolicyInput 中转）

// 2026-12-02：isProgressing 已删除——语义内联在 evaluateTurnProgress.sideEffectSucceeded（agentLoop），
// 原导出只有测试在用，属被取代后遗留的孤儿 API。

// 续聊停止判定（问题 A 2026-08-15：maybeContinue 停止条件与 canExecute **同源**——状态机 pending 非 none 即停）
// V1.5-S4（2026-11-24 审计批次 9）：移除文本标记兼容壳 pendingCardToShow——决策点只由 deriveDecisionPoint
// 从结构化提议/动作属性/用户主动请求派生；停止续聊只看领域 pending 与最后消息的授权卡信号。
export function shouldStopContinuation(
  s: ConversationState,
  lastMsg: { needsApproval: boolean },
): boolean {
  return s.pending !== 'none' || lastMsg.needsApproval
}
