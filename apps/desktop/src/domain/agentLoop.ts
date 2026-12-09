// 领域层：agent 循环卡住检测（Conversation BC——多轮对话子域；2026-08-07 质量把关补 BC 归属）
// progress-aware——2026-08-06 双源调研 tavily+serper 交叉验证：
// 行业共识「activity ≠ progress」（dev.to StuckDetector / stackademic）+ 连续无进展升级 + needs-human 转用户 + arXiv 实时失败检测）
// DDD 落地：Value Object（TurnProgress/StuckState）+ Domain Service（ProgressEvaluator/StuckDetector）+ Domain Event
// 纯逻辑无 React 依赖——L1 可测；ConversationPanel（Application 层）调用
// 2026-08-14 S4：副作用分类同源（缝隙 2 进展判定）；2026-08-16 S6：classifyAction 兼容壳移除——isSideEffectAction 直连（拍板 3）
import {
  isSideEffectAction,
  isStructuredProposal,
  matchesPlannedPath,
} from './conversationState.js'
import { parseCompletionClaim } from './completionClaimParser.js'

// === Value Object: 工具调用视图（AgentTurn 的 toolCalls 投影——领域层可见的最小信息） ===
export interface ToolCallView {
  name: string
  status: string
  file?: string // write/edit 目标 / read 路径
  command?: string // bash 命令（2026-08-14 缝隙 4/2：副作用分类 + 进展判定需要）
}

// === Value Object: 单轮进展（activity 是否转化为 progress——行业「只能真实工作完成时上升的度量」） ===
export interface TurnProgress {
  artifactProduced: boolean // write/edit 成功 = 真实产出（0-1 流程最可靠 progress 信号——与 artifactsReady 门控同源）
  sideEffectSucceeded: boolean // 2026-08-14 缝隙 2：副作用工具成功执行（bash 安装/验证）也算进展——
  // 原只有 artifactProduced——模型装依赖（npm install 成功）被当「无进展」→ escalate 打断合法链
  // 2026-12-02 删除 `readNewFile`/`prevReadFiles`：前者在生产代码零消费方（detectStuck 从不读它——
  // 「read 新文件不算进展」是 2026-08-06 的刻意语义，见 detectStuck 注释），后者只为它服务，
  // 且 renderer 的 `.add()` 从不触发（streamingRef 条目的 file 从未赋值）。行为不变。
  // 2026-08-06 补充（deepcode-hkuds 任务完成度借鉴——用户「文件清单很多地方有」）：approve-files 规划文件是否全部产出
  // 有剩余规划文件 = 任务未完成——模型无工具结束 = 停滞（escalate 强理由）；规划全产出 → 无工具结束 = 阶段完成（不 escalate）
  hasPlannedFiles: boolean // 是否有 approve-files 规划（开发阶段）
  hasRemainingPlanned: boolean // 还有未产出规划文件（任务未完成）
  remainingCount: number
  isQuestion: boolean // 问句/征求同意——模型在等用户，不算停滞
  isCommunication: boolean // 沟通/澄清/确认——模型在对话，不算停滞
  isDone: boolean // 完成态汇报——模型已完成，不算停滞
  needsApproval: boolean // 2026-08-07 待授权轮（need-approval/plan-approval）——模型停住**等用户批准**
  // （设计语义：maybeContinue releaseWorking + return）——不是卡住，不算停滞——
  // 根因 2（冒烟 13）：write 授权卡（need-approval）被 StuckDetector 当「无产出」→ escalate
  // → silent 打断授权流 → 轮 4 授权处理混乱 + 轮 5 重写（此前缺失此排除）
  // S5（§8.1 B 331）：推进维度——结构化提议/完成声明带证据视为推进（模型在走决策点流程——不判停滞）
  // 2026-11-25 S4 复核裁定（ADR-009 r5）：文本兜底探测只覆盖纯文本轮（StuckDetector 调用点以
  // toolCalls.length===0 为门）；协议工具轮由领域 pending 状态承载推进，确认后的协议提议**不得**
  // 计「本轮推进」（否则方案确认后不再逼执行——「只说不做」回归）。
  proposed: boolean // 文本结构化提议信号（【目标确认】/【执行方案】/【已达成】——纯文本回退轮专用）
  providedEvidence: boolean // 完成声明带验证证据（parseCompletionClaim 判定——verification 非空——纯文本回退轮专用）
}

