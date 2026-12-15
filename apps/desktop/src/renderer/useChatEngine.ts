// P1-05 阶段 4c：轮次编排（从 ConversationPanel 提取；行为不变）。
// send / runChat / maybeContinue / finishError / retryFailedTurn / stopGeneration / flushPendingSend
// 组成一次对话回合的状态机；面板只提供状态与回调依赖，本 hook 持有链锁与跨轮计数。
import { useEffect, useRef } from 'react'
import type { Dispatch, RefObject, SetStateAction } from 'react'
import {
  decideProgressGuarantee,
  detectUnproductiveDialogue,
  forcedClarifyUnderlying,
  isConsumedProposal,
  matchesPlannedPath,
  noteUserTextReply,
  shouldStopContinuation,
  type CompletionClaim,
  type ConversationState,
  type GoalProposal,
  type PlanProposal,
  type SystemClarifyProposal,
} from '../domain/conversationState'
import {
  detectChainStall,
  evaluateTurnProgress,
  initialChainStallState,
  isApprovalIntent,
  isConfirmIntent,
  type ChainStallState,
  type StuckState,
} from '../domain/agentLoop'
import { buildHistory, hasUnresolvedApproval, type HistoryMessage } from './conversationHistory'
import {
  archiveTail,
  boundaryAfterCut,
  isMarkerUsable,
  type CompactionMarker,
} from '../domain/conversationArchive.js'
import { COMPACT_TRIGGER_RATIO, decideCompaction } from '../domain/compactionPlan.js'
import type { Msg, ToolCallMsg } from './ConversationPanel'
import type { useConversationState } from './useConversationState'
import type { PlanConfirmResult } from './useConversationState'
import { buildSysHint } from './sysPrompt'
import type { SendFn } from './sendOptions'
import { isSystemNudgeText, systemNudgeKind } from './systemNudge'
import { classifyChatError, type ChatErrorType } from './errorClassify'

/** 压缩摘要注入给模型的 system 前缀（ADR-022 C：system 角色——模型不当用户指令回应） */
const SUMMARY_SYSTEM_PREFIX = '对话早期摘要（压缩）：\n'

type Confirm = ReturnType<typeof useConversationState>['confirm']
type Reject = ReturnType<typeof useConversationState>['reject']
type SetPending = ReturnType<typeof useConversationState>['setPending']

/** 2026-12-15（V1.5 Flow 7）：回合收口上下文——域层 pending 与授权卡等待都算「待决策」。 */
export interface TurnSettledContext {
  failed: boolean
  pendingDecision: boolean
}

export interface ChatEngineDeps {
  capReadyRef: RefObject<boolean>
  chatRef: RefObject<{ msgs: HistoryMessage[]; depth: number } | null>
  /** 流式 done 通知（runChat 尾部等待；与 applyChunk 共享） */
  doneNotifierRef: RefObject<(() => void) | null>
  /** 迟绑定授权入口（send 的文本批准路径依赖 useToolApproval——定义顺序在 hook 之后） */
  getApproveAllToolCalls: () => (calls: ToolCallMsg[]) => void
  inputRef: RefObject<string>
  // 2026-12-04 ADR-022：`messages` 数组参数删除（引擎始终只读 messagesRef——
  // 存档快照由 send 显式传入，避免两套消息视图）
  messagesRef: RefObject<Msg[]>
  nextMsgId: () => string
  onActionPromiseHint?: (hint: string | null) => void
  onUserMessage?: (text: string) => void
  onWorkingChange?: (working: boolean) => void
  /** P1-3-4 / P3b（ADR-024）：方案确认的渲染镜像（MainWorkspace.handlePlanConfirmed）——
   *  消费 confirm 返回的 PlanConfirmResult（isNewTask → goalSeq；flags → 镜像位；goal → 台账标题）。
   *  文本确认（打字「确认，按方案执行」）走同一回调——任务边界/信任重置不因输入通道而分叉。 */
  onPlanConfirmed?: (info?: PlanConfirmResult) => void
  /** 2026-11-30：本回合收口（失败/成功）——队列点「开始」跑的任务据此把队列条目收口。
   *  只在 gate 过的回合触发（停止按钮不带 gate；取消不算失败）。
   *  2026-12-15（V1.5 Flow 7）：第二参携带收口上下文——队列自动推进据此区分
   *  「成功且无待决策（可推进）」/「成功但等用户决策（审核暂停）」。
   *  三条收口路径（send 正常/失败、retryFailedTurn）都经 emitTurnSettled 统一产生 ctx。 */
  onTurnSettled?: (failed: boolean, ctx?: TurnSettledContext) => void
  /** 2026-12-04 ADR-022 E：压缩标记变化（null = 标记被丢弃）。
   *  存档侧用它把标记随会话持久化（请求历史缓存的落点）。 */
  onCompactionMarkerChange?: (marker: CompactionMarker | null) => void
  /** 2026-12-04 ADR-022 E：压缩标记（**存档侧持有**——加载/持久化与请求历史共用同一 ref，
   *  避免两份状态漂移；引擎只读写、不拥有） */
  compactionMarkerRef: RefObject<CompactionMarker | null>
  /** 排队衔接消息（多条按发送顺序保留——单槽会覆盖前一条用户消息） */
  /** 排队消息：文本 + 来源标记（fromCard 若不随队传递，出队时会被当成用户新输入 → 造假问题） */
  pendingSendRef: RefObject<Array<{ text: string; fromCard?: boolean }>>
  recentFilesExternal?: string[]
  confirm: Confirm
  reject: Reject
  /** ADR-023 快速路径：授权创建/作废（应用层在真实用户消息发送时调用；rootPath 可为空） */
  authorizeQuick: (a: {
    instruction: string
    policy: 'standard' | 'auto'
    rootPath?: string
  }) => void
  clearQuick: () => void
  /** ADR-023：当前信任档（判定用户消息是否授予快速授权——strict 不创建） */
  trustMode?: 'strict' | 'standard' | 'delegated'
  rootPath?: string | null
  /** externalRequest / verifyThenResolve / applyChunk 共享的发送入口引用 */
  sendRef: RefObject<SendFn>
  sessionId: string
  /** 2026-11-30：当前任务（问题台账 id）——用量条目按任务归属（spec usage-cost R1）。
   *  可选：运行中切换任务时由面板 ref 提供最新值。 */
  taskIdRef?: RefObject<string | null>
  sessionRef: RefObject<number>
  setInput: (v: string) => void
  setMessages: Dispatch<SetStateAction<Msg[]>>
  setPendingState: SetPending
  setWorking: (working: boolean) => void
  setWorkingStage: (stage: string) => void
  stateRef: RefObject<ConversationState>
  /** 停滞状态（与 useChatStream done 分支共用一个计数器——2026-12-03 接回：见 maybeContinue） */
  stuckStateRef: RefObject<StuckState>
  streamingRef: RefObject<{ content: string; reasoning: string; toolCalls: ToolCallMsg[] }>
  streamingSidRef: RefObject<number>
  suspendRoundRef: RefObject<boolean>
  tlog: (
    type: string,
    detail: Record<string, unknown>,
    role?: 'user' | 'assistant' | 'system' | 'tool',
  ) => void
  trustPath: (p: unknown) => string
  workingRef: RefObject<boolean>
}

export interface ChatEngine {
  acquireChain: () => Promise<() => void>
  finishError: (err: string, errorTypeHint?: ChatErrorType, sid?: number) => void
  flushPendingSend: () => void
  maybeContinue: (depth: number, sid: number) => Promise<void>
  retryFailedTurn: () => Promise<void>
  runChat: (msgs: HistoryMessage[], depth: number, sid: number) => Promise<void>
  send: (opts?: {
    silent?: boolean
    text?: string
    queued?: boolean
    clarification?: boolean
  }) => Promise<void>
  stopGeneration: (source?: 'button' | 'silent') => Promise<void>
  /** 2026-12-04 ADR-022 E：当前压缩标记（summary + 存档边界）——会话存档按此重建请求历史 */
  compactionMarker: () => CompactionMarker | null
  /** 2026-12-04 ADR-022 F：最近一次解析到的上下文窗口（token）——压缩提示按同一窗口算百分比
   *  （首次发送后即为真实值；此前是 128K 保守默认） */
  contextWindowTokens: () => number
}

