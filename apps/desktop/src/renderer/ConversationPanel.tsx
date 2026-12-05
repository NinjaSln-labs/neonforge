import { useEffect, useMemo, useRef, useState } from 'react'
// P1-05 阶段 5：会话时间线/消息持久化/遥测/证据对账（应用层逻辑从组件移出）
import { useTimelineLog } from './useTimelineLog'
import { useMessageStore } from './useMessageStore'
import { useConversationTelemetry } from './useConversationTelemetry'
import { useEvidenceVerification } from './useEvidenceVerification'
// ticket 14 信任阶梯：授权执行模型（等级/影响/合并判定——L4 委托 + 疲劳防护）
import { buildAuthHint, canMergeApprove, canTaskTrust } from './authModel'
import { useTrustPolicy } from './useTrustPolicy'
// 2026-08-03 v33：思考过程内容清洗（reasoning 含 Markdown 标记 → 展示为可读纯文字）
// 2026-08-04：cleanContent 回复正文展示清洗（字面转义/连续换行杂音）
import { cleanContent, stripMarkdown } from './textClean'
// P1-05 阶段 1：纯格式化/展示辅助（工具卡文案、假设列表、协议信号、行动承诺判定）
import { fmtToolArgs, fmtToolResult, hasProtoCall } from './conversationFormat'
import { GoalConfirmCard, PlanConfirmCard, ResolutionConfirmCard } from './DecisionCards'
import { ConversationComposer } from './ConversationComposer'
import type { SendFn } from './sendOptions'
// P1-05 阶段 4b/4c：流式事件与应用层轮次编排（历史构建/错误分类/系统提示词随 hook 内聚）
import { createApplyChunk } from './useChatStream'
import { useChatEngine } from './useChatEngine'
// 2026-08-06 DDD 落地（progress-aware 卡住检测——领域层纯逻辑，双源调研驱动）
import { initialStuckState } from '../domain/agentLoop'
// 2026-08-14 会话状态机（Task 聚合——A0 §2/§3/§4/§5）：状态单一来源 + 转换唯一入口（session-state-machine.md S2）
// V1.5-S4（2026-11-24 审计批次 9）：文本标记兼容壳 pendingCardToShow/goalFallbackTrigger 已从本组件退场——
// 卡触发只认 decisionContent 快照与协议工具信号；文本标记仅走降级引导（useChatStream）。
import {
  isSideEffectAction,
  type CompletionClaim,
  type GoalProposal,
  type PlanProposal,
} from '../domain/conversationState'
// S2 提议解析/历史构建已随 P1-05 阶段 4b 迁入 useChatStream.ts / conversationHistory.ts
import { resolveSandboxPath } from '../domain/sandboxPath'
import { validateProtocolArgs } from '../domain/protocolTools'
// 2026-08-15 Q1a+Q2：状态机转换单点封装（写路径唯一入口）
import { useConversationState } from './useConversationState'
// 2026-08-15 Q1b：工具授权 handler 封装（组件瘦身）
import { useToolApproval } from './useToolApproval'
import { QuickTaskBar } from './QuickTaskBar'
// S5：turnPolicy.ts 已移除（decideTurnPolicy 语义并入 decideProgressGuarantee——§6 S5 唯一推进判定器）
// 2026-08-07 无阶段重构 S4：buildAdvanceInstruction/stageFlow import 删除（advanceChat 随阶段体系移除）
// 2026-08-05 方案 3：结构化候选按钮——<candidates> 块解析/剥离（点选文本替代序号，消除模型序号解析漂移）
import { parseCandidates, stripCandidates, stripTags } from './candidates'
// A-019（S4-St-1）：候选按钮共享组件——candidates 降级通道 + ask_user 选项按钮单源
import { CandidateButtons, type CandidateOption } from './CandidateButtons'
// ADR-014（GitHub #13）：ask_user.assumptions → 结构化假设核对卡
import { AssumptionCheckCard } from './AssumptionCheckCard'
// ADR-014：结构化澄清回答格式单源 + 模型自报来源制裁（只有真实澄清/点选才保留标签）
import { parseClarifyAnswer } from './clarifyAnswer'
import { sanitizeAssumptionSources } from './assumptionEvidence'
// 2026-08-03 视觉审计 P1-6：内联 SVG 图标（替换 emoji 图标）
import {
  IconBrain,
  IconCheck,
  IconClock,
  IconDot,
  IconLock,
  IconRotateCcw,
  IconShield,
  IconSquare,
  IconX,
  ToolIcon,
} from './icons'
// 2026-08-04 启动页方案 A：场景卡数据共享（启动页 + 对话空态共用）
import { SCENES } from './scenes'
// 2026-08-15 Q10：demo 注入通道类型化单例
import { getDemoBridge } from './demoBridge'
// 2026-08-15 DDD 重建：事件注册表 dev 校验——P1-05 阶段 5 后校验内聚于 useTimelineLog
// V1.5 S1 Task 1.3：协议工具接线（ADR-009 拦截点——模型主动产出决策内容的通道；
// 判定器纯函数 domain 单源——renderer 只做信号翻译 + setPendingState 承载）
import { PROTOCOL_TOOL_NAMES } from '../domain/protocolTools'
// 2026-11-28 审计：压缩提示策略收敛到 domain（2026-12-04 ADR-022 F 改为 token 百分比）
import { compactHint } from '../domain/compactionPolicy'
import { archiveTail, isMarkerUsable } from '../domain/conversationArchive.js'
import { estimateHistoryTokens } from '../domain/compactionPlan'
import { buildHistory } from './conversationHistory'

// ticket 04：对话最小闭环（D0 §2/§3.4）——输入发送 → Gateway 流式 → 消息/呼吸光条/推理展示
// 消费 02：streamChat（四档 basic）+ ModelRouter（默认 Flash）；错误分支：Key 失效内嵌更新 / 服务故障提示

export interface ToolCallMsg {
  id?: string // 2026-08-15 P2：稳定 id（会话内递增——同 args 卡并存的精确定位键；旧存档无 id → 渲染/定位 fallback）
  name: string
  args: Record<string, unknown>
  status: 'pending' | 'done' | 'need-approval' | 'file-approval' | 'error' | 'reverted'
  result?: string
  rawResult?: string // 2026-08-05：API 回填用完整结果（UI 展示用 result 摘要）——read 完整内容防模型反复读同文件
  file?: string // write/edit 成功写入的文件路径（回滚目标）
  canRevert?: boolean // 写前已快照——可回滚
  hidden?: boolean // 2026-08-08 O2：UI 隐藏（如 check-capability 能力齐备时默认不展示——结果仍回填模型上下文）
}
interface Msg {
  role: 'user' | 'assistant'
  content: string
  reasoning?: string
  status: 'streaming' | 'done' | 'error'
  error?: string
  toolCalls?: ToolCallMsg[]
  id?: string // 2026-08-15 Q5：稳定 id（React key——防索引漂移；旧存档无 id → 渲染 fallback 索引）
}
export type { Msg }

// P1-05 阶段 1：工具格式化/关键假设/协议信号/行动承诺判定已提取到 conversationFormat.tsx