// === Domain Service: 文本分类（问句/沟通/完成态——坑 79 结构判定：有限集，不匹配措辞） ===
// 2026-08-07 质量把关 C 类：唯一实现——ConversationPanel isActionPromise 原复制一份（双源），已合并此处复用
export function isQuestionLike(t: string): boolean {
  return /[?？]$/.test(t) || /(吗|呢|吧)[。.!！]?$|可以吗|行不行/.test(t)
}
// S7（C2 完善——e2e-0to1 场景 B 暴露）：确认语义判定（pending 期用户确认文本 → 自动确认当前决策点——
// 确认卡时代只处理按钮确认遗漏了文本确认——真实用户打字「行/按这个方案」等价点确认按钮；
// 与新意图文本（隐式 reject）分流——坑 79 结构判定：有限确认词表，不匹配措辞）
export function isConfirmIntent(t: string): boolean {
  const s = String(t ?? '').trim()
  if (!s) return false
  // 纯确认词精确匹配优先（「没问题」「行」等——不被下方排除词误伤）
  // #6 真机 2026-08-30（P2-4）：「已解决」入表——sysPrompt ⑮ 引导用户回「已解决」，
  // 原词表缺位 → resolution pending 期落入 reject 分支（隐式拒绝——真机实测无效果）
  // S5 真机 2026-12-01 P1-D：卡片按钮固定文案入表——「确认，目标清楚了」「确认，按方案执行」
  // 「确认，继续」是用户最可能照抄/手打的确认句；按钮路径靠 fromCard 跳过分流，打字路径
  // 原判隐式拒绝（真机 seq 92/94：task.plan_rejected + 假问题「确认，按方案执行」）。
  // 只认精确整句（不加后缀）——保持「纯确认词」语义，带附加内容仍是新意图。
  if (
    /^(行|好|可以|确认|同意|对|没错|没问题|就这么办|按这个方案|继续|动手吧|开始吧|写吧|就按你说的|已解决|解决了|确认，目标清楚了|确认，按方案执行|确认，继续)[。！!~～]?$/.test(
      s,
    )
  )
    return true
  // 2026-08-22 #6 真机体验闭环（问题 2——P1）：词表裸子串误伤——
  // 真机取证：pending 期用户输入「先给我文件清单，我看了再确认执行」→ 含「确认执行」子串 → 误判确认
  // → planConfirmed=true → 方案卡自动消失 + 未确认放行（确认卡形同虚设）。
  // 排除三类语义：条件/顺序前缀（先…再/看了再/等…再）、否定（先别/不要/暂时不）、问句征询（…吗）
  if (
    /(先|再|看了|等|看完|确认一下|确认后|确认了|确认好|确认无误|确认没问题|确认没有|别|不要|不|暂|等等|回头|稍后|待会|之后|然后|到时候|确认前|确认完成)/.test(
      s,
    )
  )
    return false
  if (/[?？]$/.test(s) || /吗[。！!~～]?$|行不行|可以吗/.test(s)) return false
  return /按这个方案|就这么办|确认执行|确认目标|同意这个方案|可以开始|开始写吧|就按这个来/.test(s)
}
/**
 * approval 期文本批准判定：只认**明确批准词**（短句精确匹配——不匹配措辞）。
 * 2026-11-15 代码审查修复：原判断正则的裸子串备选 `|批准|同意` 会让「我不同意执行这个命令」
 * 之类的否定句命中批准分支 → 自动批掉所有待授权工具调用。批准闸门不得由否定/条件句触发。
 */