export function useChatEngine(deps: ChatEngineDeps): ChatEngine {
  const {
    capReadyRef,
    chatRef,
    compactionMarkerRef,
    doneNotifierRef,
    getApproveAllToolCalls,
    inputRef,
    messagesRef,
    nextMsgId,
    onActionPromiseHint,
    onCompactionMarkerChange,
    onPlanConfirmed,
    onTurnSettled,
    onUserMessage,
    onWorkingChange,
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
    taskIdRef,
    sessionRef,
    setInput,
    setMessages,
    setPendingState,
    setWorking,
    setWorkingStage,
    stateRef,
    stuckStateRef,
    streamingRef,
    streamingSidRef,
    suspendRoundRef,
    tlog,
    trustPath,
    workingRef,
  } = deps

  // 2026-08-04 重构：工具链死循环检测——同工具（name+args）连续 3 次停止（跨 maybeContinue 调用累积——原局部变量每轮重置失效）
  const chainRepeatRef = useRef<{ sid: number; sig: string; count: number }>({
    sid: -1,
    sig: '',
    count: 0,
  })
  // 2026-11-30 审计修复：本回合是否失败——队列点「开始」跑的任务要在收口时报给队列，
  // 否则失败的任务永远停在 running（UI 的「失败」标签写不出来，还占着并发位）。
  const turnFailedRef = useRef(false)
  // 2026-08-04 修复（用户「游戏成的3是D」错位）：流式链互斥——一次只跑一条链（send/advanceChat/授权续聊），其他链排队；
  // 原并发流（approveToolCall 续聊 + pendingAdvance 补发）chunk 交错写入同一消息 → 文本字符级错位
  const chainLockRef = useRef<Promise<void>>(Promise.resolve())
  const acquireChain = () => {
    const prev = chainLockRef.current
    let release!: () => void
    chainLockRef.current = new Promise<void>((r) => {
      release = r
    })
    return prev.then(() => release)
  }
  // 自动续跑引用（finishError 瞬态失败一次自动重试——等同点「重试」；每会话一次）
  const autoRetriedServiceRef = useRef(false)
  // 2026-11-30 长程任务缺陷：模型偶发返回空内容（无 content、无 toolCalls）时，原实现直接
  // releaseWorking() 静默停住——用户看到「请重试」却要自己去点，长任务就此卡死。
  // 这里自动重试一次（每会话一次，防与空响应互相喂养的死循环）。
  const autoRetriedEmptyRef = useRef(false)
  const retryFailedTurnRef = useRef<(() => Promise<void>) | null>(null)
  // S5 真机 2026-12-01 P1-D：本次打字消息是否已被识别为「确认当前决策点/批准授权卡」——
  // 确认语义与卡按钮同源，不得再被 onUserMessage 当成新问题记入台账（真机 seq 32/95/201）。
  const textConfirmRef = useRef(false)
  // 消息写入必须同步维护 messagesRef：finishError/maybeContinue/retry 在 React effect 之前读取 ref，
  // 仅 setMessages 会让 ref 慢一拍 → 失败路径用陈旧列表覆盖刚追加的用户/streaming 消息（计数丢失根因）
  const commitMessages = (next: Msg[]) => {
    messagesRef.current = next
    setMessages(next)
  }
  // 2026-12-15（V1.5 Flow 7）：回合收口统一出口——**收口瞬间**取 pending 快照再回调。
  // 不能延后到 MainWorkspace 回调再读：send 在 finally 里先 releaseWorking 再调
  // flushPendingSend，队列自动推进会把下一条消息以 queued 形式压入队列——若 ctx 取自
  // 回调执行时的实时状态，后继回合已把 pending 改写成 'none'，待决策事实丢失。
  const emitTurnSettled = (failed: boolean) => {
    onTurnSettled?.(failed, { failed, pendingDecision: stateRef.current.pending !== 'none' })
  }

  // 2026-12-03（601s 停摆收口——按 12-03 补催撤销裁定重做：**接回既有判定，不另起机制**）：
  // 工具链自动续跑走到尽头、模型只回话不调工具时，`maybeContinue` 原实现直接 releaseWorking，
  // 会话静默死 601s（真机 timeline 2026-12-02T16:04:54：check-capability 回填 → 自动续跑一轮 →
  // 模型回纯文本「Node 运行时可用（v24.18.0）…」→ status_change ready → 静默 601s）。
  //
  // 真机现场核对（timeline-a0610784）：**全局只有 task.goal_confirmed，从无 task.plan_confirmed**——
  // 模型在 propose_plan 之前就停了。useChatStream 的 done 分支只在 planConfirmed 为真时才调
  // detectStuck（!planConfirmed 走 plan-reject nudge），所以该现场计数器其实停在 0；
  // 本函数因此分两种状态，各自接一个**已有的**领域判定：
  //
  // a) plan 已确认（工具链中段停住）：计数器是唯一权威（done 分支已计过本轮）→ 只读
  //    `stuckStateRef.current.consecutiveNoProgress >= 1`，补一句「继续调工具」。绝不重跑 detectStuck
  //    ——重跑会让 S7-3b 锁定的「R2 首次 escalate / R4 needs-human」时序整体前移（12-03 翻车原因）。
  // b) plan 未确认（调研后没提交方案就停）：计数器不会被 done 分支累积（那不是「没产出改动」，
  //    是决策点流程没走完——escalate 文案「直接调 edit/write」在这个状态会被写入门拦下，语义错配）。
  //    改为一次性的 propose_plan 引导（与 shouldNudgeProposeAfterPlanReject / AfterResearch 同族、
  //    kind='protocol'，每 (sid:depth) 一次——有界）。
  //
  // 边界（两道，缺一不可）：
  // · depth>0 —— 只作用于工具续跑回合。用户回合恒为 depth=0（send 调 runChat(...,0,sid)），
  //   StuckDetector 的正式升级轨道节奏由 S7-3b 锁定，必须不干扰。
  // · goalConfirmed && pending==='none' —— 卡在等用户决策时不是停滞。
  const chainEndGuard = (depth: number, sid: number): boolean => {
    if (depth <= 0) return false
    // P3b（ADR-024）：goalConfirmed 前置退场——卡在等用户决策时不是停滞（pending 门足够）
    if (stateRef.current.pending !== 'none') return false
    if (pendingSendRef.current.length > 0) return false
    // b) 方案未提交就停：一次性 propose_plan 引导（每 (sid:depth) 一次——有界，不自我喂养）。
    // 诚实标注：补催的 silent send 回合本身是 depth=0（用户回合语义），若模型被催后仍只回话，
    // 那一回合按原有的「用户回合只回话 = 交给用户」语义释放——本修复不覆盖二次停滞
    // （那需要放宽 depth 门或引入第二套机制，与 12-03 裁定冲突）。真机有效性由长程探针验证。
    if (!stateRef.current.planConfirmed) {
      const key = `plan:${sid}:${depth}`
      if (planChainNudgedRef.current === key) return false
      planChainNudgedRef.current = key
      tlog(
        'conversation.system_nudge',
        { kind: 'protocol', source: 'maybeContinue-plan' },
        'system',
      )
      void sendRef.current?.({
        silent: true,
        text: '【系统提示·非用户发言】目标已确认，但你还没有提交执行方案就停下了——请立即调用 propose_plan 提交方案（summary + files[{path,reason}] + assumptions + verification_plan），提交后等待用户确认，不要停在说明或分析里。',
      })
      return true
    }
    // a) 方案已确认：计数器只读（唯一权威——done 分支已计过本轮）
    if (stuckStateRef.current.consecutiveNoProgress < 1) return false
    const key = `stall:${sid}:${depth}`
    if (nudgeKeyRef.current === key) return false // 同回合链不重复补
    nudgeKeyRef.current = key
    // 补催也留可回放证据（不依赖 stuck.escalated——那条事件的语义是「达阈值升级」，这里不是）
    tlog('conversation.system_nudge', { kind: 'guidance', source: 'maybeContinue-stall' }, 'system')
    onActionPromiseHint?.(null)
    void sendRef.current?.({
      silent: true,
      text: '【系统提示·非用户发言】你刚回复了文字但没有调用任何工具，任务还没有完成——现在就调用合适的工具（write/edit/bash）继续推进，不要停在说明或分析里。',
    })
    return true
  }
  // 已补催过的回合（sid:depth——每个发送回合的 sid 唯一，跨链不会误挡）
  const nudgeKeyRef = useRef('')
  const planChainNudgedRef = useRef('')
  // 2026-12-04：工具链停滞计数（替代 depth>=40 硬闸）——跨越整个任务链累积，
  // 任一轮有副作用产出即重置（detectChainStall 的恢复语义）。新用户回合在 send 里清零。
  const chainStallRef = useRef<ChainStallState>(initialChainStallState)
  // 2026-12-04 ADR-022 E：压缩标记（请求历史缓存）——由存档侧持有（compactionMarkerRef），
  // 加载/持久化与请求历史共用同一 ref，避免两份状态漂移。
  // UI 消息存档永远完整；标记只是「atMsgId 及其之前的消息已被摘要覆盖」的边界。
  // 请求历史 = system(摘要) + buildHistory(边界后的存档尾部)——模型见压缩版，用户见原始版。
  // 压缩进行中（防同一时刻两条链并发压缩——链锁已互斥，此为诊断/防重入）
  const compactingRef = useRef(false)
  const compactionMarker = () => compactionMarkerRef.current
  // 上下文窗口（ADR-022 A）：main 按模型族声明（activeModel.contextWindowTokens）；
  // 查询失败 → generic 128K（保守——更早触发压缩而不是超窗 400）。
  // 结果缓存在 ref 里——压缩提示（ConversationPanel）按同一窗口算百分比，不重复查询。
  const contextWindowRef = useRef(128_000)
  const resolveContextWindow = async (): Promise<number> => {
    try {
      const m = await window.neonforge.gateway.activeModel?.()
      if (m?.contextWindowTokens && m.contextWindowTokens > 0) {
        contextWindowRef.current = m.contextWindowTokens
        return m.contextWindowTokens
      }
    } catch {
      /* 用保守默认 */
    }
    return contextWindowRef.current
  }
  const contextWindowTokens = () => contextWindowRef.current

  // 工具完成后触发续聊：轮询等工具执行（自动/授权）完成，全 done → 回填模型继续
  // 2026-08-04 重构（用户：「定多少才不会卡」）：死上限（2/8）→ 自然停止 + 兜底——只要模型还在调工具就继续（开发正常 10-20+ 轮）；
  // 停止条件：模型不调工具（toolCalls 空）/ 待授权 / 同工具重复 3 次（死循环）
  // 2026-12-04（用户裁定「长程任务不应该限制回合」）：**删除 depth>=40 回合硬闸**——回合数不是终止条件。
  // 工具链的「推进不下去」由 detectChainStall 承担（连续 8 轮无副作用产出 → 补催；升级 2 次 → 转人工）。
  const maybeContinue = async (depth: number, sid: number) => {
    const ctx = chatRef.current
    if (!ctx || sessionRef.current !== sid) return
    // 2026-08-05 用户反馈 3（处理中可发送）：工具执行期间保持 working=true（状态栏「搭档处理中」）——send 守卫/停止按钮可感知模型仍在干活；
    // 原工具执行间隙 working=false → 用户发送放行 → 新旧对话并发（未知问题）
    workingRef.current = true
    setWorking(true)
    onWorkingChange?.(true)
    setWorkingStage('工具执行中…')
    const releaseWorking = () => {
      if (sessionRef.current !== sid) return // 旧回合不得清掉新回合的 working（并发回合根因）
      workingRef.current = false
      setWorking(false)
      onWorkingChange?.(false)
    }
    // 等待自动执行（pending）完成——最多 150s（2026-08-05 根因修复：原 8s 窗口 < 长任务工具超时
    // （bash 30s / npm install 120s——坑 61）→ 工具未完成就续聊 → 回填「执行失败」→ 模型停住/重试；
    // 窗口必须覆盖最长工具超时；待授权（need-approval）立即停止（等用户点允许）
    for (let i = 0; i < 300; i++) {
      await new Promise((r) => setTimeout(r, 500))
      // 2026-08-05 防护：长窗口（150s）期间用户可能打断（处理中发送=stopGeneration→sessionRef++）——检测到立即停止等待，防旧会话续聊
      if (sessionRef.current !== sid) {
        return // 新回合已接管 working——旧回合静默退出
      }
      const latest = messagesRef.current
      const lastMsg = latest[latest.length - 1]
      if (!lastMsg || !lastMsg.toolCalls || lastMsg.toolCalls.length === 0) {
        // 2026-11-30 长程任务缺陷：模型返回空（无内容无工具）≠ 模型正常说完。
        // 正常说完内容非空、交给用户；空响应则自动重试一次，否则对话静默死掉
        // （用户看到「请重试」却得自己找按钮，长任务就此卡死）。
        if (lastMsg?.error === 'empty-response' && !autoRetriedEmptyRef.current) {
          autoRetriedEmptyRef.current = true
          console.log('[conversation] 模型返回空内容——自动重试一次')
          releaseWorking()
          void retryFailedTurnRef.current?.()
          return
        }
        // 2026-12-03（601s 收口）：模型只回话不调工具——工具链的尽头不能静默放手。
        // 补催已发出时 send 会开新回合接管 working（这里直接 return，不 release）。
        if (chainEndGuard(depth, sid)) return
        releaseWorking()
        return
      }
      const pending = lastMsg.toolCalls.filter((c) => c.status === 'pending')
      const needsApproval = lastMsg.toolCalls.some(
        (c) => c.status === 'need-approval' || c.status === 'file-approval',
      )
      // 2026-08-07 会话级单一 PENDING（重构——确认卡待决策 → 模型停——动作无效——用户决策是唯一输入）
      // 2026-11-24 V1.5-S4：停止条件只看领域 pending（deriveDecisionPoint 派生）与授权卡信号；
      // 文本标记兼容壳 pendingCardToShow 已移除（标记命中不产卡、不参与停止判定）。
      // 2026-08-15 问题 A 修复（用户实测 14 轮工具循环根因）：停止条件接入状态机——pending 非 none 即停
      // （与 canExecute 同源——领域层 shouldStopContinuation）。授权卡（need-approval/file-approval）可能挂在
      // **旧消息**（用户未批准未拒绝——卡悬挂）→ 全列表 effect 已置 pending='approval'，但 lastMsg 派生检测不到
      // → 修复前继续喂模型 → forceTool 逼模型每轮调工具 → 被 pendingBlocked 拦 → 循环。现在卡在任意消息都停续聊
      if (shouldStopContinuation(stateRef.current, { needsApproval })) {
        releaseWorking()
        return
      } // 卡弹出（确认卡/授权卡）——等用户决策（模型停——不续聊）
      if (pending.length === 0) {
        // 用户已排队新消息：不再自动续聊，当前工具链本轮结束后由 send() finally 按序衔接待发消息。
        // （原行为：自动续聊与排队消息各发一轮 → 确认点击在流式期排队时多出重复回合，触发 ADR-010 误判）
        if (pendingSendRef.current.length > 0) {
          releaseWorking()
          return
        }
        // 2026-08-04 重构：同工具重复检测（同一 name+args 连续 3 次 = 死循环——防模型空转不产出；跨调用累积——原局部变量每轮重置失效）
        // 2026-08-05 体验反馈：只统计写工具（write/edit）——read/bash 只读重复是模型合理排查（曾因 read 摘要化反复读同文件被误伤），不触发；真正空转由 depth 40 兜底
        // 2026-08-14 修复（冒烟实测：npm init 中文目录名失败 exit-1 → 模型 13+ 次原样重试同一命令——空错误无诊断 + bash 重试无上限 = 死循环；
        // 同日再实测：check-server 成功仍重复 7+ 次（起服务验证后不收敛）——成功重复同样空转）：
        // 重复检测覆盖三类：① write/edit（原判定）② **失败工具**（status=error——失败重试 ≠ 合理排查，错误没变结果不会变）
        // ③ **执行/验证类工具**（bash/check-server/start-server/stop-server/open——成功还重复 = 转圈）；
        // read/search/LSP 查询类仍豁免（2026-08-05 决策：只读重复是模型合理排查）
        const retryCalls = lastMsg.toolCalls.filter(
          (c) =>
            c.name === 'write' ||
            c.name === 'edit' ||
            c.status === 'error' ||
            ['bash', 'check-server', 'start-server', 'stop-server', 'open'].includes(c.name),
        )
        if (retryCalls.length > 0) {
          // sig 含 status：失败→成功的「修好了」不算重复（npm install 失败 2 次后成功 = 合理收敛）
          const sig = retryCalls
            .map((c) => `${c.name}:${c.status}:${JSON.stringify(c.args ?? {})}`)
            .join('|')
          const chain = chainRepeatRef.current
          if (chain.sid !== sid) {
            chain.sid = sid
            chain.sig = ''
            chain.count = 0
          }
          chain.count = sig === chain.sig ? chain.count + 1 : 1
          chain.sig = sig
          if (chain.count >= 3) {
            console.log('[conversation] 工具循环疑似死循环（同一工具重复 3 次）——停止续聊')
            // 2026-08-04 体验修复：停止时提示用户（原静默停——用户看到「卡住」不知道原因；提示后可继续）
            setMessages((prev) => [
              ...prev,
              {
                role: 'assistant',
                content:
                  '搭档检测到在重复做同一件事（反复写同一个文件、反复执行同一个失败命令或反复检查同一个服务，已自动暂停，避免死循环）。你回复「继续」或告诉它下一步，它就会接着做。',
                status: 'done',
                id: nextMsgId(),
              },
            ])
            releaseWorking()
            return
          }
        }
        break // 全部执行完成
      }
    }
    const latest = messagesRef.current
    const lastMsg = latest[latest.length - 1]
    if (!lastMsg) {
      releaseWorking()
      return
    }
    const calls = lastMsg.toolCalls ?? []
    if (calls.length === 0) {
      // 2026-12-03（601s 收口）：与循环内 early-exit 同源（防御性第二出口——正常路径走不到，
      // lastMsg 无工具时循环第一次迭代就退出了；保留以确保未来改动不会重新打开静默死口）。
      if (chainEndGuard(depth, sid)) return
      releaseWorking()
      return
    }
    // 组装 tool 消息序列
    const toolMsgs: HistoryMessage[] = [
      ...ctx.msgs,
      {
        role: 'assistant',
        content: null,
        reasoning_content: lastMsg.reasoning ?? '',
        tool_calls: calls.map((c, i) => ({
          id: `call_${i}`,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        })),
      },
      ...calls.map((c, i) => ({
        role: 'tool',
        tool_call_id: `call_${i}`,
        content: c.rawResult ?? c.result ?? '执行失败',
      })),
    ]
    chatRef.current = { msgs: toolMsgs, depth: depth + 1 }
    commitMessages([
      ...messagesRef.current,
      { role: 'assistant', content: '', reasoning: '', status: 'streaming', id: nextMsgId() },
    ])
    await new Promise((r) => setTimeout(r, 50))
    // 2026-11-29 审计修复（P1-3-7）：工具链续聊走 `runChat` 直接递归，**从不经过 `send()`**，
    // 而预算检查原本只写在 `send()` 里——多轮工具调用是无视「达阈值暂停」的独立开销路径。
    // 在此拦截。
    //
    // 诚实标注覆盖情况：`budgetHardLimit.interaction.ts` 的用例在到达本分支前就被 `send()`
    // 的检查拦住了，所以它**没有**覆盖到这里（负对照：删掉本段，用例仍绿）。
    // 保留本段是因为它是正确的最后一道开销闸门——工具链在阈值到达后继续递归就是漏网。
    try {
      const b = await window.neonforge.budget?.get?.()
      if (b?.state.reached && b.settings.pauseOnReach) {
        onActionPromiseHint?.('预算已达阈值——工具链续聊已暂停；请调整预算后继续')
        onWorkingChange?.(false)
        return
      }
    } catch {
      /* 预算查询失败不阻断续聊（与 send 一致） */
    }
    // 2026-12-04（替代旧 depth>=40 硬闸）：**工具链停滞判定**——只看进展，不看轮数。
    // 每轮工具链结束、续聊前评估：本轮有无副作用产出（write/edit 成功、bash 安装/验证成功）。
    // 连续 8 轮无产出 → escalate（silent 补一句「直接改文件」）；升级 2 次仍无产出 → needs-human
    // （状态栏提示 + 停链等用户），而不是按回合数一刀切。
    const stallView = calls.map((c) => ({
      name: c.name,
      status: c.status ?? '',
      file: c.file,
      command: String((c.args as { command?: string } | undefined)?.command ?? ''),
    }))
    const plannedRaw = [...stateRef.current.plannedFiles]
    const producedSet = new Set(stateRef.current.producedFiles)
    const hasRemainingPlanned = plannedRaw.some((f) => !matchesPlannedPath(f, producedSet))
    const stall = detectChainStall({
      toolCalls: stallView,
      prev: chainStallRef.current,
      hasRemainingPlanned,
      remainingCount: plannedRaw.filter((f) => !matchesPlannedPath(f, producedSet)).length,
    })
    chainStallRef.current = stall.state
    if (stall.event?.type === 'escalate') {
      tlog('stuck.escalated', { message: stall.event.message, source: 'chain-stall' }, 'system')
      onActionPromiseHint?.(null)
      releaseWorking()
      void sendRef.current?.({ silent: true, text: stall.event.message })
      return
    }
    if (stall.event?.type === 'needs-human') {
      tlog('stuck.needs_human', { message: stall.event.message, source: 'chain-stall' }, 'system')
      onActionPromiseHint?.(stall.event.message)
      releaseWorking()
      return
    }
    await runChat(toolMsgs, depth + 1, sid)
  }

  /**
   * 2026-12-04：**压缩入口 + 请求历史构建**（ADR-022 重构——取代「超 100 条 → 重写存档」）。
   *
   * 旧实现的三个问题：
   *   ① 条数为主触发——100 条对 1M 窗口只有约 5% 就压；
   *   ② `slice(-20)` 可能切在工具轮中间（kept 打头是 tool 消息 → 孤立 tool_call_id → 400）；
   *   ③ 压缩后 setMessages 重写存档——工具卡消失、违反 ADR-013、且下一轮又只能重压。
   *
   * 新做法：
   *   - 触发：token 预算（估算 ≥ 窗口 60%——`decideCompaction`；真实 promptTokens 校准在 main 侧）；
   *   - 保留：按回合边界切（`planCompaction` 保证 kept 打头是 user）；
   *   - 存档：**不动 UI 消息**——只更新压缩标记（`compactionMarkerRef`）；请求历史 = system(摘要) + 存档尾部。
   *   - 增量压缩：已有标记时只压「边界之后的增量」，旧摘要并进新摘要的输入（不丢早前内容）。
   *
   * 返回**下一条请求历史**：
   *   - 无标记且未触发 → 原样返回 inputHistory；
   *   - 有标记 → 无论是否触发都返回「摘要 + 尾部重建」（已压缩的部分永不再进请求）；
   *   - 未达阈值/未决授权/失败 → 返回当前视图（降级不阻塞）。
   *
   * @param inputHistory 调用方按「未压缩视图」构建的历史（无标记时直接采用）
   * @param archiveSnapshot 构建 inputHistory 所用的存档快照（压缩边界映射与重建都以它为准；
   *        send 传**用户消息提交前**的 base，避免与随后追加的 msgs 里的新用户消息重复）
   *
   * 调用时机（两处缺一不可，但同一回合只调一次）：
   *   - send（用户回合，depth=0）；
   *   - runChat 工具链续跑轮（depth>0）——原先只有 send 检查，超长工具链永远不压缩。
   */
  const compactIfNeeded = async (
    inputHistory: HistoryMessage[],
    archiveSnapshot: Msg[] = messagesRef.current,
  ): Promise<HistoryMessage[]> => {
    // 2026-12-01 全量审计 D-23：未决授权卡 + 压缩 = 卡被拍平丢失、pending 静默清除。
    // 有未决授权就跳过本轮（上下文原样发送，用户处理完下一步再压）。
    if (hasUnresolvedApproval(messagesRef.current)) {
      console.log('[compaction] 存在未决授权卡——延后本轮压缩')
      return inputHistory
    }
    if (compactingRef.current) return inputHistory
    const archive = archiveSnapshot
    let marker = compactionMarkerRef.current
    // 边界失效（会话被清空/存档被换过）→ 丢弃标记（摘要对应的是别的历史，不能再用）
    if (marker && !isMarkerUsable(archive, marker)) {
      console.log('[compaction] 压缩标记边界失效——丢弃（按全量历史发送）')
      marker = null
      compactionMarkerRef.current = null
      onCompactionMarkerChange?.(null)
    }
    // 当前请求视图：有标记 = 摘要 + 存档尾部重建；无标记 = 调用方给的历史
    let candidate: HistoryMessage[]
    let fromIndex = 0
    if (marker) {
      const at = archiveTail(archive, marker)
      fromIndex = at.fromIndex
      candidate = [
        { role: 'system', content: `${SUMMARY_SYSTEM_PREFIX}${marker.summary}` },
        ...buildHistory(at.tail),
      ]
    } else {
      candidate = inputHistory
    }
    // 触发判定只看当前请求视图（已压缩部分不在请求里，再计入会让「压一次后每轮都超阈值」）
    const contextWindowTokens = await resolveContextWindow()
    const { verdict, plan } = decideCompaction({ history: candidate, contextWindowTokens })
    if (!verdict.shouldCompact || !plan) return candidate
    const triggerPct = Math.round(COMPACT_TRIGGER_RATIO * 100)
    console.log(
      `[compaction] 触发（${verdict.reason}）：estimated≈${verdict.estimatedTokens} / trigger=${verdict.triggerTokens}（窗口 ${contextWindowTokens} 的 ${triggerPct}%）`,
    )
    compactingRef.current = true
    try {
      // main 侧会用自己的 planCompaction 再切一次（同一领域函数、同一预算）——
      // 传完整候选（摘要 system 行在最前 → 会被并入 toSummarize，旧摘要不丢）。
      const compacted = await window.neonforge.compaction.compact(candidate, sessionId, {
        contextWindowTokens,
      })
      if (!compacted.ok) {
        console.log('[compaction] 压缩未执行/失败：' + compacted.error)
        return candidate
      }
      const cutIndex = Math.max(0, candidate.length - compacted.kept.length)
      // 请求历史在存档尾部之前若带有摘要 system 行，它占请求第 1 条——映射时从展开
      // 条数里扣除（存档里没有对应的消息）。2026-12-04：原按 user 数映射，真实长任务
      // 一条 user + 长工具链切在链中间时永远映射不出新边界（改为展开条数逐条走下存档）。
      const leadingSystem = marker ? 1 : 0
      const messagesBeforeCut = Math.max(0, cutIndex - leadingSystem)
      const newBoundary = boundaryAfterCut(
        archive,
        fromIndex,
        messagesBeforeCut,
        marker?.atMsgId ?? null,
      )
      if (newBoundary === null) {
        // 覆盖范围映射不到存档消息（本轮没有新的 user 回合被覆盖）——不采纳本轮摘要，
        // 保持旧标记/无标记（下次再试）。避免「摘要覆盖范围说不清」。
        console.log('[compaction] 边界映射失败——本轮摘要不采纳（下次重试）')
        return candidate
      }
      compactionMarkerRef.current = {
        summary: compacted.summary,
        atMsgId: newBoundary,
        at: new Date().toISOString(),
      }
      // UI 存档保持完整（ADR-013）——不再 setMessages 重写；提示语只更新状态栏
      setWorkingStage(`已压缩早期对话（摘要 ${compacted.summary.length} 字）…`)
      // 时间线由 main 发 conversation.compacted（真实压缩发生）；标记变更通知存档侧持久化
      onCompactionMarkerChange?.(compactionMarkerRef.current)
      // 返回新视图（= 新摘要 + 新边界之后的尾部）
      const at = archiveTail(archive, compactionMarkerRef.current)
      return [
        {
          role: 'system',
          content: `${SUMMARY_SYSTEM_PREFIX}${compactionMarkerRef.current.summary}`,
        },
        ...buildHistory(at.tail),
      ]
    } catch (e) {
      console.log('[compaction] 压缩异常（降级当前视图）：' + String(e))
      return candidate
    } finally {
      compactingRef.current = false
    }
  }
  // 多轮工具循环：模型返回 tool_call → 执行 → 结果回填 → 续聊（2026-08-04 重构：自然停止——模型不调工具/待授权/死循环检测）
  // 2026-12-04：删除「40 轮总兜底」——回合数不是终止条件；推进不下去由 detectChainStall。
  const runChat = async (msgsInput: HistoryMessage[], depth: number, sid: number) => {
    let msgs = msgsInput
    // 2026-08-04：当前活跃流 = 本 sid（停止后旧流 chunk 不再更新 UI）
    streamingSidRef.current = sid
    // V1.5 S2 A-017：每轮流开始复位挂起标记（防 stopGeneration/错误路径残留——stop 不触发 done 分支，
    // 若只在 done 复位，中断的轮会把挂起误带到下一轮 → 兄弟工具被错误挂起）。挂起只约束同轮兄弟调用。
    suspendRoundRef.current = false
    // 2026-08-04 重构（用户：「定多少才不卡」根因——原 `depth > 4` 硬上限，开发工具链 5+ 轮必断）：
    // 2026-12-04（用户裁定「长程任务不应该限制回合」）：**删除 40 轮总兜底**——
    // 产品目的是完成任务（或证明任务不可能完成），不是按轮次交卷。
    // 「推进不下去」由 detectChainStall 判定（见 maybeContinue 尾部）；死循环由同工具重复检测承担。
    // 2026-11-15 代码审查修复：本轮上下文在请求前记录——失败回合的重试必须重放**本回合**。
    // 原只在 streamChat 成功后记录：第二回合失败时 chatRef 仍指向上一次成功回合，重试会丢掉
    // 失败的用户消息（重放上一轮）。失败后无续聊路径，记录失败回合上下文无副作用。
    // 2026-12-04：工具链递归也过压缩（原先只有 send() 检查——超长工具链会永远不压缩）。
    // 压缩先于 chatRef 记录：重试重放的也是压缩后的本回合上下文（与实际发送一致）。
    //
    // 只在**工具链续跑**轮（depth > 0）压：用户发起的回合（depth=0）在 send() 里已经压过——
    // 两处都压会让同一回合对 compaction 后端发两次请求（压缩失败降级时 history 不变，
    // 第二次调用立刻发生；2026-12-04 全量 L3 的 D-23 正对照实测 Received=2）。
    if (depth > 0) msgs = await compactIfNeeded(msgs)
    chatRef.current = { msgs, depth }
    // 2026-11-24 审计：renderer 不再读取明文 Key——只判断「当前是否有可用 Key」；
    // 实际 Key 由 main 从 configStore/env/凭据文件读取并直接注入网关（config:get-key 已移除）。
    const hasKey = await window.neonforge.config.hasKey()
    if (!hasKey) {
      finishError('key-invalid', undefined, sid)
      return
    }
    // 系统提示：引导直接 read（项目根相对路径）——避免 bash 全局搜索/工具循环（提速）
    // 2026-08-02：LSP 工具接入模型（HANDOFF §3 第一优先）——引导用 find_definition/find_references/get_type_info 查真实代码上下文
    // 2026-08-02：search 工具接入模型（Layer2 CodeRAG agentic 化——Claude Code grep 模式）
    // 2026-08-03 v33：回复语言跟随用户——检测最近用户消息语言（中文 → 中文回复；否则 → 同语言回复）
    // 2026-08-04：回复风格约束——用户反馈「太技术化/杂音多」——面向非技术用户：简洁口语化 + 无 Markdown 重符号/少括号/少空行
    // 2026-08-07 环境/能力快照注入（用户「环境/能力注入缺少——模型要自己确认目录/环境」）：
    // 主动调 check-capability（内部执行——risk none 不弹卡）→ 环境+能力状态注入系统提示——模型开箱即知，
    // 不用 bash 探索确认目录/依赖/能力（冒烟 5 实测：模型「先检查一下环境和目录情况」但不知道环境 → 卡住）
    let envHint = ''
    if (rootPath) {
      let probed = false
      try {
        const cap = await window.neonforge.tools.execute('check-capability', {
          dir: rootPath,
          sessionId,
        })
        if (cap.ok) {
          probed = true
          const data = cap.data as
            | {
                capabilities?: Array<{ id: string; status: string }>
                runtime?: string
                runtimeVersion?: string
                hasNodeModules?: boolean
              }
            | undefined
          const caps = data?.capabilities ?? []
          const ready = caps.filter((c) => c.status === 'ready').map((c) => c.id)
          const missing = caps
            .filter((c) => c.status === 'missing' || c.status === 'failed')
            .map((c) => c.id)
          // S5：toolsAvailable 能力快照（require-advance 前提——ready 能力非空 = 工具可用）；
          // 无能力数据（caps 空——mock/降级环境）→ 默认可用（未知不降级——仅明确缺失/失败才判不可用）
          capReadyRef.current = caps.length === 0 ? true : ready.length > 0
          envHint = `【当前环境】项目根目录：${rootPath}；runtime：${data?.runtime ?? '?'} ${data?.runtimeVersion ?? ''}；依赖：${data?.hasNodeModules ? '已装' : '未装'}；可用能力：${ready.join('/') || '无'}；${missing.length > 0 ? `缺失/异常：${missing.join('/')}` : '能力齐备'}。`
          // 2026-08-15 M8：环境注入事件（06 §1.4 environment.injected 对应打点——模型 02 §4.7 事实来源前置呈现可观测）
          tlog(
            'environment.injected',
            {
              rootPath,
              runtime: data?.runtime,
              runtimeVersion: data?.runtimeVersion,
              hasNodeModules: data?.hasNodeModules,
              caps: caps.map((c) => `${c.id}:${c.status}`),
            },
            'system',
          )
        }
      } catch {
        /* 环境注入失败不影响发送 */
      }
      // 2026-12-05 P1b：探测失败时提示词 ⑫ 引用的【当前环境】会缺失——注入明确语义，
      // 防止模型把「没有环境段」当成「环境没问题」（原实现静默无段）。
      if (!probed) {
        envHint = `【当前环境】未探测到（${rootPath}）——不要假设端口/依赖可用；需要时先调 check-capability。`
      }
    }
    // 2026-08-07 批准清单可见性（竞品源码调研：Aider abs_fnames / Codex rules / Goose judge——边界对模型显式可见）：
    // approve-files 批准后 → 清单注入系统提示——模型每轮知道「可写哪几个文件」——写文件对照清单，不写清单外
    // 2026-12-05 P1b：清单注入**根相对全路径**（原来只给 basename——同名文件在不同目录时模型分不清，
    // 且与 sessionGate 的全路径匹配不一致）。
    let planHint = ''
    const plannedFiles = stateRef.current.plannedFiles
    if (plannedFiles.size > 0) {
      const names = [...plannedFiles].join('、')
      planHint = `【已批准文件清单】${names}——**写文件只能写清单内的**；写清单外文件会被拒绝。被拒=该文件不在已批准范围——**改写清单内文件**；确需写新文件，先调 approve-files 补充（列出文件+原因）再写。`
    }
    const lastUserMsg = [...msgs].reverse().find((m) => m.role === 'user')
    const langRule =
      lastUserMsg && /[一-鿿]/.test(String(lastUserMsg.content ?? ''))
        ? '用中文回复用户（避免英文夹杂；工具名/代码/技术名词可保留原文；**即使工具结果/代码是英文，回复用户也保持中文**——不要中途切换成英文）'
        : '用与用户消息相同的语言回复'
    // S5 真机 2026-12-01 P1-E：确认位状态注入——模型此前只能在自由文本里猜用户是否已确认
    // （真机 seq 63 goalConfirmed=true 后仍回「请在确认卡点一下按钮」）。读 stateRef 权威状态
    // （runChat 已用同一 ref 做 forceTool 判定——同源，无闭包滞后）。
    const st = stateRef.current
    const confirmParts: string[] = []
    // P3b（ADR-024）：目标卡退场——确认位叙事合并为「方案（含目标）」
    confirmParts.push(
      `当前状态：方案（含目标）${st.planConfirmed ? '已确认' : '未确认'}、解决${st.resolutionConfirmed ? '已确认' : '未确认'}。`,
    )
    let confirmHint = `【确认位】${confirmParts.join('')}`
    if (st.pending !== 'none') {
      confirmHint += `当前有一个待用户决策的「${st.pending}」决策点——用户点确认卡按钮或用文本确认（「行/确认/按这个方案/已解决」等）都会让它确认；用户表达确认意图后**不要**再要求其点按钮。`
    } else if (!st.planConfirmed) {
      confirmHint +=
        '方案未确认——下一步应调用 propose_plan 提交合并方案卡（goal 必填 + summary + files；不要直接写文件：会被门拦下）。'
    } else if (st.planConfirmed && !st.resolutionConfirmed) {
      confirmHint +=
        '方案（含目标）已确认——可以执行工具；写完请用只读命令自检后调用 report_completion。'
    }
    // ADR-023：本回合执行模式注入（轻/重判定标准在 sysPrompt；这里给当前档位与授权事实）
    if (st.quickAuthorization && !st.quickAuthorization.autoConfirmed) {
      confirmHint +=
        ' 本回合有用户的一次性执行授权——判断为轻任务时用 propose_plan(intent:"quick", goal, files) 声明，符合边界会自动执行、不弹卡；重任务仍用 propose_plan（不带 intent）走确认卡。'
    } else if (st.quickAuthorization?.autoConfirmed && !st.resolutionConfirmed) {
      confirmHint +=
        ' 本任务是用户授权的轻任务（已自动执行）——完成后照常调 report_completion；系统核验通过会自动收口，不弹完成卡。'
    }
    if (trustMode === 'strict') {
      confirmHint += ' 当前为谨慎模式：即使轻任务也走「目标 → 方案」两卡确认，不直接执行。'
    }
    // 2026-08-15 Q6：系统提示词外置（sysPrompt.ts——原 4812 字符模板内嵌组件）
    const sysHint = buildSysHint(envHint, planHint, langRule, confirmHint)
    try {
      // 2026-08-06 调研驱动根治「只说不做」（官方 issue #1376 + 文档 + 实测三源交叉验证——工具模式 thinking disabled 下 required 可用）：
      // S5（§6 S5 + §3.3——唯一推进判定器）：decideProgressGuarantee 替代 decideTurnPolicy——
      // 吸收 turnPolicy 状态空间（lastToolFailed 失败诊断释放/plannedComplete 写完释放/resolutionConfirmed
      // 达成释放）+ S5 推进维度（上轮结构化提议/证据——evaluateTurnProgress 扩展）+ toolsAvailable（能力快照）
      // 坑 93 保持：判定读 ref（stateRef.current）——确认卡按钮同事件触发 send 时 prop 闭包滞后 → forceTool 恒 auto
      const lastAssistantMsg = [...messagesRef.current]
        .reverse()
        .find((m) => m.role === 'assistant')
      const lastContent = lastAssistantMsg?.content ?? ''
      const turnInput = evaluateTurnProgress({
        toolCalls:
          lastAssistantMsg?.toolCalls?.map((c) => ({
            name: c.name,
            status: c.status,
            file: c.file,
            command: String((c.args as { command?: string } | undefined)?.command ?? ''),
          })) ?? [],
        content: lastContent,
        plannedFiles: stateRef.current.plannedFiles,
        producedFiles: stateRef.current.producedFiles,
        projectFiles: new Set((recentFilesExternal ?? []).map((f) => trustPath(f))),
      })
      // S5 修正（L3 根因 3 回归——S5 复审坑 97 单源）：已确认决策点的提议不再计「本轮推进」——
      // 方案确认后上轮【执行方案】消息是**已消费的提议**（用户点了确认）→ 新一轮应逼执行（require-action）；
      // 未确认的提议（pending 期/拒绝后重提议轮）仍算推进（auto——模型在走决策点流程）。
      // isConsumedProposal 领域层单源（isStructuredProposal 唯一探测——渲染层不自写正则）
      const proposalConsumed = isConsumedProposal(lastContent, stateRef.current)
      const decision = decideProgressGuarantee(
        stateRef.current,
        {
          produced: turnInput.artifactProduced || turnInput.sideEffectSucceeded,
          proposed: turnInput.proposed && !proposalConsumed,
          providedEvidence: turnInput.providedEvidence && !proposalConsumed,
          toolsAvailable: capReadyRef.current,
        },
        new Set((recentFilesExternal ?? []).map((f) => trustPath(f))),
      )
      const forceTool = decision.mode === 'require-action'
      // S5：execution.forced/released 事件语义更新——mode/reason 可回放（区分「逼工具」require-action
      // 与「逼推进」require-advance——forceTool 布尔同 true 语义但轨迹可诊断）
      tlog(
        forceTool ? 'execution.forced' : 'execution.released',
        { mode: decision.mode, reason: decision.reason },
        'system',
      )
      // 2026-08-14 取证打点（用户实测「一直读取操作」——plannedComplete 未收敛）：dump 三集合供 timeline 比对
      tlog(
        'execution.force_input',
        {
          planned: [...stateRef.current.plannedFiles].slice(0, 12),
          produced: [...stateRef.current.producedFiles].slice(0, 12),
          projectFiles: (recentFilesExternal ?? []).slice(0, 12),
          goalAchieved: stateRef.current.resolutionConfirmed,
        },
        'system',
      )
      tlog(
        'conversation.assistant_start',
        {
          forceTool,
          progressMode: decision.mode,
          goalConfirmed: stateRef.current.goalConfirmed,
          planConfirmed: stateRef.current.planConfirmed,
        },
        'assistant',
      )
      // ADR-010：无进展对话四级梯度（UAT-Sim A-024/A-025）——T1/T2 计数已在 setPendingState/message_sent 累积
      // 2026-12-01 全量审计 D-12：T4 总回合软上限接入真实回合数（depth）——当时长任务链到
      // runChat 的 `depth > 40` 保护时静默停摆，T4 强制澄清卡是它的可见出口。
      // 2026-12-04（用户裁定「长程任务不应该限制回合」）：**撤销 T4 回合数语义**——
      // 回合数不是终止条件（产品目的是完成任务，或证明完成不了）。
      // 旧 depth>=40 / depth>40 已删；工具链的推进不下去由 detectChainStall 承担
      // （连续 8 轮无副作用产出 → 补催；升级 2 次 → 转人工）。
      // detectUnproductiveDialogue 的 T1/T2（重复决策点/文本拒绝循环）**保持不变**——
      // 那是协商循环的语义刹车，与回合数无关。
      const dialogueVerdict = detectUnproductiveDialogue(stateRef.current)
      console.log(
        '[adr010] verdict=' +
          dialogueVerdict +
          ' rep=' +
          stateRef.current.pendingRepeatCount +
          ' txt=' +
          stateRef.current.unresolvedTextReplies +
          ' pending=' +
          stateRef.current.pending,
      )
      let loopGuardSuffix = ''
      if (dialogueVerdict === 'loop-guard') {
        // 一级（软重定向，reasonix 式）：注入 [loop guard]——用户文本不能替代结构化确认
        tlog(
          'dialogue.loop_guard',
          { rounds: stateRef.current.pendingRepeatCount + stateRef.current.unresolvedTextReplies },
          'system',
        )
        loopGuardSuffix =
          '\n\n【系统对账·非用户发言】对话出现循环：卡片与文本确认等效；禁止要求用户改说固定措辞。请检查你的提议（合并方案卡 propose_plan：goal + files）是否已提交——若尚未提交（或刚被用户拒绝），必须重新调用 propose_plan 提交修订后的提议（吸收用户反馈），否则界面上不会出现确认卡；提交后停止输出，等待用户点击确认卡。如需用户选择，请用 ask_user 提供明确选项。'
        console.log('[adr010] loop guard injected')
      } else if (dialogueVerdict === 'forced-clarify') {
        // 二级（强制澄清卡）：系统直接置 system_clarify 决策点（不经模型）——本回合不再调用模型
        // 2026-12-01 全量审计 D-7：underlying 由领域纯函数决定——approval 不能被包装
        // （原实现直接把 pending 断言成协商点，授权等待期间会写入非法 underlying='approval'：
        //  快照恢复整体丢弃 + 强制卡代批授权的回潮）。
        const underlying = forcedClarifyUnderlying(stateRef.current.pending, {
          planConfirmed: stateRef.current.planConfirmed,
          resolutionConfirmed: stateRef.current.resolutionConfirmed,
        })
        const dc = stateRef.current.decisionContent
        const prop = dc?.proposal as { statement?: string; summary?: string } | undefined
        const statement = prop?.statement ?? prop?.summary ?? '当前任务决策点等待你的选择'
        // 2026-12-01 全量审计 D-8：当前决策内容就是 system_clarify（旧卡在）时没有可包装的提议
        const wrapped =
          dc && dc.kind !== 'system_clarify'
            ? (dc.proposal as GoalProposal | PlanProposal | CompletionClaim | undefined)
            : undefined
        setPendingState('system_clarify', {
          // 2026-12-01 全量审计 D-8：随卡携带被包装的原始提议——确认 underlying=plan 时
          // 清单要从它派生（否则用户确认了方案却得到空清单，所有写入被 sessionGate 拒绝）
          proposal: { underlying, statement, ...(wrapped ? { wrapped } : {}) },
          since: new Date().toISOString(),
        })
        tlog('dialogue.forced_clarify', { underlying }, 'system')
        console.log('[adr010] forced clarify card set, underlying=' + underlying)
        return // 等待用户在强制卡上做出选择——不进入模型回合
      }
      const res = await window.neonforge.gateway.streamChat({
        level: 'basic',
        tools: true,
        forceTool,
        progressMode: decision.mode,
        sessionId,
        ...(taskIdRef?.current ? { taskId: taskIdRef.current } : {}),
        messages: [
          ...(loopGuardSuffix
            ? [{ ...sysHint, content: sysHint.content + loopGuardSuffix }]
            : [sysHint]),
          ...msgs,
        ],
      })
      if (!res.ok) {
        // 2026-11-30（P1-3-6）：用户主动停止导致的失败不是错误——不弹「刚才出错了，点重试」。
        // 该回合已被 stopGeneration 收尾（sid 已失效）；这里只记一条诊断事件。
        if (res.errorType === 'cancelled') {
          tlog('conversation.stream_cancelled', { reason: 'user-stop' }, 'system')
          return
        }
        finishError(res.error ?? 'gateway-error', res.errorType, sid)
        return
      }
    } catch {
      finishError('network', undefined, sid)
      return
    }

    // 记录本轮上下文 → 由 maybeContinue 轮询工具完成（自动执行）→ 续聊
    // （上下文已在请求前记录——见上方 2026-11-15 审查修复注释）
    // 2026-08-04 体验修复：等流式 done（模型回复完成 → working 立即释放——原固定等 1000ms+轮询，用户快速「确认推进」被 working 守卫拦截）；
    // 800ms 超时兜底（流式异常未发 done 时防挂起）
    await new Promise<void>((r) => {
      const t = setTimeout(() => {
        doneNotifierRef.current = null
        r()
      }, 800)
      doneNotifierRef.current = () => {
        clearTimeout(t)
        doneNotifierRef.current = null
        r()
      }
    })
    await maybeContinue(depth, sid)
  }

  // 2026-08-05 用户反馈 4：打断能力（对齐 Claude Code Esc / Cursor Stop）——停止当前流 + 杀当前 bash + 释放状态
  // 停止后旧流 chunk / maybeContinue 续聊全部失效（sessionRef++ 隔离）；用户可继续输入新指令
  const stopGeneration = async (source: 'button' | 'silent' = 'button') => {
    tlog('conversation.interrupted', { source }, 'system') // 2026-08-08 打断打点（停止按钮 / silent 自动干预）
    sessionRef.current++ // 旧会话失效——旧流 chunk（streamingSidRef 检查）、maybeContinue 续聊（sessionRef 检查）全失效
    // 2026-11-15 代码审查修复：**不得**把 streamingSidRef 同步成新 sid——旧 sid 的 chunk 才能被
    // ConversationPanel 的 `streamingSidRef !== sessionRef` 守卫丢弃（原赋值让旧流的 done/tool-call
    // 继续落地，停止后仍可能执行工具）。下一次 runChat 会在流开始时设置新的 streamingSid。
    onActionPromiseHint?.(null)
    // 2026-11-30 审计修复（P1-3-6）：真正中止 main 侧在途 HTTP。
    // 原实现只让 renderer 丢弃后续 chunk——请求照跑、token 照计费，用户以为停了。
    try {
      await window.neonforge.gateway.cancelStream?.()
    } catch {
      /* 无在途流 */
    }
    try {
      await window.neonforge.tools.cancel?.()
    } catch {
      /* 无活动命令 */
    }
    workingRef.current = false
    setWorking(false)
    onWorkingChange?.(false)
    setWorkingStage('已停止')
    // 2026-11-30 全量审计 P1-20：**主动结算被中断的队列任务**。
    //
    // 上面的 sessionRef++ 会让原回合的 finally 里 `sessionRef.current === sid` 失败，
    // 从而整体跳过 onTurnSettled——队列条目永远停在 running，而它占着「每工作区单活跃」
    // 这条不变量（I18）的唯一位置；之后任意一个无关回合收口时又可能把它错标成 completed。
    // 中断就是这条任务的终态：这里替它收口（failed，带原因），finally 那边因 sid 不匹配
    // 不会再动它（settleStartedQueueEntry 有 sid 校验）。
    if (source === 'button') {
      try {
        // 2026-12-15：中断是终态——对队列自动推进语义固定为「失败」且不再推进
        // （pendingDecision 不管当时值是什么都不影响 failed=true 的短路分支）。
        onTurnSettled?.(true, { failed: true, pendingDecision: false })
      } catch {
        /* 收口失败不阻断停止 */
      }
    }
    // 2026-11-15 代码审查修复：显式停止时，排队消息已提交但当前回合被放弃——退回输入框，
    // 不静默滞留（原最后回合 finally 因 sid 归属跳过 flush，消息会等到下一次发送后才乱序送出）。
    // silent 打断不走这里：系统消息马上开启新回合，其 finally 会按序 flush。
    if (source === 'button' && pendingSendRef.current.length > 0) {
      const queued = pendingSendRef.current.splice(0)
      // 2026-11-30 P1-2：卡文案不是用户草稿——停止后不回填输入框
      const restored = [...queued.filter((q) => !q.fromCard).map((q) => q.text), inputRef.current]
        // 系统对账引导属于被放弃的回合（不是用户草稿）——停止后不退回输入框
        .filter((s) => !isSystemNudgeText(s))
        .map((s) => s.trim())
        .filter(Boolean)
        .join('\n\n')
      inputRef.current = restored
      setInput(restored)
    }
  }

  // 2026-08-07 无阶段修复（用户「输入≠打断」）：排队衔接机制——模型产出中用户发送 → 存 pending，
  // 当前轮（流式+工具链）完成后自动发送（不打断）；打断 = 显式停止按钮（.nf-chat__stop）
  const flushPendingSend = () => {
    // 多槽队列按序一次送一条：该条回合结束后 finally 再次 flush 下一条（不并发、不覆盖）
    const pending = pendingSendRef.current.shift()
    if (!pending) return
    // 直送——不经输入框（避免 pending 文案闪进 textarea）
    setTimeout(
      () => void sendRef.current({ text: pending.text, queued: true, fromCard: pending.fromCard }),
      50,
    )
  }
  /** 2026-11-30 全量审计 P1-18：预算闸门拦下消息时**把消息还回去**。
   *  原实现 flushPendingSend 已经 shift() 出队，send 里的预算检查再直接 return——
   *  用户打的那句话既不进气泡也不回输入框，永久消失。
   *  这里放回队首（保持原顺序），并把它写回输入框作为可见兜底：
   *  闸门解除后用户看到原文仍在那里，可直接回车。卡文案（fromCard）不回填（不是用户草稿）。 */
  const requeuePendingSend = (pending: { text: string; fromCard?: boolean }): void => {
    pendingSendRef.current.unshift(pending)
    if (pending.fromCard || isSystemNudgeText(pending.text)) return
    const restored = [pending.text, inputRef.current]
      .map((s) => s.trim())
      .filter(Boolean)
      .join('\n\n')
    inputRef.current = restored
    setInput(restored)
  }

  // 2026-08-06 只说不做第 5 次升级：send 支持 silent（自动续聊——不显示用户气泡）
  // 2026-09-28：系统提示/对账前缀强制 silent；opts.text 直送——不经输入框（防系统文案停在 textarea）
  const send = async (opts?: {
    silent?: boolean
    text?: string
    queued?: boolean
    /** ADR-014：结构化澄清回答——不得触发 pending 文本确认/拒绝分流 */
    clarification?: boolean
    /**
     * 2026-11-30 全量审计 P1-2：**确认卡按钮**发出的固定文案走专用通道。
     *
     * 原实现卡按钮直接 `sendRef.current({ text: '确认，目标清楚了' })`，与用户打字同路——
     * `onUserMessage` 被无条件触发 → `MainWorkspace.handleUserMessage` 里
     * `createProblem(text)` 给每张卡都造一条假问题；`lastPromptRef` 也被覆盖，
     * 交付包「再跑一遍」于是发送「确认，目标清楚了」而不是原始需求。
     *
     * 卡文案不是用户的新输入：不建问题、不更新 lastPromptRef、不进 chatLog 的用户面。
     */
    fromCard?: boolean
  }) => {
    const fromBox = opts?.text === undefined
    const fromQueue = Boolean(opts?.queued)
    // 2026-11-30 全量审计 P1-19：**每个回合都重置失败标记**。
    // 原实现只在 `!opts.queued` 时清零——排队回合（flushPendingSend 发出）会继承上一回合的
    // turnFailedRef，本轮成功也可能被下游当成失败。
    //
    // 核实记录：当前唯一消费方是 onTurnSettled（MainWorkspace.handleTurnSettled →
    // settleStartedQueueEntry），而它需要 startedQueueEntryRef——P1-8 的收口改造让该 ref
    // 在首个回合结束就清空，排队回合无条目可结算，所以这条缺陷在当前实现下**不可达**。
    // 仍按正确语义重置：失败标记的生命周期就是一个回合，不该跨回合残留；
    // 将来新增消费方时不会踩到同一个坑。
    turnFailedRef.current = false
    if (!opts?.queued) {
      // 空响应自动重试按「用户回合」配额：每个新回合允许再兜底一次——
      // 否则同一会话里第二次空响应会直接放手（标志从不清零）。
      autoRetriedEmptyRef.current = false
    }
    const text = (fromBox ? inputRef.current : opts.text!).trim()
    if (!text) return
    const silent = Boolean(opts?.silent) || isSystemNudgeText(text)
    // BC-12 硬限制（仅用户显式开启）：达阈值后在新一轮开始前暂停——不打断已开始的流式/工具调用
    // 2026-11-29 审计修复（P1-3-7）：原实现套了 `if (!silent)`，而所有**自动续聊**
    // （StuckDetector escalate、证据对账、协议引导、自动衔接）都以 silent 发送——
    // 预算硬限制被整类绕过：用户开了「达阈值暂停」，机器仍会继续产生费用。
    // 自动续聊同样发出真实请求，没有理由跳过检查。
    try {
      const b = await window.neonforge.budget?.get?.()
      if (b?.state.reached && b.settings.pauseOnReach) {
        // 2026-11-30 全量审计 P1-18：排队消息被闸门拦下时必须还回去（原实现静默丢弃）
        if (fromQueue) requeuePendingSend({ text, fromCard: opts?.fromCard })
        onActionPromiseHint?.(
          silent
            ? '预算已达阈值——自动续聊已暂停；请调整预算后继续'
            : '预算已达阈值——已在安全点暂停；请调整预算后继续',
        )
        return
      }
    } catch {
      /* 预算查询失败不阻断发送 */
    }
    // 来自输入框：立刻清框（silent 若先 await stop，文案会长时间停在框里——UAT typeAndSend / 用户可见）
    // opts.text 直送：不动输入框，保留用户草稿
    if (fromBox) {
      inputRef.current = ''
      setInput('')
    }
    // 2026-08-07 无阶段修复（用户「输入≠打断」——竞品共识：Claude Code Esc / Cursor 停止按钮 / Devin 中断都是显式动作）：
    // 模型产出中发送 = 排队衔接（不打断当前流式/工具链，当前轮完成后自动发送）；打断 = 显式停止按钮（.nf-chat__stop）
    // 待授权（模型停住等批准）时发送 = 直接处理（用户未批准给新指令——排队会卡在授权等待）
    if (workingRef.current) {
      if (silent) {
        // 系统自动消息（StuckDetector escalate/执行确认触发——非用户输入）：直接处理（打断当前——内部机制干预卡住，
        // 不受「输入≠打断」约束；排队会让修正消息延迟到当前轮完成——卡住时正是要立即干预）
        console.log('[conversation] 处理中 silent 发送——打断当前（系统自动续聊/修正）')
        await stopGeneration('silent')
      } else if (stateRef.current.pending !== 'approval') {
        // 用户输入：排队衔接（不打断当前流式/工具链——输入≠打断，竞品共识：打断=显式停止按钮）
        // 只存 pending——消息显示/onUserMessage（确认词处理）由 flush 后 send 统一执行一次
        // （原排队时 push + flush 后 send 再 push = 重复用户消息——398 实测两条「可以」）
        console.log('[conversation] 处理中发送——排队衔接（当前轮完成后自动发送；要停请点停止按钮）')
        pendingSendRef.current.push({ text, fromCard: opts?.fromCard })
        return
      }
      console.log('[conversation] 待授权中发送——新指令直接处理（未批准给新指令）')
    }
    // 2026-12-04 ADR-022 E：压缩存档快照——默认取当前（silent 不提交用户消息）；
    // 用户侧回合在提交本条消息**之前**改成 base（见下方赋值），避免尾部重建重复本条消息。
    let archiveSnapshot: Msg[] = messagesRef.current
    if (!silent) {
      // ADR-014：结构化澄清回答不是「用文字确认/拒绝待决策点」——跳过 pending 文本分流，
      // 否则待决策点会被误判为 reject（用户只是在回答假设核对卡）
      //
      // 2026-11-30 全量审计 P1-21：**卡按钮发出的固定文案同样跳过**（opts.fromCard）。
      // 它是用户对**上一张**卡的回答，不是对「此刻」待决策点的新输入。
      // 原实现按 pending 当前值分流：用户点「确认执行」→ send('确认，按方案执行') 在 50ms 后
      // 到达，若这期间模型已推来新方案（pending=plan），isConfirmIntent 不匹配该文案的
      // 目标决策点 → 走隐式拒绝 → 用户亲手点的「确认」把刚到的方案卡拒掉，
      // 且 pending 落回 none，历史授权卡重新可点（正是 P1-21 要防的绕过路径）。
      if (!opts?.clarification && !opts?.fromCard) {
        // ADR-023 快速路径：真实用户消息 = 一次性执行授权的来源（模型不可创建）。
        // 只在无待决策点时创建（pending 期的文本是在回答决策点，不是新指令）；
        // silent/系统 nudge 永远不创建（防止系统消息自我授权）。
        if (!silent && stateRef.current.pending === 'none') {
          const wantsPlan = /先给我方案|给我方案|先看方案|先出方案|先规划|plan first/i.test(text)
          const wantsDirect =
            /直接改|直接做|直接上手|按这个做|直接执行|别问了我直接要|直接给我改/i.test(text)
          if (wantsPlan) {
            // 用户显式要求先看方案 → 本回合不创建快速授权（轻任务也会走确认卡）
            clearQuick()
            tlog('quick.authorization_skipped', { reason: 'user-wants-plan' }, 'system')
          } else if (wantsDirect || trustMode !== 'strict') {
            const policy: 'standard' | 'auto' = wantsDirect
              ? 'auto'
              : trustMode === 'delegated'
                ? 'auto'
                : 'standard'
            authorizeQuick({ instruction: text, policy, rootPath: rootPath ?? undefined })
          }
        }
        // S7（A0 审校 P1-5 + C2 完善——e2e-0to1 场景 B 暴露）：pending 期用户文本分流——
        // 确认语义（isConfirmIntent——「行/按这个方案」）→ 自动确认当前决策点（等价点按钮——确认卡时代
        // 遗漏文本确认——真实用户打字确认）；新意图文本 → 隐式拒绝（C2——reason.direction + text——
        // 卡消失 + 模型重提议）；approval 期确认文本 → 触发当前授权卡批准（下方 approveToolCall 路径）
        const pendingKind = stateRef.current.pending
        if (pendingKind !== 'none' && pendingKind !== 'approval') {
          if (isConfirmIntent(text)) {
            // P1-3-4（2026-11-30）：文本确认必须与点卡等价——卡路径在组件层还做任务边界副作用
            // （goal → goalSeq 递增 → clearTrust + planned-files:reset；plan → 确认位渲染镜像），
            // 原实现只调 confirm() → 打字确认换目标时上一任务的「已记住路径」继续放行。
            // （confirm() 自身已跑领域转换 + onTaskBoundary/onPlanConfirmed——这里补组件层回调）
            // decisionContent 在 confirm 里会被清空——先取快照。
            // S5 真机 2026-12-01 P1-D：文本确认是「对当前决策点的确认」而不是新任务描述——
            // 下游 onUserMessage 不得把它当新问题（真机 seq 32/95/201：点/打字确认各造一条
            // title=「确认…」的假问题）。语义与 fromCard 同源，用 textConfirmRef 传递本次判定。
            textConfirmRef.current = true
            const dc = stateRef.current.decisionContent
            const effective =
              pendingKind === 'system_clarify'
                ? dc?.kind === 'system_clarify'
                  ? (dc.proposal as SystemClarifyProposal | undefined)?.underlying
                  : undefined
                : pendingKind
            void confirm(pendingKind).then((res) => {
              // P3b（ADR-024）：目标卡退场——文本确认只剩「方案合并卡」与「解决」两语义。
              // onPlanConfirmed 改为消费 confirm 返回的 PlanConfirmResult（含 isNewTask/goal/flags——
              // 任务边界与镜像位由结果驱动，不再靠 pending kind 猜）。
              if (effective === 'plan' && res && 'plan' in res) {
                onPlanConfirmed?.(res)
              }
            })
          } else {
            reject(pendingKind, { kind: 'direction', text })
          }
        } else if (
          pendingKind === 'approval' &&
          // 收紧（T0-3/P2 回归修正）：approval 期只认**明确批准词**（短句精确匹配——「继续」等非批准语义不自动批；
          // 2026-11-15 审查修复：裸子串「批准/同意」会把「我不同意执行」误判为批准——见 isApprovalIntent）
          isApprovalIntent(text)
        ) {
          // S7（C2 完善——e2e-0to1 场景 B）：approval 期确认文本 → 自动批准当前待批授权卡
          // （真实用户打字「行/批准」——确认卡时代只处理按钮批准遗漏文本批准）
          // 2026-11-24 审计：文本批准与「允许全部」走同一门——只批低危文件操作（写/改）；
          // bash 等高危调用必须逐项点卡（与卡片「高危永远单独确认」一致）。
          textConfirmRef.current = true
          const lastMsg = messagesRef.current[messagesRef.current.length - 1]
          if (lastMsg?.role === 'assistant' && lastMsg.toolCalls?.length) {
            getApproveAllToolCalls()(lastMsg.toolCalls)
          }
        }
      }
      // 13 复跑入口：上报用户输入（真实交付包 rerunPrompt 用）
      // 2026-11-30 P1-2：确认卡按钮的固定文案不是用户新输入——不上报（否则每张卡造一条假问题、
      // 并把 rerunPrompt 覆盖成「确认，目标清楚了」）
      // S5 真机 2026-12-01 P1-D：打字确认（textConfirmRef）与卡按钮同语义——同样不上报；
      // 判定后即复位，避免影响后续真实输入。
      const wasTextConfirm = textConfirmRef.current
      textConfirmRef.current = false
      if (!opts?.fromCard && !wasTextConfirm) onUserMessage?.(text)
      // 2026-08-04：对话日志（自动记录用户消息——与 assistant done 互补成完整对话）；2026-08-08 会话归属
      tlog('conversation.message_sent', { content: text }, 'user')
      // ADR-010 T2：pending 存在期间的用户文本回复计数（用户在试图用文字确认——A-024 主动检测）
      // ADR-014：结构化澄清回答不计入（它不是对 pending 的文本确认尝试）
      if (!opts?.clarification) stateRef.current = noteUserTextReply(stateRef.current)
      window.neonforge.chatLog?.log?.({
        ts: new Date().toISOString(),
        role: 'user',
        content: text,
        session: sessionId,
      })
      // 排队用户消息继任失败回合：移除尾部错误气泡（等同手动重试替换语义——用户已给出下一步）
      const lastMsg = messagesRef.current[messagesRef.current.length - 1]
      const dropError = fromQueue && lastMsg?.role === 'assistant' && lastMsg.status === 'error'
      const base = dropError ? messagesRef.current.slice(0, -1) : messagesRef.current
      // 2026-12-04 ADR-022 E：存档快照 = **提交本条用户消息之前**的消息（压缩边界映射以它为准）；
      // 本条消息经 msgs 显式追加在请求末尾——否则压缩重建的尾部会把它重复一次。
      archiveSnapshot = base
      commitMessages([...base, { role: 'user', content: text, status: 'done', id: nextMsgId() }])
    } else {
      // 系统引导/提示：不经用户通道（气泡/输入框/message_sent/chatLog）；时间线记一条便于事后查
      tlog('conversation.system_nudge', { content: text, kind: systemNudgeKind(text) }, 'system')
    }
    // 2026-08-04：新轮次——重置流式累积（防上轮异常残留）
    streamingRef.current = { content: '', reasoning: '', toolCalls: [] }
    workingRef.current = true // 同步置位：state effect 有一拍滞后，期间其它 send 会误判空闲（并发回合根因）
    setWorking(true)
    onWorkingChange?.(true)
    const sid = ++sessionRef.current // 新会话——旧会话事件/续聊失效
    // 2026-12-04：新用户回合 = 新停滞评估窗口（上一条链的 8 轮无产出计数不带入——
    // 用户给新指令本身就是干预，链起始应干净）。
    //
    // 但 silent（系统引导）**不是**用户干预——恰恰相反，链停滞的 escalate 补催本身走 silent send。
    // 若在此无差别清零，补催一发出就丢掉 escalations 计数 → needs-human 永远不可达（升级无界）。
    // 因此只在真实用户侧回合（非 silent、非卡按钮）清零；silent 补催延续原状态。
    if (!silent && !opts?.fromCard) chainStallRef.current = initialChainStallState
    // 2026-12-04 ADR-022 E：用户回合的请求历史 = 存档（用户消息提交前）的完整视图——
    // 本条用户消息经 msgs 单独追加；silent 的 system 引导不回存存档，快照即当前。
    const history = silent ? buildHistory(messagesRef.current) : buildHistory(archiveSnapshot)
    commitMessages([
      ...messagesRef.current,
      { role: 'assistant', content: '', reasoning: '', status: 'streaming', id: nextMsgId() },
    ])
    setWorkingStage(silent ? '系统引导中…' : '已发送，等待搭档…')

    // ticket 12 ContextEngine：@引用文件 → 注入精准上下文（零 token 确定性——不走 LLM read）
    // silent：API 走 system（非 user——不经用户通道）；模型仍消费指令
    const msgs: Array<{ role: 'user' | 'system'; content: string }> = [
      { role: silent ? 'system' : 'user', content: text },
    ]
    const mentionFiles = (text.match(/@(\S+)/g) ?? []).map((m) => m.slice(1))
    if (mentionFiles.length > 0 && rootPath) {
      try {
        const ctx = await window.neonforge.context.resolve(mentionFiles)
        if (ctx.fragments.length > 0) {
          const note =
            '【已注入文件上下文（@引用）】\n' +
            ctx.fragments
              .map((f) => `--- ${f.path}${f.truncated ? '（截断）' : ''} ---\n${f.content}`)
              .join('\n\n')
          msgs.unshift({ role: 'system', content: note })
        }
      } catch {
        /* 注入失败不影响发送 */
      }
    }
    // ticket 08d：搭档须知 .neonforge 注入（项目级指令——readNotebook 已实现未消费；全局指令放最前）
    if (rootPath) {
      try {
        const nb = await window.neonforge.workspace.readNotebook(rootPath)
        if (nb?.ok && nb.content.trim()) {
          msgs.unshift({
            role: 'system',
            content: `【搭档须知 .neonforge】\n${nb.content.slice(0, 2000)}`,
          })
        }
      } catch {
        /* 注入失败不影响发送 */
      }
    }
    // 2026-08-07 无阶段重构 S4：stageHint（阶段指引注入）删除——无阶段体系
    // 2026-12-04 ADR-022：压缩逻辑在 compactIfNeeded（token 预算触发 + 压缩标记 + 尾部重建）。
    // 存档快照用 base（提交本条用户消息之前）——本条消息已在 msgs 里显式追加。
    const chatHistory = await compactIfNeeded(history, archiveSnapshot)
    try {
      // 2026-08-04 修复（流式链互斥）：send 链占锁——其他链（授权续聊）排队，防 chunk 交错
      const release = await acquireChain()
      try {
        await runChat([...chatHistory, ...msgs], 0, sid)
      } finally {
        release()
      }
    } catch {
      finishError('network', undefined, sid)
    } finally {
      // 只有本回合仍是最新回合才释放 working / 衔接排队（旧回合不得清掉新回合状态）
      if (sessionRef.current === sid) {
        workingRef.current = false
        setWorking(false)
        onWorkingChange?.(false)
        emitTurnSettled(turnFailedRef.current)
        // 2026-08-07 无阶段修复（输入≠打断）：当前轮（流式+工具链）完成 → 排队消息自动衔接发送
        flushPendingSend()
      }
    }
  }
  // 05 B：sendRef 同步最新 send（externalRequest 触发用）
  useEffect(() => {
    sendRef.current = send
  }, [send, sendRef])

  const finishError = (err: string, errorTypeHint?: ChatErrorType, sid?: number) => {
    // 旧回合的错误不得覆盖新回合（并发回合根因：stale finishError 会改当前消息/清 working）
    if (sid !== undefined && sid !== sessionRef.current) return
    // 2026-08-04 体验修复：错误分类 + 日志记录在 updater 外（坑 32——StrictMode updater 双调；原仅 done 记录错误无法追溯）
    // 2026-08-05 用户反馈（第二轮候选点选后卡住）：runChat 提前 return（gateway 错误/网络错误/key 失效）走 finishError 不经过 maybeContinue——
    // working 释放点已移到 maybeContinue（0e12ea6）→ finishError 不释放 → working 卡 true → 状态栏「搭档处理中」→ 卡住；此处统一释放
    // 2026-08-07 T1 根因补强：ipc 返回结构化 errorType 优先（gateway 源头分类）——classifyChatError 仅兜底（字面量/未知格式）
    const errorType = errorTypeHint ?? classifyChatError(err)
    // P1：错误 → 本回合失败（用户主动取消不算；取消不是任务失败）
    if (errorType !== 'cancelled') turnFailedRef.current = true
    tlog('conversation.error', { errorType, message: err }, 'system') // 2026-08-08 错误打点（错误链路可追溯）
    // 2026-11-29 审计修复（P1-3-14）：原实现无条件用错误文案**整体覆写** content——
    // 已经流式推送给用户的那半截回答被抹掉。用户看到的是「刚才出错了」，而不是
    // 「已经说了这些 + 中途断了」。保留已产出的部分，错误说明另起一行。
    const partial = (messagesRef.current.at(-1)?.content ?? '').trim()
    let notice = '刚才出错了，点「重试」继续——不用重新说一遍。'
    if (errorType === 'key-invalid') {
      // 2026-11-15 审查：应用内保存的 Key 不覆盖 env/凭据文件（来源优先级）——提示用户必须改来源
      notice =
        'API Key 好像失效了——请在设置里检查 Key 来源：环境变量/凭据文件优先于应用内保存，需更新该来源后重启。'
    } else if (errorType === 'service') {
      notice = '服务暂时不可用（已自动重试）。点「重试」再试一次。'
    }
    const content = partial ? `${partial}\n\n（${notice}）` : notice
    workingRef.current = false // 同步清——effect 滞后会导致立刻 retryFailedTurn 被 working 门挡掉
    setWorking(false)
    onWorkingChange?.(false)
    setWorkingStage('就绪')
    onActionPromiseHint?.(null)
    window.neonforge.chatLog?.log?.({
      ts: new Date().toISOString(),
      role: 'assistant',
      content,
      error: errorType,
      session: sessionId,
    })
    const prev = messagesRef.current
    const last = prev[prev.length - 1]
    const nextMsgs =
      !last || last.role !== 'assistant'
        ? prev
        : [...prev.slice(0, -1), { ...last, status: 'error' as const, error: errorType, content }]
    messagesRef.current = nextMsgs
    setMessages(nextMsgs)
    // 目标或方案已确认后的瞬态失败：一次自动续跑（等同点「重试」——不追加用户消息）
    // ADR-011 §6：条件是「已确认 goal 或 plan **且 pending=none**」——决策点等待期间失败不得自动续跑
    //（2026-11-24 审计修复：原实现缺 pending 判定，pending 回合的失败会与待决策轮叠加）
    if (
      errorType === 'service' &&
      stateRef.current.pending === 'none' &&
      (stateRef.current.planConfirmed || stateRef.current.goalConfirmed) &&
      !autoRetriedServiceRef.current
    ) {
      // 失败轮期间已有排队用户消息（当前轮 finally 会 flush）：由用户消息继任，不再自动续跑
      // （两者同 tick 并发启动 = 双回合 + chunk 混写；实测「自动续跑成功」重复）
      // 2026-11-15 审查修复：先判排队再置 autoRetried——排队消息继任的回合若也瞬态失败，
      // 仍可享受一次自动续跑（原实现先把一次性机会消耗掉，再因排队直接 return）。
      if (pendingSendRef.current.length > 0) return
      autoRetriedServiceRef.current = true
      // 2026-11-24 审计：自动续跑打点——探针据此断言「产品自动续跑」而非仅靠零人工点击
      tlog('conversation.auto_continue', { errorType, reason: 'service-transient-once' }, 'system')
      setTimeout(() => {
        void retryFailedTurnRef.current?.()
      }, 0)
    }
  }

  // 竞品共识：失败气泡旁「重试」= 重放上一回合，不追加用户消息（Claude/Cursor 同类）
  const retryFailedTurn = async () => {
    if (workingRef.current) return
    const base = messagesRef.current
    const last = base[base.length - 1]
    if (!last || last.role !== 'assistant' || last.status !== 'error') return
    const prev = base.slice(0, -1)
    streamingRef.current = {
      content: '',
      reasoning: '',
      toolCalls: last.toolCalls ?? [],
    }
    commitMessages([
      ...prev,
      {
        role: 'assistant',
        content: '',
        reasoning: '',
        status: 'streaming',
        id: nextMsgId(),
        toolCalls: last.toolCalls,
      },
    ])
    workingRef.current = true // 同步置位（同 send：防 effect 滞后放行并发回合）
    setWorking(true)
    onWorkingChange?.(true)
    setWorkingStage('重试中…')
    const sid = ++sessionRef.current
    const hist = chatRef.current?.msgs ?? buildHistory(prev)
    // 2026-12-15（V1.5 Flow 7）：重试回合同样按回合语义重置失败标记——原实现直接从
    // 'error' 消息重启 runChat，turnFailedRef 保留上一回合的 true；若本次重试成功，
    // 既有的 onTurnSettled（队列收口）只在 send 路径触发，本路径的收口缺失败标记重置
    // 会让「重试成功后队列收口」误报 failed。
    turnFailedRef.current = false
    const depth = chatRef.current?.depth ?? 0
    try {
      await runChat(hist, depth, sid)
    } finally {
      // 重试回合也要按序衔接重试期间排队的用户消息（原实现无 finally——消息会滞留到下一次发送）
      if (sessionRef.current === sid) {
        workingRef.current = false
        setWorking(false)
        onWorkingChange?.(false)
        flushPendingSend()
      }
    }
  }
  retryFailedTurnRef.current = retryFailedTurn

  return {
    acquireChain,
    compactionMarker,
    contextWindowTokens,
    finishError,
    flushPendingSend,
    maybeContinue,
    retryFailedTurn,
    runChat,
    send,
    stopGeneration,
  }
}