export default function ConversationPanel({
  rootPath,
  currentFile,
  onKeyExpired,
  onWorkingChange,
  onApprovalChange,
  onApprovalResolved,
  onActionPromiseHint,
  externalRequest,
  stopRequest,
  onExternalConsumed,
  onToolResult,
  onUserMessage,
  onGoalConfirmed,
  onPlanConfirmed,
  onTurnSettled,
  taskId,
  onGoalRejected,
  onPlanRejected,
  onTaskStateRestored,
  goalConfirmed,
  planConfirmed,
  goalSeq,
  recentFilesExternal,
  initialPrompt,
  onSessionStart,
  sessionId: sessionIdProp,
}: {
  rootPath?: string | null
  sessionId?: string // P1 修复：会话 ID 由 MainWorkspace 持有——Tab 切换/重挂载不得生成新会话
  currentFile?: string | null // 08 快捷键 Cmd+E：当前选中文件（@引用——D0 §6）
  onKeyExpired: () => void
  onWorkingChange?: (working: boolean) => void
  onApprovalChange?: (pending: boolean) => void // 2026-08-04 审计修复（D2）：有待批准工具操作时上报（状态栏提示——键盘用户感知）
  onApprovalResolved?: (result: 'approved' | 'rejected') => void // P1：授权结果（队列恢复依据）
  onActionPromiseHint?: (hint: string | null) => void // 2026-08-05 用户反馈 2：isActionPromise 提示不插入对话流（污染阅读）——状态栏非侵入提示
  externalRequest?: string | null
  /** 2026-11-29 审计修复（P1-3-2）：外部请求停止当前生成（队列取消 running 任务时用）。
   *  自增计数触发——与 externalRequest 同一「外部命令」模式，避免引入命令式 ref。 */
  stopRequest?: number
  onExternalConsumed?: () => void
  onToolResult?: (r: { name: string; file?: string; ok: boolean }) => void
  onUserMessage?: (text: string) => void
  // 2026-08-04：目标确认回写——模型输出【目标确认：xxx】→ 上报 MainWorkspace（更新台账标题/快照 + 项目 README）
  // 2026-08-07 无阶段重构 S4：onRequirementConfirmed → onGoalConfirmed / requirementConfirmed → goalConfirmed + planConfirmed
  onGoalConfirmed?: (title: string) => void
  /** 2026-11-30：本回合收口（成功/失败）——队列任务据此收口（见 MainWorkspace.handleTurnSettled） */
  onTurnSettled?: (failed: boolean) => void
  /** 2026-11-30：当前任务（问题台账 id）——用量条目按任务归属（spec usage-cost R1 此前 taskId 恒空） */
  taskId?: string | null
  onPlanConfirmed?: () => void // 2026-08-07 执行确认卡【确认执行】→ MainWorkspace setExecutionConfirmed（结构化确认——替代确认词）
  // 2026-08-15 D1：拒绝路径对称回调（MainWorkspace 渲染镜像回退——修复「拒绝被 effect 反转」双权威缺陷）
  onGoalRejected?: () => void
  onPlanRejected?: () => void
  // ADR-013：任务快照恢复（确认位）→ MainWorkspace 渲染镜像同步（领域权威在 stateRef）
  onTaskStateRestored?: (state: { goalConfirmed: boolean; planConfirmed: boolean }) => void
  goalConfirmed?: boolean // 2026-08-06 需求阶段门控（无阶段重构 S4：目标确认）：用户确认（MainWorkspace state）→ 渲染镜像（状态机权威在 stateRef）
  planConfirmed?: boolean // 2026-08-07 无阶段重构 S4：执行确认（ExecutionConfirmCard——目标确认后用户确认执行方案）
  goalSeq?: number // 2026-08-07 无阶段重构 S4：目标确认次数——每次确认 = 任务边界（clearTrust 驱动）
  recentFilesExternal?: string[]
  // 2026-08-04 体验修复：启动页首句 → 进入工作区自动发送（说了就直接开始；输入框不预填）
  initialPrompt?: string
  // 2026-08-08 会话日志（用户「每次应该是单独的会话日志」）：挂载（进入对话）生成 UUID 会话 ID → 上报 MainWorkspace
  // （goal-confirmed/exec-confirmed 等 MainWorkspace 侧事件归属同一会话；chatKey+1 新会话 remount → 新 ID）
  onSessionStart?: (sessionId: string) => void
}) {
  // 2026-08-08 会话 ID：进入实际对话（本组件挂载）时生成——决定日志文件归属（timeline-<id>.jsonl / chat-<id>.jsonl）
  // P1 修复：优先使用 MainWorkspace 传入的稳定会话 ID；仅独立测试/旧调用方回退到自生成
  const [generatedSessionId] = useState<string>(() =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
  )
  const sessionId = sessionIdProp ?? generatedSessionId
  const tlog = useTimelineLog(sessionId)
  const chatRef = useRef<{
    msgs: Array<{
      role: string
      content: string | null
      tool_calls?: unknown[]
      tool_call_id?: string
      reasoning_content?: string
    }>
    depth: number
  } | null>(null)
  const sessionRef = useRef(0) // 会话隔离：每次发送递增——旧会话事件/续聊失效
  const streamingSidRef = useRef(0) // 2026-08-04：当前活跃流 sid——停止（sid++）后旧流 chunk 忽略（applyChunk 只处理活跃流）
  // V1.5 S2 A-017：同轮并存挂起标记——本轮流中出现协议工具后，同轮后续普通工具一律挂起
  // （Spike-4 实证「同响应混合协议+普通工具」：协议工具置 pending 等用户决策 → 普通工具无意义
  // ——挂起不执行，结果引导模型等确认后重试；deriveDecisionPoint 单决策点互斥语义的流式承载）
  const suspendRoundRef = useRef(false)
  // V1.5 S3：文本标记降级引导计数——每会话最多 3 次自动引导（模型连续输出标记不改用工具则停，
  // 防 silent 续聊空转；超过转用户可见提示——等用户输入/手动处理）
  const textFallbackCountRef = useRef(0)
  const applyChunkRef = useRef<
    | ((c: {
        type: string
        text?: string
        toolCall?: { name: string; args: Record<string, unknown> }
      }) => void)
    | null
  >(null)
  useEffect(() => {
    applyChunkRef.current = applyChunk
  }) // 每次渲染同步最新 applyChunk
  // 2026-08-08 会话日志：挂载（进入对话）→ 会话 ID 上报 MainWorkspace（其 timeline 事件归属本会话）
  useEffect(() => {
    onSessionStart?.(sessionId)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  // 2026-08-15 补齐：会话创建事件（06 §1.6 conversation.created——会话文件创建点可观测）
  useEffect(() => {
    tlog('conversation.created', { session: sessionId }, 'system')
  }, [sessionId]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // 永久 listener：不随 runChat off（off 竞争会导致 done 事件丢失——invoke resolve 与 stream-chunk 投递顺序）
    // 2026-08-04 修复（用户「按停止没反应」）：streamingSidRef 检查——只处理当前活跃流的 chunk（停止 sid++ 后旧流 chunk 忽略）
    const off = window.neonforge.gateway.onStreamChunk((chunk) => {
      if (sessionRef.current === 0 || streamingSidRef.current !== sessionRef.current) return // 无活跃会话 / 旧流（已停止）——忽略
      applyChunkRef.current?.(chunk)
    })
    return off
  }, [])
  const [input, setInput] = useState('')
  const [working, setWorking] = useState(false)
  const [workingStage, setWorkingStage] = useState('等待回复…')
  // 2026-08-08 B 修复（feedback.log「候选+确认卡不能同时出来」）：候选点击后标记已选（消息索引 → 选项索引）——
  // 跨消息视觉：旧候选消息不再显示可点按钮（已选态），确认卡接管决策（决策点互斥）
  const [chosenCandidates, setChosenCandidates] = useState<Record<number, number>>({})
  // A-005 平衡：rejectedCardIdx 仅用于**无快照的 execSignal 兜底卡**（write 拦截场景——无结构化方案，
  // 拒绝后模型重提议前该消息信号仍在）；结构化方案卡（dcKind 快照）拒绝后由领域状态自然消失（不依赖索引）
  const [rejectedCardIdx, setRejectedCardIdx] = useState<{
    goal?: number
    execution?: number
    achievement?: number
  }>({})
  // ADR-015：信任模式（strict/standard/delegated）——main 持久化权威，renderer 镜像；
  // 旧 nf-delegate-lowrisk 由 useTrustPolicy 一次性迁移（'1' → delegated）后删除。
  const { mode: trustMode } = useTrustPolicy()
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef('')
  // 2026-08-04 审计修复（A3）：textarea DOM ref——场景卡点击预填后聚焦输入框（原焦点停卡片，需再点输入框）
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  // 2026-08-04 体验修复（用户实测：启动页输入句预填多余）：initialPrompt 进入工作区自动发送——说了就直接开始
  // （区别于 externalRequest「预填+自动发送」复跑语义；initialPrompt 只用于启动页首句）
  const sendRef = useRef<SendFn>(async () => {})
  // 2026-11-29（P1-3-2）：停止入口的延迟绑定——stopRequest effect 可能在 hook 初始化前跑
  const stopGenerationRef = useRef<(() => Promise<void>) | null>(null)
  // P1-3-4（2026-11-30）：文本确认 → 卡按钮同源回调（props 只能在 hook 之后读取——ref 迟绑定）
  const onGoalConfirmedRef = useRef<((title: string) => void) | undefined>(onGoalConfirmed)
  const onTurnSettledRef = useRef<((failed: boolean) => void) | undefined>(onTurnSettled)
  const taskIdRef = useRef<string | null>(taskId ?? null)
  const onPlanConfirmedRef = useRef<(() => void) | undefined>(onPlanConfirmed)
  // 2026-11-29（P1-3-2）：已处理的 stopRequest 计数（避免重复触发）
  const stopSeenRef = useRef(0)
  // 2026-08-06 DDD 落地（progress-aware 卡住检测——领域层状态）：连续无进展计数 + 升级次数（不可变 StuckState）+ 已读文件集合
  const stuckStateRef = useRef(initialStuckState)
  // research→propose：分析期连续纯 web 轮 streak（与 StuckDetector 分立；确认后清零）
  const webOnlyStreakRef = useRef(0)
  const researchProposeNudgedRef = useRef(false)
  const planWasRejectedRef = useRef(false)
  const planRejectNudgedRef = useRef(false)
  // S5：toolsAvailable 能力快照（require-advance 前提——工具不可用时逼「推进」不逼调工具；
  // 由 check-capability 结果更新；无检测记录默认 true——工具总是可用）
  const capReadyRef = useRef(true)
  // 2026-08-14 会话状态机（Task 聚合——S2 迁移）：原 7 个散 ref（plannedFiles/producedFiles/goalAchieved/
  // lastToolFailed/filesApproved/goalConfirmed/planConfirmed）合并为单一 ConversationState——
  // 读 = stateRef.current.x；写 = useConversationState 转换方法（Q1a+Q2——唯一入口）
  // 2026-08-15 DDD 重建：transition 内 diff 派生领域事件 → tlog 落盘（一处接入覆盖全部状态转换——
  // task.*/session.*/plan.* 事件自动发出；事件目录 domain/timeline.ts 对齐 06 文档）
  const {
    stateRef,
    version: stateVersion, // A-005：转换计数——读 ref 的渲染点依赖它触发重渲染（卡隐藏/内容切换）
    confirm,
    reject,
    grantPlan,
    rejectApproval,
    applyTool,
    setPending: setPendingState,
    clearPendingSilently,
    resetRejectStreak,
    // 2026-11-30 P1-1：同一会话再次进入 resolution 前重新打开确认位
    reopenResolution,
    setFilesApproved,
    restorePlanned,
    restoreTaskState,
    authorizeQuick,
    clearQuick,
    autoConfirmPlanQuick,
    autoResolveQuick,
  } = useConversationState({
    emit: (type, detail) => tlog(type, detail, 'system'),
    // BC-14：方案确认 → 验收标准从 verificationPlan 派生（权威记录在 main；无来源记录为空）
    onPlanConfirmed: (plan) => {
      // ADR-015：方案确认即记录清单（planConfirmed）——main 委托边界二次校验的权威数据源。
      // 注意：不置 approve-files 的 approved（避免把方案确认变成批量批准；恢复时 filesApproved 不被误置）。
      const files = (plan.files ?? []).map((f) => trustPath(f.path))
      if (files.length > 0) void window.neonforge.plannedFiles?.addPlan?.(files)
      void window.neonforge.acceptance?.derive(
        sessionId,
        plan.verificationPlan ?? [],
        'plan-verification',
      )
    },
    onTaskBoundary: () => {
      void window.neonforge.acceptance?.clear(sessionId)
      void window.neonforge.changeset?.clear(sessionId)
    },
    // V2 信任模式：根外文件永不进入自动批准清单（清单派生时过滤；根外写入只能逐次授权）
    rootPath,
    // P3a（ADR-024）：清单路径与门控同一基准（下方 trustPath 的惰性引用——调用时已初始化）
    trustPath: (p) => trustPath(p),
  })
  // P1-05 阶段 5：消息状态/持久化（历史恢复与决策点快照）
  const {
    messages,
    messagesRef,
    nextMsgId,
    setMessages,
    sessionReady,
    compactionMarkerRef,
    compactionVersion,
    onCompactionMarkerChange,
  } = useMessageStore({
    rootPath,
    setPendingState,
    stateRef,
    stateVersion,
    restoreTaskState,
    onTaskStateRestored,
  })
  // 2026-08-04 审计修复（D2）：有待批准工具操作 → 上报状态栏提示（need-approval 出现/消失）
  // 2026-08-07 无阶段修复（输入≠打断）：send 排队判定用（待授权时模型停住等批准，
  // 用户输入直接处理不排队——排队会卡在授权等待；模型产出中才排队衔接）
  // 2026-08-14 S2b：授权等待接入状态机单一 PENDING（pending='approval'——A0 §3.2 授权卡同属会话级 pending）
  // 2026-08-15 D5：互斥——确认卡 pending（goal/execution/achievement——done 分支 setPending 置位）优先，
  // 授权卡 pending 只在当前无确认卡 pending 时置位（A0：pending 只有一个——决策点互斥，用户先处理先弹的卡）
  // 2026-11-24 审计裁定（双路径）：授权卡 pending 由本 effect 对消息工具卡对账置位（不是 deriveDecisionPoint
  // 的 approval 分支）——授权内容在工具卡自身（decisionContent.approval 非必需），先到决策点优先；
  // 领域纯函数仍保留 approval 分支供可提供 pendingActions 的调用方使用（见 00-domain-authority §3.3）。
  useEffect(() => {
    // 等会话恢复完成：首渲染 messages 还是空数组，若此时按快照 pending 对账会先清掉 approval 再经
    // transition 重建（派生 pending_set/decision.requested 假事件）。恢复后 messages 与任务态一致再对账。
    if (!sessionReady) return
    // 2026-11-30 全量审计 P1-21：扫全部消息（既有语义）——批准/授权卡无论挂在哪条历史消息上，
    // 都是用户可处理的待决策事实。真正要防的是「pending 已被更新的决策点占用时旧卡仍可点」，
    // 那由渲染条件负责（见下方 need-approval / file-approval 分支），不在这里丢弃。
    const hasApproval =
      messages.some((m) =>
        m.toolCalls?.some((c) => c.status === 'need-approval' || c.status === 'file-approval'),
      ) ?? false
    if (hasApproval && stateRef.current.pending === 'none') {
      setPendingState('approval')
    } else if (!hasApproval && stateRef.current.pending === 'approval') {
      clearPendingSilently()
    }
    onApprovalChange?.(hasApproval)
  }, [messages, onApprovalChange, sessionReady])
  // P1-05 阶段 5：卡弹出/状态变化遥测
  useConversationTelemetry({
    messages,
    stateRef,
    stateVersion,
    tlog,
    working,
  })
  // D3（ADR-005）：启动恢复——main plannedFilesStore 权威（批准事实跨重启）→ 本地镜像
  // 恢复后模型继续写清单内文件不需重新批量授权（与问题台账 authorized 恢复同构）
  useEffect(() => {
    let cancelled = false
    window.neonforge.plannedFiles
      ?.load()
      .then((d) => {
        if (!cancelled) restorePlanned(d.files, d.approved)
      })
      .catch(() => {
        /* 恢复失败——保持初始空镜像（镜像优先策略） */
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // 2026-08-14 用户实测卡死修复（timeline 0219a516）：确认卡唯一性——模型连发消息时卡固定在
  // 「最后一条信号消息」上不漂移。**O(n) 倒序单次扫描**预计算三个信号索引（useMemo 缓存——
  // 消息列表不可控（compaction 阈值 100+ 条），每渲染 O(n²) 不可接受；此方案 O(n) 一次 + 渲染 O(1) 查表）
  const lastSignalIdx = useMemo(() => {
    let exec = -1
    let goal = -1
    let achieve = -1
    for (let k = messages.length - 1; k >= 0; k--) {
      const x = messages[k]
      if (x.role !== 'assistant') continue
      // V1.5 S2 A-017：信号消息定位识别协议工具（propose_goal/propose_plan/report_completion）——
      // 协议工具置 pending 后卡挂在该消息下（文本探测只认标记——协议路径消息无标记 → 卡不弹缺口）
      if (
        exec === -1 &&
        (hasProtoCall(x, 'propose_plan') ||
          (x.toolCalls ?? []).some((c) =>
            isSideEffectAction(c.name, String(c.args?.command ?? '')),
          ))
      )
        exec = k
      if (goal === -1 && hasProtoCall(x, 'propose_goal')) goal = k
      if (achieve === -1 && hasProtoCall(x, 'report_completion')) achieve = k
      if (exec !== -1 && goal !== -1 && achieve !== -1) break
    }
    return { exec, goal, achieve }
  }, [messages])
  // 用户确认/拒绝（MainWorkspace state = 展示镜像——不再从 prop 同步状态机，防拒绝被反转；D1 2026-08-15）
  // 2026-08-14 审计发现：原 useEffect 只同步 true 方向——拒绝（userRejected 只改 stateRef）后 prop 仍 true
  // → effect 立即把回退反转回 true（「重新描述需点两次」根因）。现状态机唯一权威 = stateRef；
  // MainWorkspace 的 goalConfirmed/planConfirmed 仅作渲染镜像（由确认/拒绝回调显式设置，双向对称）。
  // 2026-08-05：renderer 侧「已规划」标记 + 确认门控 ref 已并入状态机（stateRef——见上方 S2 迁移）；保留注释链：
  // filesApproved → stateRef.filesApproved；goal/execConfirmed → stateRef.goalConfirmed/planConfirmed；
  // lastToolFailed → stateRef.lastToolFailed（applyToolResult 唯一写入口）
  useEffect(() => {
    if (initialPrompt && initialPrompt.trim()) {
      inputRef.current = initialPrompt.trim()
      setInput('')
      // 下一 tick 发送（等 sendRef 同步——send 读 inputRef 已就绪）
      setTimeout(() => void sendRef.current(), 50)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    if (externalRequest && typeof externalRequest === 'string' && externalRequest.trim()) {
      const text = externalRequest.trim()
      inputRef.current = text
      setInput(text)
      onExternalConsumed?.()
      // 下一 tick 发送（等 state 同步——send 读 inputRef 已就绪）
      setTimeout(() => void sendRef.current(), 50)
    }
  }, [externalRequest])
  // 2026-11-29 审计修复（P1-3-2）：队列里取消运行中的任务 → 真正停止生成。
  // 原实现只把队列状态翻成 cancelled，聊天侧照跑（孤儿任务，仍计费）。
  useEffect(() => {
    if (!stopRequest || stopRequest === stopSeenRef.current) return
    stopSeenRef.current = stopRequest
    void stopGenerationRef.current?.()
  }, [stopRequest])
  // 2026-08-04 授权架构 v4：任务边界 = 目标确认（新目标任务开始）——清除任务级信任（授权自动收回）
  // 2026-08-07 无阶段重构 S4：原 stageAdvance?.seq（阶段推进）→ goalSeq（目标确认次数——每次确认 = 任务边界，覆盖首确认与后续新任务）
  const lastGoalSeqRef = useRef(goalSeq ?? 0)
  useEffect(() => {
    const seq = goalSeq ?? 0
    // P1 修复：仅「goalseq 增加」才是新任务边界；组件重挂载（Tab 切换/会话恢复）不得清空任务信任与计划快照
    if (seq > lastGoalSeqRef.current) clearTrust()
    lastGoalSeqRef.current = seq
  }, [goalSeq])
  // 2026-08-07 无阶段重构修复（执行确认卡删除——dock 顶部全清，用户「最上面的那块都不需要了」）：
  // execConfirmedHandledRef 自动 silent 触发删除——执行确认现在靠用户打字确认词（「可以/确认」）作为普通用户消息
  // 发送（模型看到确认 + planConfirmed=true → forceTool 强制产出）——旧 effect 与用户消息双重发送冲突
  // （398 实测：「可以」消息 + silent「用户已确认执行」排队/打断——双触发）
  // P1-05 阶段 3：@引用浮层与输入区本地状态已移至 ConversationComposer

  // 处理单个流式事件（当前轮次——写入最后一条 assistant 消息）
  // 2026-08-04：流式累积（事件层）——React StrictMode 会双调 setMessages updater，副作用（日志/工具执行）放 updater 内会重复执行（实测对话日志每条记录两次）
  // 2026-08-15 Q3：reasoning 累积 + onReasoning/setWorkingStage 全部上移到事件层（原 updater 内调用外部回调——坑 32 违反残留）
  const streamingRef = useRef<{ content: string; reasoning: string; toolCalls: ToolCallMsg[] }>({
    content: '',
    reasoning: '',
    toolCalls: [],
  })
  // 2026-08-07 无阶段重构 S4：TurnKind/turnKindRef 删除（advanceChat 随阶段体系移除——无 advance-turn；send/maybeContinue 不再需要轮次类型标记）
  // S4 完成对账（不变量 4 接线）：已解决卡条件 = verifyCompletion(claim, systemState).ok
  // V1a 系统代跑（main IPC——mock/降级无则纯逻辑）+ V1b diff 派生（领域层单源）→ 判定：
  // ok → 置 resolution 决策点（弹已解决卡）；ok=false → evidence_missing 打点 + 回填引导（模型重新输出带证据声明）
  // ADR-004：领域层同步消费快照——IO（代跑）在应用层（此处 await 后快照进 verifyCompletion）
  // 引导护栏（S4 复审）：连续引导计数——≥2 次证据不足不再自动 send（防回填死循环——坑 103 同构：
  // 任何自动机制必须配套收敛判定；超限后停止自动引导，用户可见引导消息后手动处理）
  const evidenceGuideCountRef = useRef(0)
  // evidence_missing 后纯文本收尾 → 再催 report_completion（每会话最多 1 次；对齐 planReject nudge）
  const evidenceReportNudgedRef = useRef(false)
  // 排队衔接（输入≠打断）——多槽队列（连续发送按序送达；verifyThenResolve 对账引导也写入此队列）
  const pendingSendRef = useRef<Array<{ text: string; fromCard?: boolean }>>([])

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight })
  }, [messages, working])

  // P1-05 阶段 4c：轮次编排已提取到 useChatEngine.ts（send/runChat/maybeContinue/finishError/retryFailedTurn）
  const workingRef = useRef(false)
  useEffect(() => {
    workingRef.current = working
  }, [working])
  // P1-05 阶段 5：完成声明系统对账（V1a 代跑 + V1b diff → resolution 决策点/回填引导）
  const verifyThenResolve = useEvidenceVerification({
    autoResolveQuick,
    evidenceGuideCountRef,
    onActionPromiseHint,
    pendingSendRef,
    rootPath,
    reopenResolution,
    sendRef,
    sessionId,
    sessionRef,
    setPendingState,
    stateRef,
    tlog,
    workingRef,
  })
  // 2026-08-04 体验修复：流式 done 通知——runChat 尾部等 done（working 及时释放，用户快速「确认推进」不被拦）
  const doneNotifierRef = useRef<(() => void) | null>(null)
  // 2026-08-07 无阶段重构 S4：pendingAdvanceRef（阶段推进排队）删除——advanceChat 随阶段体系移除
  // 2026-08-04 授权架构 v4：任务级信任集合——「允许并记住」的文件（沙箱内 write/edit 自动）；阶段推进（确认推进=新任务）自动清除
  const [taskTrust, setTaskTrust] = useState<string[]>([])
  const taskTrustRef = useRef<string[]>([])
  // ADR-014：假设来源证据——用户在本会话中确认过的澄清文本/点选过的候选标签
  const clarifyEvidenceRef = useRef<Set<string>>(new Set())
  const chosenEvidenceRef = useRef<Set<string>>(new Set())
  const trustPath = (p: unknown): string => {
    const s = String(p ?? '')
    if (!s) return rootPath ? `${rootPath}/` : ''
    // #6 真机 2026-08-30（P1-6）：剥模型误带的任务目录前缀（双重嵌套——批准注册与门控匹配统一基准）
    return resolveSandboxPath(rootPath ?? '', s)
  }
  const isTrusted = (args: Record<string, unknown>): boolean =>
    taskTrustRef.current.includes(trustPath(args.path ?? args.filePath ?? ''))

  // P1-05 阶段 4b：流式事件处理（依赖在定义处全部就绪后创建；applyChunkRef 在 effect 中同步）
  const applyChunk = createApplyChunk({
    applyTool,
    autoConfirmPlanQuick,
    trustMode,
    doneNotifierRef,
    evidenceGuideCountRef,
    evidenceReportNudgedRef,
    isTrusted,
    messages,
    messagesRef,
    nextMsgId,
    onActionPromiseHint,
    onToolResult,
    onWorkingChange,
    planRejectNudgedRef,
    planWasRejectedRef,
    recentFilesExternal,
    researchProposeNudgedRef,
    sanitizeAssumptions: (assumptions) =>
      sanitizeAssumptionSources(assumptions, {
        clarified: clarifyEvidenceRef.current,
        chosen: chosenEvidenceRef.current,
      }),
    rootPath,
    sendRef,
    sessionId,
    setMessages,
    setPendingState,
    setWorking,
    setWorkingStage,
    stateRef,
    streamingRef,
    stuckStateRef,
    suspendRoundRef,
    textFallbackCountRef,
    tlog,
    trustPath,
    verifyThenResolve,
    webOnlyStreakRef,
  })

  // P1-05 阶段 4c：轮次编排 hook（与 useToolApproval 互引：approveAllToolCalls 迟绑定读取）
  const {
    acquireChain,
    compactionMarker,
    contextWindowTokens,
    maybeContinue,
    retryFailedTurn,
    send,
    stopGeneration,
    flushPendingSend,
  } = useChatEngine({
    capReadyRef,
    chatRef,
    compactionMarkerRef,
    doneNotifierRef,
    getApproveAllToolCalls: () => approveAllToolCalls,
    inputRef,
    messagesRef,
    nextMsgId,
    onActionPromiseHint,
    onCompactionMarkerChange,
    onUserMessage,
    onWorkingChange,
    // P1-3-4（2026-11-30）：文本确认走与卡按钮相同的组件层回调（任务边界/确认位镜像）
    onGoalConfirmed: (title) => onGoalConfirmedRef.current?.(title),
    onPlanConfirmed: () => onPlanConfirmedRef.current?.(),
    onTurnSettled: (failed) => onTurnSettledRef.current?.(failed),
    taskIdRef,
    pendingSendRef,
    recentFilesExternal,
    confirm,
    reject,
    authorizeQuick,
    clearQuick,
    trustMode,
    rootPath,
    sendRef,
    sessionId,
    sessionRef,
    setInput,
    setMessages,
    setPendingState,
    setWorking,
    setWorkingStage,
    stateRef,
    streamingRef,
    streamingSidRef,
    stuckStateRef,
    suspendRoundRef,
    tlog,
    trustPath,
    workingRef,
  })

  // 2026-11-29（P1-3-2）：停止入口绑定——stopRequest effect 经 ref 调用，不依赖 hook 顺序
  stopGenerationRef.current = stopGeneration
  // P1-3-4：文本确认路径要复用卡按钮的组件层回调（props 在 hook 调用之后才可用——ref 迟绑定）
  onGoalConfirmedRef.current = onGoalConfirmed
  onPlanConfirmedRef.current = onPlanConfirmed
  onTurnSettledRef.current = onTurnSettled
  taskIdRef.current = taskId ?? null

  const addTrust = (args: Record<string, unknown>): void => {
    // 2026-08-06 安全漏洞（用户反馈「启动服务没弹授权卡」）：bash 点「允许并记住」→ trustPath('') fallback rootPath → 整个项目根被信任 → 后续所有 bash 绕过授权！
    // 修复：只信任「文件路径类」工具（write/edit 的 path）——bash 无 path 一律不进入信任（bash 高危永远单独确认）
    if (!args.path && !args.filePath) return
    const p = trustPath(args.path ?? args.filePath ?? '')
    if (!p || taskTrustRef.current.includes(p)) return
    // 2026-08-04 授权架构 v4：只信任沙箱内（项目根内）——沙箱外 write/edit 永不进入信任集合（每次弹卡——安全底线）
    // 2026-11-24 审计修复：原 `p.startsWith(rootPath)` 是字符串前缀判定，根 `/x/app` 时
    // `/x/app-evil/f` 也会被当作根内写入信任集合；canTaskTrust 用路径段边界（与 main realpath 边界同语义）。
    if (!canTaskTrust(p, rootPath)) return
    taskTrustRef.current = [...taskTrustRef.current, p]
    setTaskTrust(taskTrustRef.current)
  }
  const clearTrust = (): void => {
    taskTrustRef.current = []
    setTaskTrust([])
    webOnlyStreakRef.current = 0
    researchProposeNudgedRef.current = false
    planWasRejectedRef.current = false
    planRejectNudgedRef.current = false
    evidenceGuideCountRef.current = 0
    evidenceReportNudgedRef.current = false
    // 2026-08-05：阶段推进 = 任务边界；2026-08-07 无阶段重构 S4/S5：目标确认（goalSeq）= 任务边界——approve-files 幂等标记同步重置（新任务需重新规划授权）
    // 2026-08-14 S2：状态机字段（完整任务边界重置由 userConfirmed('goal') 承担——此处仅即时清幂等标记）
    setFilesApproved(false)
    // 2026-08-15 D2：任务边界同步 main（filesApprovedRef 复位——否则跨任务 write 规划门控失效）
    // D3（ADR-005）：PlannedFiles 权威在 main——任务边界经 planned-files:reset 同步落盘
    try {
      void window.neonforge.plannedFiles?.reset()
    } catch {
      /* 重置失败不影响——renderer 门控仍生效 */
    }
  }

  // 2026-08-07 无阶段重构 S4：advanceChat（阶段推进自动触发）删除——无阶段无阶段切换；
  // 目标确认/执行确认后由用户消息驱动（send 正常流程），不再有内部阶段指令

  // L3 授权：允许执行（approved=true）/ 拒绝（标记拒绝）
  // 2026-08-04 重构（用户：「搭档处理中」卡住根因）：按消息定位工具卡更新——原固定更新最后一条消息，
  // 续聊已追加新 streaming 消息时错位（工具结果回填错位 → maybeContinue 看不到 done → 链中断 + working 卡）
  // 2026-08-15 Q1b：工具授权 handler 封装（useToolApproval——批准/拒绝/记住/合并/回滚/停止）
  const {
    approveToolCall,
    rejectToolCall,
    rememberAndApprove,
    approveAllRemember,
    approvePlan,
    revertToolCall,
    stopToolCall,
    approveAllToolCalls,
  } = useToolApproval({
    setMessages,
    tlog,
    fmtToolResult,
    rootPath,
    trustMode,
    sessionId,
    onToolResult,
    onApprovalResolved,
    applyTool,
    grantPlan,
    rejectApproval,
    addTrust,
    acquireChain,
    maybeContinue,
    flushPendingSend,
    chatRef,
    sessionRef,
    streamingSidRef,
    streamingRef,
    setWorking,
    onWorkingChange,
    setWorkingStage,
  })

  const demo = getDemoBridge()
  // 2026-08-07 无阶段重构 S4：demoFlow（DeliveryFlowPanel demo 通道）删除——阶段卡随阶段体系移除
  // 2026-11-28 审计（D-2）：DigitalDeliveryPanel / TrustLadderPanel / DoDAlignPanel 三块演示面板删除——
  // 产品运行时不可达（demo 标志只由测试 mock 注入）；生产等价物分别是 OutputPanel+DeliveryPanel、
  // 设置页信任模式控件、验收项流程（TrustLadder 的 L1–L4 阶梯叙事保留在 ADR-015）
  //
  // 2026-12-04 ADR-022 F：压缩提示从「24 条计数」（虚假提示）改为 token 百分比——
  // 提示线和触发线同一坐标系（50% 预警 / 60% 真实压缩）；「已压缩」态由标记驱动。
  // 生产路径：请求视图（摘要 + 存档尾部）的估算 token / 模型窗口；
  // demo.compactUsagePct 是测试/演示注入通道（产品运行时无 demo 字段）。
  //
  // 性能：估算要遍历整个存档（大文件正文可达几十万字符）——**回合空闲时才算**
  // （working=true 期间流式 chunk 逐字更新 messages，全部跳过；落定后 working=false 再算）。
  // demo 走同步路径（像素基线即时）。
  const [compactNote, setCompactNote] = useState<string | null>(null)
  useEffect(() => {
    if (demo?.compactUsagePct !== undefined) {
      setCompactNote(
        compactHint({
          estimatedTokens: Math.round(
            (demo.compactUsagePct / 100) * (demo.compactWindowTokens ?? 128_000),
          ),
          contextWindowTokens: demo.compactWindowTokens,
          compacted: demo.compactUsagePct > 0 && demo.compacted === true,
        }),
      )
      return
    }
    if (working) return
    const marker = compactionMarker()
    // 请求视图与 compactIfNeeded 的重建口径一致：有（可用）标记 = 摘要 + 尾部
    const usable = marker && isMarkerUsable(messages, marker) ? marker : null
    const view = usable
      ? [
          { role: 'system', content: usable.summary },
          ...buildHistory(archiveTail(messages, usable).tail),
        ]
      : buildHistory(messages)
    setCompactNote(
      compactHint({
        estimatedTokens: estimateHistoryTokens(view),
        contextWindowTokens: contextWindowTokens(),
        compacted: !!usable,
      }),
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [working, messages, compactionVersion, demo, sessionReady])

  return (
    <div className="nf-chat">
      {compactNote && (
        <div className="nf-compact">
          <IconClock size={12} /> {compactNote}
        </div>
      )}
      <div
        className="nf-chat__list"
        ref={listRef}
        aria-live="polite"
        aria-relevant="additions text"
        tabIndex={0}
        aria-label="对话消息列表"
      >
        {messages.length === 0 && (
          <div className="nf-scenes">
            <p className="nf-placeholder">想解决什么？直接说，或从这些开始：</p>
            <div className="nf-scenes__grid">
              {SCENES.map(({ icon: Icon, label, q }) => (
                <button
                  key={label}
                  type="button"
                  className="nf-scene"
                  onClick={() => {
                    setInput(q)
                    inputRef.current = q
                    textareaRef.current?.focus()
                  }}
                >
                  <span className="nf-scene__icon">
                    <Icon size={20} />
                  </span>
                  <span className="nf-scene__label">{label}</span>
                  <span className="nf-scene__q">{q}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {/* S3（§4.1）：拒绝超限回退——rejectStreak ≥3 状态栏提示澄清（不弹卡轰炸；同一决策点协商保护） */}
        {stateRef.current.rejectStreak >= 3 && (
          <div className="nf-reject-overflow" role="status">
            连续拒绝了 3 次——建议澄清需求或重新描述，让搭档换个方向
          </div>
        )}
        {messages.map((m, i) => (
          <div key={m.id ?? i} className={`nf-msg nf-msg--${m.role}`}>
            {m.role === 'assistant' && m.status === 'streaming' && <span className="nf-breath" />}
            {m.role === 'user' && <span className="nf-msg__role">你</span>}
            <div
              className={`nf-msg__body${m.role === 'assistant' && m.status === 'streaming' && !m.content ? ' nf-msg__body--thinking' : ''}`}
            >
              {/* 2026-08-04：展示前 cleanContent 清洗（字面转义/连续换行/行尾空白）——只影响展示，API 发送原文
                  2026-08-05：stripCandidates 剥离 <candidates> 候选块（不露标记；候选渲染为按钮组）+ stripTags 去模型自发尖括号标签（实测 <one-question>，去标签留内容） */}
              {m.content
                ? cleanContent(stripTags(stripCandidates(m.content)))
                : m.status === 'streaming'
                  ? '搭档处理中…'
                  : m.error === 'empty-response'
                    ? '搭档没有返回内容——请重试或换个说法'
                    : m.status === 'error'
                      ? '处理失败'
                      : ''}
              {m.error === 'key-invalid' && (
                <button type="button" className="nf-config__link" onClick={onKeyExpired}>
                  要不要更新一下？
                </button>
              )}
              {m.status === 'error' && m.error !== 'key-invalid' && (
                <button
                  type="button"
                  className="nf-msg__retry"
                  disabled={working}
                  onClick={() => void retryFailedTurn()}
                >
                  重试
                </button>
              )}
            </div>
            {/* 2026-08-05 方案 3：结构化候选按钮——模型 <candidates> 块 → 可点击按钮（点选发送选项文本，不走序号解析）
                体验反馈：竖排 + 行首序号（① ② ③）——序号仅展示，发送仍用选项文本 */}
            {m.role === 'assistant' &&
              m.status === 'done' &&
              m.content &&
              // V1.5-S4：文本标记只走降级引导（不产卡）；候选按钮与协议工具卡互斥——同一消息
              // 含协议提议调用时不渲染候选（一个决策点一个决策点地走）
              !hasProtoCall(m, ...PROTOCOL_TOOL_NAMES) &&
              (() => {
                const opts = parseCandidates(m.content)
                if (!opts) return null
                // 2026-08-08 候选例外（用户「输入内容也可以解除 pending——本来就是支持选或输入」）：
                // 候选之后出现用户消息（无论点选还是打字）= 用户已回应决策点 → 候选完成
                // 点选路径：chosen 标记已选；输入路径：replied 标记已回复（两条路径都解除 pending）
                const replied = messages.slice(i + 1).some((mm) => mm.role === 'user')
                return (
                  <CandidateButtons
                    options={opts.map((o) => ({ label: o }))}
                    replied={replied}
                    chosen={chosenCandidates[i]}
                    onPick={(label, j) => {
                      // 2026-08-08 B 修复：点击后标记已选（决策点走完——按钮变已选态，不再可点）
                      setChosenCandidates((p) => ({ ...p, [i]: j }))
                      inputRef.current = label
                      void sendRef.current()
                    }}
                  />
                )
              })()}
            {/* 2026-08-07 确认/拒绝卡片（用户决策——行业共识：显式结构化确认，替代确认词匹配；对话流内嵌——像授权卡）
                三卡：目标确认（【目标确认】提议 → 确认目标/重新描述）、执行确认（【执行方案】→ 确认执行/修改方案）、
                达成确认（【已达成】→ 已解决/还要改）——模型标记=提议，用户按钮=生效（不再自报即确认） */}
            {m.role === 'assistant' &&
              m.status === 'done' &&
              // V1.5 S2 A-017：协议工具轮消息 content 为空（只调工具无文本——propose_goal/propose_plan/
              // report_completion 决策内容经 decisionContent 承载）→ 放宽 content 条件：含协议工具调用
              // 的消息同样进入卡渲染（否则 pending 置位后卡永不弹——文本路径消息有标记故不受影响）
              // 2026-11-23 诊断/真机：仅含被拦副作用工具的消息（content 空、无协议工具）也必须进入——
              // write 被拦后产品置 pending=plan，占位执行确认卡挂在该消息上；漏掉 → 无卡可点死锁。
              (m.content ||
                hasProtoCall(m, ...PROTOCOL_TOOL_NAMES) ||
                (m.toolCalls ?? []).some((c) =>
                  isSideEffectAction(c.name, String(c.args?.command ?? '')),
                )) &&
              (() => {
                // A-005：转换计数引用——stateVersion 变化触发重渲染（ref 非响应式——reject/confirm 后卡即时消失）
                void stateVersion
                // A-004（S3 补跑复审）：触发判定从文本探测改为领域状态派生——
                // 弹卡唯一依据 = pending + decisionContent.kind（卡内容亦来自快照——无快照不弹卡）
                // 文本探测仅保留为**信号消息定位**（卡挂哪条消息——lastSignalIdx 防连发漂移），不参与触发判定
                const dc = stateRef.current.decisionContent
                const dcKind = dc?.kind ?? null
                // P1-05 阶段 2：确认卡只接收快照（不再在卡组件内读 stateRef）
                const goalDc = dc?.kind === 'goal' ? (dc.proposal as GoalProposal) : null
                const planDc = dc?.kind === 'plan' ? (dc.proposal as PlanProposal) : null
                const resolutionClaim =
                  dc?.kind === 'resolution' ? (dc.proposal as CompletionClaim) : null
                // V1.5 S2：信号判定识别协议工具调用（协议工具消息 content 为空——决策经 decisionContent
                // 承载；文本探测只认标记——协议路径消息无标记 → 卡信号缺失）。hasPlan/achievedMatch
                // 统一「协议工具调用」——V1.5-S4（2026-11-24）起文本标记不再定位卡（标记降级不产卡）。
                const hasPlan = hasProtoCall(m, 'propose_plan')
                const achievedMatch = hasProtoCall(m, 'report_completion')
                // 2026-08-07 目标确认兜底已退场（V1.5-S4）：目标卡只由结构化 propose_goal 提议派生
                // （dcKind==='goal' + decisionContent 快照）；2026-08-14 S2b（缝隙 1/5）保留「卡挂在与
                // 提议对应的信号消息上」的定位语义——isLastAssistant 仅用于方案占位卡的兜底定位。
                const isLastAssistant =
                  m.role === 'assistant' &&
                  m === [...messages].reverse().find((x) => x.role === 'assistant')
                // 2026-08-08 候选与确认卡互斥：消息含 <candidates>（候选=澄清决策点）时不显示兜底占位卡
                const hasCandidates = m.content.includes('<candidates>')
                // 副作用工具信号（占位执行确认卡的定位信号——write 被拦后 pending=plan 但无结构化快照）
                const sideEffectAttempted = (m.toolCalls ?? []).some((c) =>
                  isSideEffectAction(c.name, String(c.args?.command ?? '')),
                )
                // 2026-08-14 用户实测卡死修复（timeline 0219a516）：模型连发消息时确认卡漂移消失——
                // write 被拦（exec-confirm 卡弹出）→ 模型继续输出 approve-files/说明消息 → isLastAssistant 漂移 → 卡消失
                // → 模型等确认、用户找不到卡 → 死锁。**信号消息（协议方案工具/副作用工具卡）的卡不依赖
                // isLastAssistant**——卡固定挂在信号消息上直到确认；多信号消息只显示「最后一条信号消息」（卡唯一——
                // 索引由 useMemo lastSignalIdx O(n) 预计算，此处 O(1) 比较）；兜底卡（无信号）仍限最后一条
                const execSignal = hasPlan || sideEffectAttempted
                // V1.5-S4（2026-11-24 审计批次 9）：文本标记兼容壳退场——goalFallback/execFallback 删除；
                // 卡触发只认领域 pending + decisionContent 快照（dcKind），或 pending=plan 的占位卡（副作用被拦——
                // execSignal 定位信号消息）。文本标记只走 protocol.text_fallback 降级引导，不产卡。
                // A-004（补跑复审修正）：拒绝后由 rejectedCardIdx 抑制（结构化卡走 dcKind 快照自然消失，信号兜底卡走索引）
                // 提前 return：无决策点且无信号 → 不渲染任何卡
                if (!dcKind && !execSignal) return null
                return (
                  <>
                    {/* #7（ADR-006）：dcKind==='goal' 渲染去掉 !goalConfirmed——换目标提议（goal 已确认后新【目标确认】）
                        也渲染目标卡（决策点由领域层派生——setPending 已置 decisionContent；再确认=新任务边界）*/}
                    {dcKind === 'goal' && i === lastSignalIdx.goal && i !== rejectedCardIdx.goal ? (
                      <GoalConfirmCard
                        statement={goalDc?.statement || initialPrompt || '你描述的目标'}
                        assumptions={goalDc?.assumptions ?? []}
                        onConfirm={() => {
                          // 先取快照 statement 再 confirm（confirm 清 decisionContent——时序）
                          const confirmedGoal = goalDc?.statement || initialPrompt || '目标已确认'
                          confirm('goal')
                          tlog('card.resolved', { card: 'goal', action: 'confirm' }, 'system')
                          onGoalConfirmed?.(confirmedGoal)
                          void sendRef.current({ text: '确认，目标清楚了', fromCard: true })
                        }}
                        onReject={(reason) => {
                          // 2026-11-24 审计：原因由 RejectReasonPicker 选择（设计 02）——不再硬编码 direction
                          reject('goal', reason)
                          setRejectedCardIdx((p) => ({ ...p, goal: i }))
                          tlog(
                            'card.rejected',
                            { card: 'goal', action: 'reject', reason: reason.kind },
                            'system',
                          )
                          onGoalRejected?.()
                          void sendRef.current({ text: '目标需要重新描述一下', fromCard: true })
                        }}
                      />
                    ) : null}
                    {/* 触发：领域状态（dcKind==='plan'——结构化方案快照）或占位卡信号（execSignal——write 被拦截
                        后的执行确认面；V1.5-S4 起文本征询 execFallback 已退场）。拒绝后由 rejectedCardIdx 抑制
                        （无快照卡）——结构化卡（dcKind）拒绝后经领域状态自然消失 */}
                    {(dcKind === 'plan' || execSignal) &&
                    // 2026-12-05 ADR-023：同授权卡——读领域权威不读镜像 prop（快速路径自动确认只
                    // 推进领域状态；回退卡片时镜像 goalConfirmed 恒 false，读 prop 会让回退卡
                    // 有卡无按钮）。人工路径下两者等价（handleGoalConfirmed 镜像同步置 true）。
                    !!stateRef.current.goalConfirmed &&
                    // 2026-11-23 真机 reject-goal：方案确认后模型再次 propose_plan（确认位仍为 true）——
                    // 协议层「重复提议幂等覆盖」会置 pending=plan + dcKind 快照；若这里仍要求 !planConfirmed，
                    // 卡不渲染而 pending 冻结 → 死锁。结构化方案快照（dcKind==='plan'）按「新提议需再确认」
                    // 渲染（与 ADR-006 目标重提议对称）；信号兜底/占位卡仍只在方案未确认时显示。
                    (!planConfirmed || dcKind === 'plan') &&
                    // 2026-12-05 ADR-023 修复（mock 探针实抓）：原条件 pending !== 'none' 过宽——
                    // 快速路径 confirmed 方案后，bash 授权卡 pending='approval' 期间，本消息的
                    // propose_plan 协议调用仍命中 execSignal（hasPlan）→ 占位方案卡与授权卡同屏
                    // （用户看到一张没有对应决策点的方案卡）。触发判定收严为 pending==='plan'
                    // （A-004 语义：pending + 快照才是弹卡唯一依据；占位卡 = write 被拦后的 plan pending）。
                    stateRef.current.pending === 'plan' &&
                    ((execSignal && i === lastSignalIdx.exec) ||
                      (lastSignalIdx.exec === -1 && isLastAssistant && !hasCandidates)) &&
                    (dcKind === 'plan' || i !== rejectedCardIdx.execution) ? (
                      <PlanConfirmCard
                        proposal={planDc}
                        onConfirm={() => {
                          confirm('plan')
                          planWasRejectedRef.current = false
                          planRejectNudgedRef.current = false
                          tlog('card.resolved', { card: 'execution', action: 'confirm' }, 'system')
                          onPlanConfirmed?.()
                          void sendRef.current({ text: '确认，按方案执行', fromCard: true })
                        }}
                        onReject={(reason) => {
                          // 2026-11-24 审计：「修改方案」= modify（设计 02：kind 固定，不经选择器）；
                          // RejectReasonPicker 只用于「重新描述/还要改/拒绝授权」三类
                          reject('plan', reason)
                          planWasRejectedRef.current = true
                          setRejectedCardIdx((p) => ({ ...p, execution: i }))
                          tlog(
                            'card.rejected',
                            { card: 'execution', action: 'reject', reason: reason.kind },
                            'system',
                          )
                          onPlanRejected?.()
                          void sendRef.current({ text: '方案需要调整一下', fromCard: true })
                        }}
                        onRepropose={(reason) => {
                          // 「重出」：要求模型完整重新给方案（modify + 明确文本）
                          reject('plan', reason)
                          planWasRejectedRef.current = true
                          setRejectedCardIdx((p) => ({ ...p, execution: i }))
                          tlog(
                            'card.rejected',
                            { card: 'execution', action: 'reject', reason: reason.kind },
                            'system',
                          )
                          onPlanRejected?.()
                          void sendRef.current({ text: '请重新给出完整方案', fromCard: true })
                        }}
                      />
                    ) : null}
                    {dcKind === 'resolution' &&
                    achievedMatch &&
                    // 2026-11-24：resolution 决策点只在完成对账通过后置位（useEvidenceVerification）
                    // ——不再用 producedFiles/plannedFiles 二次否决：bash 等非 write/edit 途径产出、
                    // 或文本方案未派生清单时，两者可能为空而 pending=resolution 冻结（真机停等）。
                    !stateRef.current.resolutionConfirmed &&
                    i === lastSignalIdx.achieve &&
                    i !== rejectedCardIdx.achievement ? (
                      <ResolutionConfirmCard
                        claim={resolutionClaim}
                        // 2026-11-24 审计：核验快照来自 decisionContent（系统代跑结果）——解决卡展示证据
                        verificationResults={
                          dc?.kind === 'resolution' ? dc.verification : undefined
                        }
                        pendingQuestions={resolutionClaim?.evidence?.pendingQuestions ?? []}
                        onConfirm={() => {
                          confirm('resolution')
                          tlog(
                            'card.resolved',
                            { card: 'achievement', action: 'confirm' },
                            'system',
                          )
                          void sendRef.current({ text: '已解决，谢谢', fromCard: true })
                        }}
                        onReject={(reason) => {
                          // 2026-11-24 审计：「还要改」原因由 RejectReasonPicker 选择（原硬编码 scope）
                          reject('resolution', reason)
                          setRejectedCardIdx((p) => ({ ...p, achievement: i }))
                          tlog(
                            'card.rejected',
                            { card: 'achievement', action: 'reject', reason: reason.kind },
                            'system',
                          )
                          inputRef.current = '还要改一些地方：'
                        }}
                      />
                    ) : null}
                  </>
                )
              })()}
            {m.role === 'user' && (
              <span className="nf-msg__sent">
                <IconCheck size={11} /> 已发送
              </span>
            )}
            {m.reasoning && m.role === 'assistant' && m.status === 'done' && (
              // 2026-08-03 v33：标签「推理」→「思考过程」（非技术语言）+ 内容 Markdown 清洗 + .nf-reasoning 约束（160px 滚动——修长文本撑开）
              <details className="nf-msg__reasoning">
                <summary>
                  <IconBrain size={12} /> 思考过程
                </summary>
                <p className="nf-reasoning">{stripMarkdown(m.reasoning)}</p>
              </details>
            )}
            {/* 2026-08-08 O2：全 hidden（如 check-capability 能力齐备）→ 不渲染空容器；map 保留原始索引（key/revert 定位一致——hidden 卡返回 null） */}
            {m.toolCalls && m.toolCalls.some((c) => !c.hidden) && (
              <div className="nf-toolcalls">
                {/* 2026-08-04 授权架构 v4：批量授权条——一条消息多个待授权文件（fix bug 场景）→ 一次批准整批 + 记住 */}
                {m.toolCalls.filter((c) => c.status === 'need-approval').length > 1 && (
                  <div className="nf-toolcall__batch">
                    <span>
                      有 {m.toolCalls.filter((c) => c.status === 'need-approval').length}{' '}
                      个文件待批准
                    </span>
                    <button
                      type="button"
                      className="nf-toolcall__batch-approve"
                      onClick={() => approveAllRemember(m.toolCalls ?? [])}
                    >
                      全部允许并记住（本次任务）
                    </button>
                  </div>
                )}
                {m.toolCalls.map((tc, i) => {
                  // 2026-08-08 O2：check-capability 能力齐备 → hidden（不展示；保持原始索引——revert/patch 定位用 i）
                  if (tc.hidden) return null
                  // ticket 14：授权卡风险明示——等级 + 影响（写哪个文件/执行什么命令）+ 快照提示
                  const hint = buildAuthHint(tc.name, tc.args)
                  return (
                    <div key={tc.id ?? i} className={`nf-toolcall nf-toolcall--${tc.status}`}>
                      <span className="nf-toolcall__icon">
                        {tc.status === 'done' ? (
                          <IconCheck size={11} />
                        ) : tc.status === 'need-approval' || tc.status === 'file-approval' ? (
                          <IconLock size={11} />
                        ) : tc.status === 'reverted' ? (
                          <IconRotateCcw size={11} />
                        ) : tc.status === 'error' ? (
                          <IconX size={11} />
                        ) : (
                          <IconClock size={11} />
                        )}
                      </span>
                      <span className="nf-toolcall__name">
                        <ToolIcon name={tc.name} size={12} /> {tc.name}
                      </span>
                      <span className="nf-toolcall__args">{fmtToolArgs(tc)}</span>
                      {tc.result && <span className="nf-toolcall__result">{tc.result}</span>}
                      {/* V1.5 S4（S3-Sp-3）：ask_user 选项按钮化——点选文本替代序号（输入框主通道不变——
                          打字与点选等价）；本消息之后出现用户消息 = 已回应 → 按钮转已回复态（同 candidates 语义） */}
                      {tc.name === 'ask_user' &&
                        tc.status === 'done' &&
                        (() => {
                          // 审查修复：只渲染通过领域校验的请求——非法 args（超限/非字符串）已在
                          // decideProtocolToolCall 回灌模型修参，UI 不得再让用户回答一张无效卡
                          if (!validateProtocolArgs('ask_user', tc.args).ok) return null
                          const question =
                            typeof tc.args?.question === 'string' ? tc.args.question : ''
                          const assumptions = (
                            Array.isArray(tc.args?.assumptions) ? tc.args.assumptions : []
                          ).filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
                          let opts: CandidateOption[] = []
                          if (Array.isArray(tc.args?.options)) {
                            opts = (tc.args.options as CandidateOption[]).filter(
                              (o) => o && typeof o.label === 'string',
                            )
                          }
                          // 已回复按**具体卡片**匹配（同一消息可有多张卡）：结构化回答的问题或点选标签
                          // 命中才算该卡已回答——不能因一条用户消息把兄弟卡全部禁用
                          const laterUsers = messages
                            .slice(messages.indexOf(m) + 1)
                            .filter((mm) => mm.role === 'user')
                          const answered = laterUsers.some((mm) => {
                            const parsed =
                              assumptions.length > 0 ? parseClarifyAnswer(mm.content) : null
                            if (parsed && parsed.question === question) return true
                            return opts.some((o) => mm.content.trim() === o.label)
                          })
                          const assumptionCard =
                            assumptions.length > 0 ? (
                              <AssumptionCheckCard
                                question={question}
                                assumptions={assumptions}
                                replied={answered}
                                onSubmit={(answer) => {
                                  // 证据：用户确认的假设 + 用户修正文本才可标记来源
                                  const parsed = parseClarifyAnswer(answer)
                                  if (parsed) {
                                    for (const row of parsed.answers) {
                                      if (row.choice === '符合') {
                                        clarifyEvidenceRef.current.add(row.assumption.trim())
                                      }
                                      if (row.correction?.trim()) {
                                        clarifyEvidenceRef.current.add(row.correction.trim())
                                      }
                                    }
                                  }
                                  // opts.text 直送：不清空用户在输入框里已打的草稿
                                  void sendRef.current({ text: answer, clarification: true })
                                }}
                              />
                            ) : null
                          // options 与 assumptions 可并存：两者都渲染（选项是整题候选，核对卡是逐条假设）
                          const optionButtons =
                            opts.length > 0 ? (
                              <CandidateButtons
                                options={opts}
                                replied={answered}
                                onPick={(label) => {
                                  chosenEvidenceRef.current.add(label.trim())
                                  void sendRef.current({ text: label })
                                }}
                              />
                            ) : null
                          if (!assumptionCard && !optionButtons) return null
                          return (
                            <>
                              {assumptionCard}
                              {optionButtons}
                            </>
                          )
                        })()}
                      {/* 2026-08-05 体验反馈：详细输出折叠（默认不展示代码——需要时展开查看） */}
                      {tc.status === 'done' && tc.rawResult && (
                        <details className="nf-toolcall__detail">
                          <summary>查看详情</summary>
                          <pre className="nf-toolcall__detail-pre">
                            {tc.rawResult.slice(0, 1500)}
                          </pre>
                        </details>
                      )}
                      {tc.status === 'done' && tc.canRevert && (
                        <button
                          type="button"
                          className="nf-toolcall__revert"
                          onClick={() => revertToolCall(tc)}
                        >
                          <IconRotateCcw size={12} /> 回滚
                        </button>
                      )}
                      {/* 2026-08-04 规划级授权（用户「一次性要授权」）：计划文件清单卡——模型动手前列出全部文件 → 一次批准整批（后续 write/edit 自动放行） */}
                      {/* 2026-08-14 用户实测：授权卡与确认卡互斥——目标未确认时不渲染（副作用工具已被 canExecute 拦截不执行；渲染保险防残留） */}
                      {/* 2026-11-30 全量审计 P1-21：与下方授权卡同源——其它决策点待定时不渲染（见该处注释） */}
                      {stateRef.current.goalConfirmed &&
                        tc.status === 'file-approval' &&
                        (stateRef.current.pending === 'none' ||
                          stateRef.current.pending === 'approval') && (
                          <>
                            <span className="nf-toolcall__approve-hint">
                              本次任务计划修改 {((tc.args.files ?? []) as unknown[]).length}{' '}
                              个文件——批准后自动放行，不再逐个问
                            </span>
                            {typeof tc.args.summary === 'string' && (
                              <span className="nf-toolcall__note">{tc.args.summary}</span>
                            )}
                            <div className="nf-plan__files">
                              {(
                                (tc.args.files ?? []) as Array<{ path?: string; reason?: string }>
                              ).map((f, fi) => (
                                <div key={fi} className="nf-plan__file">
                                  <span className="nf-plan__path">{f.path ?? ''}</span>
                                  <span className="nf-plan__reason">{f.reason ?? ''}</span>
                                </div>
                              ))}
                            </div>
                            <div className="nf-toolcall__actions">
                              <button
                                type="button"
                                className="nf-toolcall__approve"
                                onClick={() => approvePlan(i, tc)}
                              >
                                批准这批文件
                              </button>
                              <button
                                type="button"
                                className="nf-toolcall__reject"
                                onClick={() => rejectToolCall(m.toolCalls ?? [], i)}
                              >
                                拒绝
                              </button>
                            </div>
                          </>
                        )}
                      {/* 2026-11-30 全量审计 P1-21：**有其它决策点待定时不渲染授权卡**。
                          原条件只看 goalConfirmed：方案卡 pending（planConfirmed=false）期间，
                          历史消息上残留的 write 授权卡仍可点——approveToolCall 直接
                          tools.execute(..., {approved:true})，而 main 的授权门只在 !approved 时生效，
                          于是写入在「方案尚未确认」的状态下执行了（绕过 pending 门）。
                          现在：pending 必须是 'none' 或 'approval'（后者=这张卡本身就是当前决策点）。
                          决策点由领域层派生（deriveDecisionPoint），这里只做一致性过滤。 */}
                      {/* S5 真机 2026-12-01 P1-B：**只读工具**（read 等——isSideEffectAction=false）
                          的授权请求不得被 goalConfirmed 门挡掉。原条件对所有工具统一要求
                          goalConfirmed——目标尚未确认时模型读根外文件（main 侧 L3 要求逐次授权）
                          会进入 need-approval，但卡不渲染：状态栏提示「有操作待你批准」，对话区
                          却无卡可点，模型停等授权，回合永久卡死（真机实测 >3 min）。
                          只读访问不产生副作用，不受「目标确认」语义保护；副作用工具（write/edit/
                          bash/外网 GET）仍保持 goalConfirmed 守卫（P1-21：防方案未确认时绕过 pending 门）。 */}
                      {/* 2026-12-05 ADR-023 修复（mock 探针实抓）：守卫读**领域权威**
                          stateRef.current.goalConfirmed，不读 MainWorkspace 的镜像 prop。
                          快速路径自动确认只推进领域状态（autoConfirmPlan），镜像 prop 只在
                          「点目标卡」回调里置位——读 prop 会让轻任务里危险 bash 的授权卡
                          有卡无按钮（用户看到「需要你批准」却点不了「允许执行」，回合冻结）。 */}
                      {(stateRef.current.goalConfirmed ||
                        !isSideEffectAction(tc.name, String(tc.args?.command ?? ''))) &&
                        tc.status === 'need-approval' &&
                        (stateRef.current.pending === 'none' ||
                          stateRef.current.pending === 'approval') && (
                          <>
                            {/* 2026-08-04 体验修复：醒目标题——用户不知道「先写文件」后要批准（等授权无提示的根因） */}
                            <span className="nf-toolcall__approve-hint">
                              需要你批准——点「允许执行」继续
                            </span>
                            <span className="nf-toolcall__hint">{hint.level}</span>
                            {hint.impact && (
                              <span className="nf-toolcall__impact">→ {hint.impact}</span>
                            )}
                            {hint.note && <span className="nf-toolcall__note">{hint.note}</span>}
                            {/* 2026-08-04 授权架构重构（用户授权疲劳→机械批准）：授权卡展示改动内容——用户看清再批（恢复授权意义） */}
                            {tc.name === 'write' && typeof tc.args.content === 'string' && (
                              <pre className="nf-toolcall__preview" dir="ltr">
                                {'将写入：' + String(tc.args.path ?? '') + '\n'}
                                {tc.args.content.slice(0, 300)}
                                {tc.args.content.length > 300 ? '…' : ''}
                              </pre>
                            )}
                            {/* #6 真机 2026-08-30（P2-7）：原读 filePath/oldText/newText——edit 实际参数是
                              path/old/new → diff 渲染全空（用户闭眼批——审批卡意义失效） */}
                            {tc.name === 'edit' && (
                              <pre className="nf-toolcall__preview" dir="ltr">
                                {'将修改 ' +
                                  String(tc.args.path ?? tc.args.filePath ?? '') +
                                  '\n- ' +
                                  String(tc.args.old ?? tc.args.oldText ?? '').slice(0, 200) +
                                  '\n+ ' +
                                  String(tc.args.new ?? tc.args.newText ?? '').slice(0, 200)}
                              </pre>
                            )}
                            <div className="nf-toolcall__actions">
                              <button
                                type="button"
                                className="nf-toolcall__approve"
                                onClick={() => approveToolCall(i, tc)}
                              >
                                允许执行
                              </button>
                              {/* 2026-08-04 授权架构 v4：允许并记住（本次任务内此文件自动）——授权疲劳核心解法
                              // 2026-08-06 安全漏洞（用户反馈「启动服务没弹授权卡」）：bash 点允许并记住 → trustPath('')=rootPath → 后续所有 bash 绕过授权！
                              // bash 高危永远单独确认（授权原则）——不显示「允许并记住」 */}
                              {tc.name !== 'bash' && (
                                <button
                                  type="button"
                                  className="nf-toolcall__remember"
                                  onClick={() => rememberAndApprove(m.toolCalls ?? [], i, tc)}
                                >
                                  允许并记住
                                </button>
                              )}
                              <button
                                type="button"
                                className="nf-toolcall__reject"
                                onClick={() => rejectToolCall(m.toolCalls ?? [], i)}
                              >
                                拒绝
                              </button>
                            </div>
                          </>
                        )}
                      {tc.status === 'pending' && (
                        <button
                          type="button"
                          className="nf-toolcall__stop"
                          onClick={() => stopToolCall()}
                        >
                          <IconSquare size={12} /> 停止
                        </button>
                      )}
                    </div>
                  )
                })}
                {/* ticket 14 疲劳防护：同批 ≥2 低危文件操作待授权 → 合并授权（bash 高危永不合并——canMergeApprove 已保证） */}
                {canMergeApprove(
                  (m.toolCalls ?? []).filter((c) => c.status === 'need-approval'),
                ) && (
                  <button
                    type="button"
                    className="nf-toolcall__approveall"
                    onClick={() => approveAllToolCalls(m.toolCalls ?? [])}
                  >
                    允许全部（本次待授权文件操作）
                  </button>
                )}
              </div>
            )}
            {/* 2026-08-05 体验反馈：working「搭档处理中」跟随最新一条消息（工具卡/回复旁）——不再独立渲染在列表末尾 */}
            {working && i === messages.length - 1 && (
              <div className="nf-working">
                <IconDot size={12} className="nf-working__dot" />
                <span>搭档处理中：{workingStage}</span>
              </div>
            )}
          </div>
        ))}
      </div>

      {/* 2026-08-04 授权架构 v4：授权记录条——固定在输入框上方（用户随时可见/清除；原在消息列表顶部——会话长滚出视野看不到） */}
      {taskTrust.length > 0 && (
        <div className="nf-trustbar">
          <IconShield size={12} />
          <span>本次任务已记住：{taskTrust.map((p) => p.split('/').pop()).join('、')}</span>
          <button type="button" className="nf-trustbar__clear" onClick={clearTrust}>
            清除
          </button>
        </div>
      )}
      {/* ADR-010：强制澄清卡——无进展对话二级介入（系统触发不经模型；悬浮输入框上方，不物理锁定输入） */}
      {stateRef.current.pending === 'system_clarify' &&
        (() => {
          void stateVersion
          const fdc = stateRef.current.decisionContent
          const prop = fdc?.proposal as { underlying?: string; statement?: string } | undefined
          if (!prop) return null
          return (
            <div className="nf-forcedcard" role="alertdialog" aria-label="需要你做出选择">
              <div className="nf-forcedcard__head">
                对话出现循环——点卡片选择，或直接打字说明想法
              </div>
              <div className="nf-forcedcard__body">{prop.statement}</div>
              <div className="nf-forcedcard__actions">
                <button
                  type="button"
                  className="nf-forcedcard__btn nf-forcedcard__btn--ok"
                  onClick={() => {
                    // UAT 二轮真机（2026-09-07）：强制卡确认后必须续转——仅 confirm 不 send 会让
                    // 流程停滞（用户点完卡无反馈，模型回合不再触发）。按 underlying 对齐普通卡续转。
                    confirm('system_clarify')
                    tlog('card.resolved', { card: 'system_clarify', action: 'confirm' }, 'system')
                    const u = prop?.underlying
                    const confirmText =
                      u === 'goal'
                        ? '确认，目标清楚了'
                        : u === 'plan'
                          ? '确认，按方案执行'
                          : '确认，继续'
                    if (u === 'goal') onGoalConfirmed?.(prop?.statement ?? '目标已确认')
                    else if (u === 'plan') {
                      planWasRejectedRef.current = false
                      planRejectNudgedRef.current = false
                      onPlanConfirmed?.()
                    }
                    void sendRef.current({ text: confirmText, fromCard: true })
                  }}
                >
                  确认执行
                </button>
                <button
                  type="button"
                  className="nf-forcedcard__btn"
                  onClick={() => {
                    // 拒绝委派 underlying + 续转引导（A-026 同源——拒绝后模型必须收到反馈并重提议）；
                    // 点卡 = 明确新一轮协商 → rejectStreak 重置（打字拒绝不重置——C2 循环形态）
                    reject('system_clarify', { kind: 'direction' })
                    resetRejectStreak()
                    if (prop?.underlying === 'plan') planWasRejectedRef.current = true
                    tlog(
                      'card.rejected',
                      { card: 'system_clarify', action: 'reject', reason: 'direction' },
                      'system',
                    )
                    void sendRef.current({
                      text: prop?.underlying === 'plan' ? '方案需要调整' : '目标需要重新描述一下',
                    })
                  }}
                >
                  我要重新描述
                </button>
                <button
                  type="button"
                  className="nf-forcedcard__btn"
                  onClick={() => {
                    confirm('system_clarify')
                    tlog('card.resolved', { card: 'system_clarify', action: 'confirm' }, 'system')
                    // 2026-11-24 审计修复：澄清卡「由搭档全权决定」只决策方向，不代批工具授权——
                    // 原实现顺带 approveAllToolCalls(lastAssistant.toolCalls)，把授权决定混入澄清确认，
                    // 绕过逐次授权（V2 structured-clarify 边界：澄清不得成为 DecisionPoint/pending）。
                    // 待授权调用保留卡片，用户仍可逐项/合并（低危）批准。
                    const u = prop?.underlying
                    const confirmText =
                      u === 'goal'
                        ? '确认，目标清楚了'
                        : u === 'plan'
                          ? '确认，按方案执行'
                          : '确认，继续'
                    if (u === 'goal') onGoalConfirmed?.(prop?.statement ?? '目标已确认')
                    else if (u === 'plan') {
                      planWasRejectedRef.current = false
                      planRejectNudgedRef.current = false
                      onPlanConfirmed?.()
                    }
                    void sendRef.current({ text: confirmText, fromCard: true })
                  }}
                >
                  由搭档全权决定
                </button>
              </div>
            </div>
          )
        })()}
      <QuickTaskBar sessionId={sessionId} state={stateRef.current} version={stateVersion} />
      <ConversationComposer
        input={input}
        setInput={setInput}
        inputRef={inputRef}
        textareaRef={textareaRef}
        currentFile={currentFile}
        availableFiles={
          recentFilesExternal && recentFilesExternal.length > 0
            ? recentFilesExternal
            : (getDemoBridge()?.recentFiles ?? [])
        }
        working={working}
        pending={stateRef.current.pending}
        onSend={() => void send()}
        onStop={() => void stopGeneration()}
      />
    </div>
  )
}