export function isApprovalIntent(t: string): boolean {
  const s = String(t ?? '').trim()
  return /^(行|好|可以|批准|同意|没问题|确认|就这么办)[。！!~～]?$/.test(s)
}
export function isCommunicationLike(t: string): boolean {
  return /(确认|复述|说明|解释|总结|澄清|商量|理解|明白|知道|收到|确认一下|跟你确认|和你确认|跟您确认|介绍一下|跟你聊|和你聊)/.test(
    t,
  )
}
export function isDoneLike(t: string): boolean {
  return /(完成|做好|搞定|改好|解决|处理完|已写好|已修改|已删除|已添加|已加|可以了|能玩了|没问题|修好了|加好了|实现了|就绪|收工|结束|达标|通过了|在跑|能跑|弄好|好了，|好的，|就是这些|就这样|先说这么多)/.test(
    t,
  )
}

// === Domain Service: ProgressEvaluator——从 AgentTurn（toolCalls + content）评估 TurnProgress ===
// 排除判定沿用坑 79 结构判定（问句/沟通/完成态——有限集，不匹配措辞）
export function evaluateTurnProgress(input: {
  toolCalls: ToolCallView[]
  content: string
  plannedFiles?: Set<string> // approve-files 规划文件清单（开发阶段——approvePlan 保存）
  producedFiles?: Set<string> // write/edit 成功累积的文件（任务完成度）
  projectFiles?: Set<string> // 2026-08-06 补充（用户「清单来源不只 approve-files」——③ projectFiles 项目文件树实时快照）：规划文件出现在文件树 = 已产出（比 write 记录可靠——回滚/删除则不在树中）
}): TurnProgress {
  const { toolCalls, content } = input
  const t = (content ?? '').trim()
  const artifactProduced = toolCalls.some(
    (c) => (c.name === 'write' || c.name === 'edit') && c.status === 'done',
  )
  // 2026-08-14 缝隙 2：副作用工具成功（bash 安装/验证/check-server running 等——isSideEffectAction 同源判定）也算进展——
  // 安装/验证阶段不再被 escalate 打断（同工具空转由 maybeContinue 重复检测兜底）
  const sideEffectSucceeded = toolCalls.some(
    (c) => c.status === 'done' && isSideEffectAction(c.name, c.command),
  )
  const plannedFiles = input.plannedFiles
  const producedFiles = input.producedFiles
  const projectFiles = input.projectFiles
  // 任务完成度：规划文件非空时——还有未产出规划文件 = 任务未完成（deepcode unimplemented_files 同思路）
  const hasPlannedFiles = !!plannedFiles && plannedFiles.size > 0
  // 产出判定：write/edit ∪ 文件树；相对/绝对用 matchesPlannedPath（同 plannedComplete——防 force 空转）
  const isProduced = (f: string): boolean =>
    matchesPlannedPath(f, producedFiles ?? new Set()) ||
    matchesPlannedPath(f, projectFiles ?? new Set())
  const hasRemainingPlanned =
    hasPlannedFiles && [...(plannedFiles ?? [])].some((f) => !isProduced(f))
  const remainingCount = hasRemainingPlanned
    ? [...(plannedFiles ?? [])].filter((f) => !isProduced(f)).length
    : 0
  const isQuestion = isQuestionLike(t)
  const isCommunication = isCommunicationLike(t)
  const isDone = isDoneLike(t)
  // 2026-08-07 待授权轮（根因 2）：need-approval/plan-approval 卡 = 模型停住等用户批准（正常状态）——不算停滞
  const needsApproval = toolCalls.some(
    (c) => c.status === 'need-approval' || c.status === 'file-approval',
  )
  // S5（§8.1 B 331——推进检测统一）：结构化提议输出 = 推进（【目标确认】/【执行方案】/【已达成】信号——
  // 决策点流程中模型在推进）；纯文本承诺不算（「只说不做」判定保留——坑 79）
  // S5 复审（坑 97 单源）：isStructuredProposal 领域层唯一探测（renderer proposalConsumed 共用——不自写正则）
  // 2026-11-25 S4 兜底探测调用点复核裁定（ADR-009 r5）：本探测**保留**且只服务纯文本轮——
  // StuckDetector 调用点（useChatStream）以 toolCalls.length===0 为门，协议工具轮不进入；推进保障调用点
  // （useChatEngine）里协议提议消息在方案确认后**不得**计「本轮推进」（否则不再逼执行——「只说不做」回归），
  // 故不并入 protocol 事件。协议轮推进由领域 pending（确认前 auto）与确认态消费语义承载；
  // S5 兜底率≈0 时本探测与 completionClaimParser 一并退役（stage-spec S5 DoD）。
  const proposed = isStructuredProposal(t)
  // S5：完成声明带验证证据 = 推进（parseCompletionClaim 判定——verification 非空——S4 证据对账流程中不判停滞）
  const providedEvidence = (parseCompletionClaim(t)?.evidence.verification.length ?? 0) > 0
  return {
    artifactProduced,
    sideEffectSucceeded,
    hasPlannedFiles,
    hasRemainingPlanned,
    remainingCount,
    isQuestion,
    isCommunication,
    isDone,
    needsApproval,
    proposed,
    providedEvidence,
  }
}

// === Value Object: 卡住状态（连续无进展轮数 + 已升级次数）——不可变，每次变化生成新实例 ===
export interface StuckState {
  consecutiveNoProgress: number
  escalations: number
}

export const initialStuckState: StuckState = { consecutiveNoProgress: 0, escalations: 0 }

// === Domain Event ===
export type StuckEvent =
  | { type: 'no-progress' } // 本轮无进展（仅累积计数——未达升级阈值）
  | { type: 'escalate'; message: string } // 连续无进展达阈值 → 升级（自动续聊指出没动手）
  | { type: 'needs-human'; message: string } // 升级仍无效 → 转用户（状态栏提示）

// === Domain Service: StuckDetector——输入 TurnProgress + 当前 StuckState → 新状态 + 事件（纯函数） ===
// 行业对标：dev.to StuckDetector（no_progress_threshold 连续无进展才升级 + needs_human 转人工）
// 参数贴合 0-1 流程（轮次少）：连续 2 轮无进展升级、升级 2 次后转用户（不再固定 autoNudge 3 次配额——「配额耗尽」问题）
export function detectStuck(input: { turn: TurnProgress; prev: StuckState }): {
  state: StuckState
  event?: StuckEvent
} {
  const { turn, prev } = input
  // 2026-11-28 审计：原 config 参数（noProgressThreshold/escalationLimit）无任何调用方传值——
  // 阈值即产品常量（2 轮升级 / 升级 2 次转人工），内联避免「可配置」的假承诺
  const noProgressThreshold = 2
  const escalationLimit = 2
  // 问句/沟通/完成态 = 正常对话（非停滞）——重置（模型在等用户/在对话/已完成）
  // 2026-08-07 待授权轮（根因 2）：need-approval = 模型停住等用户批准——重置（不 escalate——授权流不许打断）
  if (turn.isQuestion || turn.isCommunication || turn.isDone || turn.needsApproval) {
    return { state: initialStuckState, event: undefined }
  }
  // 有进展（write/edit 产出 / 副作用工具成功——缝隙 2：bash 安装验证）→ 重置（行业：恢复即重置）
  // 2026-08-06 修正：read 新文件**不算** progress（activity≠progress——行业 oh-my-pi workspace dirty / deepcode files_completed 只有文件改动才是进展；
  // 防「模型连续 read 不同文件假装进展」——L3 545 测试场景连续 3 轮 read 必须触发 escalate）
  // S5（§8.1 B 331——坑 99 教训扩展）：结构化提议/完成声明带证据 = 推进——模型在走决策点流程不被 escalate 打断
  if (turn.artifactProduced || turn.sideEffectSucceeded || turn.proposed || turn.providedEvidence) {
    return { state: initialStuckState, event: undefined }
  }
  // 2026-08-06 任务完成度（deepcode-hkuds unimplemented_files 借鉴）：有规划且规划文件全部产出 → 无工具结束 = 阶段完成（非停滞——等用户推进）
  if (turn.hasPlannedFiles && !turn.hasRemainingPlanned) {
    return { state: initialStuckState, event: undefined }
  }
  const consecutiveNoProgress = prev.consecutiveNoProgress + 1
  if (consecutiveNoProgress >= noProgressThreshold) {
    const escalations = prev.escalations + 1
    if (escalations >= escalationLimit) {
      return {
        state: { consecutiveNoProgress: 0, escalations },
        event: {
          type: 'needs-human',
          message: '搭档连续几轮没产出改动——可能卡住了，你发个具体指令催它动手',
        },
      }
    }
    const remaining = turn.hasRemainingPlanned
      ? `规划文件还有 ${turn.remainingCount} 个没写（${turn.remainingCount > 1 ? '们' : ''}）——`
      : ''
    return {
      state: { consecutiveNoProgress: 0, escalations },
      event: {
        type: 'escalate',
        message: `【系统提示·非用户发言】${remaining}你连续几轮只读文件/停在分析，没有产出改动——现在直接调用 edit/write 修改代码（说「改 X」就同一轮发 edit X，不要停在分析）`,
      },
    }
  }
  return {
    state: { consecutiveNoProgress, escalations: prev.escalations },
    event: { type: 'no-progress' },
  }
}

/**
 * 2026-12-04：**工具链停滞判定**（替代旧的 `depth >= 40` 回合硬闸）。
 *
 * 产品语义：长程任务的终止条件只有两个——任务完成，或任务被证明推进不下去（转人工）。
 * 回合数不是终止条件：一个还在产出改动的任务，跑 100 轮也该继续跑。
 *
 * 旧实现的问题（2026-12-04 41 轮探针实测）：`depth >= 40` 直接把链掐断，
 * 第 40 回合弹强制澄清卡——即便模型一直在写文件。那不是「防死循环」，是「按轮次交卷」。
 *
 * 本判定只看**进展**（与 StuckDetector 同源语义，尺度按工具链放大）：
 * - 一轮**有进展** = 任一侧副作用动作成功（write/edit 成功、bash 安装/验证成功——
 *   isSideEffectAction 同源判定，只读 read/search/ls 不算）；
 * - 连续 `noProgressEscalate` 轮（默认 8）无进展 → escalate（silent 补催，指出没动手）；
 * - 升级 `escalationLimit` 次（默认 2）仍无进展 → needs-human（状态栏提示，链在此停下等用户）；
 * - 任一轮有进展 → 计数与升级次数**全部重置**（恢复即重置，行业同款）。
 *
 * 边界：轮次中没有工具调用（纯文本）的停滞由 StuckDetector 承担（既有语义，阈值 2 轮），
 * 本判定只作用于工具链轮（toolCalls 非空）。二者不重叠：一个看「只说不做」，一个看「做了但白做」。
 *
 * 纯函数、无 React 依赖——L1 可测。计数状态由调用方持有（renderer 的 chainStallRef）。
 */
export interface ChainStallState {
  noProgressStreak: number // 连续无进展轮数
  escalations: number // 已升级次数
}

export const initialChainStallState: ChainStallState = { noProgressStreak: 0, escalations: 0 }

export type ChainStallEvent =
  | { type: 'no-progress' } // 本轮无进展（仅计数）
  | { type: 'escalate'; message: string } // 达阈值 → 升级（补催）
  | { type: 'needs-human'; message: string } // 升级达上限 → 转用户（链停）

/**
 * @param input.toolCalls 本轮工具调用的结果视图（status='done' 且副作用动作算进展）
 * @param input.prev 上一次的链上停滞状态
 * @param input.hasRemainingPlanned 规划文件是否还有未产出的（用于 escalate 文案）
 * @param input.remainingCount 未产出规划文件个数
 */
export function detectChainStall(input: {
  toolCalls: ToolCallView[]
  prev: ChainStallState
  hasRemainingPlanned?: boolean
  remainingCount?: number
  /** 阈值（默认 8——工具链尺度；StuckDetector 的纯文本尺度是 2） */
  noProgressEscalate?: number
  /** 升级上限（默认 2——与 StuckDetector 一致：两次干预后仍无进展则转人工） */
  escalationLimit?: number
}): { state: ChainStallState; event?: ChainStallEvent } {
  const { toolCalls, prev } = input
  const noProgressEscalate = input.noProgressEscalate ?? 8
  const escalationLimit = input.escalationLimit ?? 2

  // 有进展 = 某个副作用动作成功（与 StuckDetector 的 sideEffectSucceeded 同源）
  const progressed = toolCalls.some(
    (c) => c.status === 'done' && isSideEffectAction(c.name, c.command),
  )
  if (progressed) return { state: initialChainStallState, event: undefined }

  const noProgressStreak = prev.noProgressStreak + 1
  if (noProgressStreak >= noProgressEscalate) {
    const escalations = prev.escalations + 1
    if (escalations >= escalationLimit + 1) {
      return {
        state: { noProgressStreak: 0, escalations },
        event: {
          type: 'needs-human',
          message:
            '搭档连续很多轮没有产出任何改动——可能卡住了。你发个具体指令，或点停止后重新描述目标。',
        },
      }
    }
    const remaining = input.hasRemainingPlanned
      ? `规划文件还有 ${input.remainingCount ?? 0} 个没写——`
      : ''
    return {
      state: { noProgressStreak: 0, escalations },
      event: {
        type: 'escalate',
        message: `【系统提示·非用户发言】${remaining}你连续 ${noProgressEscalate} 轮只读文件/跑验证，没有产出任何改动——现在直接调用 write/edit 修改或新建文件推进任务，不要停在排查与分析里。`,
      },
    }
  }
  return {
    state: { noProgressStreak, escalations: prev.escalations },
    event: { type: 'no-progress' },
  }
}

/** 分析期：连续纯外网检索且方案未确认 → 催 propose_plan（每会话最多 1 次）。
 *  P3b（ADR-024）：目标卡退场——条件从 goalConfirmed 改为 planConfirmed。
 *  与 StuckDetector 并列——不改 post-plan 门控；≠ ProgressGuarantee require-action。 */
export function shouldNudgeProposeAfterResearch(input: {
  planConfirmed: boolean
  pending: string
  toolNamesThisTurn: string[]
  webOnlyStreak: number
  alreadyNudged: boolean
}): { nudge: false } | { nudge: true; message: string } {
  if (input.planConfirmed || input.pending !== 'none' || input.alreadyNudged)
    return { nudge: false }
  const onlyWeb =
    input.toolNamesThisTurn.length > 0 &&
    input.toolNamesThisTurn.every((n) => n === 'web_search' || n === 'web_fetch')
  if (!onlyWeb) return { nudge: false }
  if (input.webOnlyStreak < 2) return { nudge: false }
  return {
    nudge: true,
    message:
      '【系统提示·非用户发言】外网资料已连续检索多轮。请立即调用 propose_plan 提交方案（goal 一句话目标 + files 文件清单 + 怎么验证）；不要只用检索代替提议。',
  }
}

/** 方案曾被拒绝且尚未确认：纯文本收尾 → 催 propose_plan（每会话最多 1 次；不 force 工具）。
 *  P3b（ADR-024）：删除 goalConfirmed 条件——合并卡拒绝会同时清两确认位（双假），保留该条件
 *  会让「被拒后从未重提」的引导永远不触发。 */
export function shouldNudgeProposeAfterPlanReject(input: {
  planConfirmed: boolean
  pending: string
  planWasRejected: boolean
  alreadyNudged: boolean
  toolNamesThisTurn: string[]
}): { nudge: false } | { nudge: true; message: string } {
  if (
    input.planConfirmed ||
    input.pending !== 'none' ||
    !input.planWasRejected ||
    input.alreadyNudged
  )
    return { nudge: false }
  if (input.toolNamesThisTurn.includes('propose_plan')) return { nudge: false }
  if (input.toolNamesThisTurn.length > 0) return { nudge: false }
  return {
    nudge: true,
    message:
      '【系统提示·非用户发言】方案已被拒绝且尚未确认。请立即调用 propose_plan 提交修订后的执行方案（吸收用户反馈）；用户确认执行并完成后调用 report_completion——不要只用文字描述方案。',
  }
}

/** 证据门曾拒完成声明后：纯文本收尾（含「做好了」类）→ 催再调 report_completion（每会话最多 1 次；不 force）。
 * G-picky leaf C：evidence_missing×1 后模型只文字声称完成 → StuckDetector 视 isDoneLike 为进展而不催工具。 */
export function shouldNudgeReportAfterEvidenceMissing(input: {
  planConfirmed: boolean
  pending: string
  evidenceWasMissing: boolean
  alreadyNudged: boolean
  toolNamesThisTurn: string[]
}): { nudge: false } | { nudge: true; message: string } {
  if (
    !input.planConfirmed ||
    input.pending !== 'none' ||
    !input.evidenceWasMissing ||
    input.alreadyNudged
  )
    return { nudge: false }
  if (input.toolNamesThisTurn.includes('report_completion')) return { nudge: false }
  if (input.toolNamesThisTurn.length > 0) return { nudge: false }
  return {
    nudge: true,
    message:
      '【系统提示·非用户发言】完成声明已被证据门拒绝。请立即调用 report_completion 重新提交（用只读 shell 命令填 verification，修正上次 missing）；不要只用文字声称已完成。',
  }
}

// === 2026-08-08 O2 处理（用户「check-capability 默认不向用户展示，只有检测后需要用户实质确认的时候展示」） ===
// 能力检测结果判定：缺失/异常（missing/failed）→ 需要用户实质决策（装依赖/换方案）——工具卡展示；
// 全部就绪（ready）→ 无需用户决策——工具卡默认隐藏（结果仍回填模型上下文，仅 UI 静默）
export interface CapabilityView {
  id: string
  status: string
  detail?: string
}

export function summarizeCapability(data?: { capabilities?: CapabilityView[] }): {
  needsUser: boolean
  summary: string
} {
  const caps = data?.capabilities ?? []
  if (caps.length === 0) return { needsUser: false, summary: '能力齐备' }
  const notReady = caps.filter((c) => c.status === 'missing' || c.status === 'failed')
  const readyCount = caps.length - notReady.length
  if (notReady.length === 0) {
    return { needsUser: false, summary: `能力齐备（${readyCount} 项就绪）` }
  }
  const names = notReady.map((c) => `${c.id}${c.detail ? `（${c.detail}）` : ''}`).join('、')
  return {
    needsUser: true,
    summary: `检测到能力缺失/异常：${names}——需要你决策（安装补齐或换方案）`,
  }
}

// === 2026-08-15 D6：目标确认兜底词表（V1.5-S4 已退役——渲染层兜底卡删除后本函数无调用点） ===
// 语义保留在 isQuestionLike/isConfirmIntent（渲染层不再自建正则）；`goalFallbackTrigger` 已移除，
// 提议唯一来源 = 结构化 propose_plan（P3b/ADR-024：propose_goal 已退场，目标折入合并方案卡）。
