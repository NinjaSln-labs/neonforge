// 会话状态机 hook（2026-08-15 Q1a+Q2：转换单点封装——写路径唯一入口）
// 背景：S2 迁移后状态收敛于 stateRef（ConversationState 单一来源），但转换调用散落组件 20+ 处
// （userConfirmed/userRejected/approvalGranted/applyToolResult/setPending + 2 处直接展开改 + 1 处 Set 直接 add）。
// 本 hook = 写路径唯一入口（transition 单点）；读仍经 stateRef.current（ref 语义——渲染镜像由 MainWorkspace props 承担）。
// 未来换 useState/useSyncExternalStore（Q2 完整方案）只改本文件内部。
//
// 2026-08-15 DDD 重建（Session Timeline BC）：transition 内自动 diff 派生领域事件（Event Sourcing-lite——
// deriveStateEvents：任意状态转换 → task.*/session.*/plan.* 事件）→ emit 回调（应用层接 IPC 落盘）。
// 一处接入覆盖全部状态转换——替代散落打点；事件目录见 domain/timeline.ts（对齐 06 文档）。
import { useRef, useState } from 'react'
import {
  initialState,
  userConfirmed,
  userRejected,
  approvalGranted,
  approvalDecided,
  applyToolResult,
  setPending,
  autoConfirmPlan,
  authorizeQuickTask,
  clearQuickAuthorization,
  planConfirmIsNewTask,
  planProposalOf,
  type ConversationState,
  type DecisionContent,
  type PendingKind,
  type RejectReason,
  type ApprovalRequest,
  type PlanProposal,
  type SystemClarifyProposal,
} from '../domain/conversationState'
import { deriveStateEvents, type StateTransitionCause } from '../domain/timeline'
import { fromTaskSnapshot } from '../domain/taskSnapshot'

export type ConfirmPoint = 'goal' | 'plan' | 'resolution' | 'system_clarify'

/** P3b（ADR-024）：方案确认的结果——UI 镜像/任务边界副作用由它驱动（不再靠 pending kind 猜） */
export interface PlanConfirmResult {
  isNewTask: boolean
  goal: string
  plan?: PlanProposal
  goalConfirmed: boolean
  planConfirmed: boolean
}

/** P1 修复：system_clarify 是包装决策点——副作用按 underlying 的真实决策类型执行 */
export function resolveEffectiveDecisionPoint(
  point: ConfirmPoint,
  before: ConversationState,
): ConfirmPoint {
  if (point !== 'system_clarify') return point
  const dc = before.decisionContent
  if (dc?.kind === 'system_clarify') {
    const underlying = (dc.proposal as SystemClarifyProposal | undefined)?.underlying
    if (underlying) return underlying
  }
  return point
}

export interface UseConversationStateOpts {
  // 领域事件发出（应用层接 IPC——落盘时间线）
  emit?: (type: string, detail: Record<string, unknown>) => void
  // BC-14：方案确认后把 verificationPlan 交给验收上下文（记录在 main；renderer 不持有权威）
  onPlanConfirmed?: (plan: PlanProposal) => void
  // 任务边界（goal 确认）：清理上一任务的验收记录等跨任务数据
  onTaskBoundary?: () => void
  // 项目根（可选）：方案清单派生时过滤根外条目（根外文件永不进入自动批准清单——V2 信任模式约束）
  rootPath?: string | null
  // P3a：清单路径规范化（与门控匹配同一基准——ConversationPanel 的 trustPath；缺省恒等）
  trustPath?: (p: unknown) => string
}

export function useConversationState(opts?: UseConversationStateOpts) {
  const { emit } = opts ?? {}
  const stateRef = useRef<ConversationState>(initialState())
  // A-005：转换后强制重渲染计数（ref 变化不触发渲染——卡隐藏/内容切换依赖响应式；
  // rejectedCardIdx 移除后由 version 驱动；读 stateRef 的渲染点消费 `version`）
  const [version, setVersion] = useState(0)
  const transition = (
    fn: (s: ConversationState) => ConversationState,
    cause?: StateTransitionCause,
  ): void => {
    const prev = stateRef.current
    stateRef.current = fn(prev)
    // DDD：转换后 diff 派生领域事件（状态机可回放——G1 缺口闭环）
    // 2026-11-24 审计：确认/拒绝必须携带转换原因——纯 diff 无法区分「确认重置」与「拒绝」，
    // 也无法看到初始确认位 false→false 的拒绝（原实现据此漏发/误发 task.*_rejected）。
    if (emit) {
      for (const evt of deriveStateEvents(prev, stateRef.current, cause)) {
        emit(evt.type, evt.detail)
      }
    }
    setVersion((v) => v + 1)
  }
  // P1 修复：system_clarify 是包装决策点——副作用按 underlying 的真实决策类型执行
  const effectivePoint = (point: ConfirmPoint, before: ConversationState): ConfirmPoint =>
    resolveEffectiveDecisionPoint(point, before)
  // P1-03：plan 确认镜像带重试（1 次）；失败不阻断已完成的领域转换，但记录错误
  const syncPlanMirror = async (value: boolean): Promise<boolean> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await window.neonforge?.session?.setPlanConfirmed?.(value)
        return true
      } catch (e) {
        if (attempt === 1) {
          console.error('[session] plan 确认镜像失败', e)
          return false
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
    return false
  }
  // P3a（ADR-024）：main 清单与确认位的共享同步——人工确认与快速自动确认同一条路径。
  // 要求：isNewTask 由**转换前**状态判定（转换后 planConfirmed 恒真，无法区分首任务与同任务修订）。
  // 新任务走原子 IPC（reset + 新清单 + 确认位一次落盘——消灭 reset→addPlan 之间的窗口）；
  // 同任务修订只追加清单（不重置信任/产物/approve-files 事实）。
  const syncPlanBoundary = async (
    proposal: PlanProposal | undefined,
    isNewTask: boolean,
  ): Promise<void> => {
    const tp = opts?.trustPath ?? ((p: unknown) => String(p ?? ''))
    const files = (proposal?.files ?? []).map((f) => tp(f.path))
    try {
      if (isNewTask) {
        if (window.neonforge?.plannedFiles?.resetTaskPlan) {
          await window.neonforge.plannedFiles.resetTaskPlan(files)
        } else {
          // 旧 preload/mock 兜底：串行 reset → addPlan（仍保证先后顺序）
          await window.neonforge?.plannedFiles?.reset?.()
          if (files.length > 0) await window.neonforge?.plannedFiles?.addPlan?.(files)
        }
        opts?.onTaskBoundary?.()
      } else if (files.length > 0) {
        await window.neonforge?.plannedFiles?.addPlan?.(files)
      }
    } catch (e) {
      console.error('[session] 方案清单同步失败', e)
    }
    await syncPlanMirror(true)
  }
  return {
    stateRef,
    // A-005：转换计数（响应式——读 stateRef 的渲染点消费 version 以触发重渲染；ref 本身非响应式）
    version,
    // 用户确认/拒绝（确认卡按钮——pending 清除 + 状态推进/回退）
    // S3：拒绝带原因（不变量 8——userDecided 签名强制；A-006：reason 必传——缺省会静默掩盖调用方漏传）
    // P3b（ADR-024）：合并单卡——plan 确认一次置双确认位；任务边界（isNewTask）由**转换前**快照判定，
    // 清单同步走 syncPlanBoundary（新任务 = 原子 resetTaskPlan + onTaskBoundary；同任务修订 = addPlan 追加）。
    // 返回 PlanConfirmResult：调用方（ConversationPanel/MainWorkspace）按它落镜像与 goalSeq。
    confirm: async (point: ConfirmPoint): Promise<PlanConfirmResult | void> => {
      const before = stateRef.current
      const target = effectivePoint(point, before)
      const planP = target === 'plan' ? planProposalOf(before.decisionContent) : undefined
      const isNewTask = planP ? planConfirmIsNewTask(before, planP) : false
      transition((s) => userConfirmed(s, point, opts?.rootPath), {
        action: 'confirm',
        point: target,
        ...(target === 'plan' ? { isNewTask } : {}),
      })
      if (target === 'plan') {
        // 时序：main 清单/信任边界 → renderer 本地边界 → 验收派生（clear 必须在 derive 之前）
        await syncPlanBoundary(planP, isNewTask)
        // BC-14：确认前的 decisionContent 是方案快照；确认时派生验收记录（无来源则记录为空）
        if (planP) opts?.onPlanConfirmed?.(planP)
        return {
          isNewTask,
          goal: planP?.goal?.trim() || before.confirmedGoalText,
          ...(planP ? { plan: planP } : {}),
          goalConfirmed: stateRef.current.goalConfirmed,
          planConfirmed: stateRef.current.planConfirmed,
        }
      }
      if (target === 'goal') {
        // P3b：目标卡退场——仅在旧快照兼容路径可达（保留原有镜像/边界语义）
        await syncPlanMirror(false)
        opts?.onTaskBoundary?.()
      }
      return undefined
    },
    reject: async (point: ConfirmPoint, reason: RejectReason) => {
      const before = stateRef.current
      const target = effectivePoint(point, before)
      const r = transition((s) => userRejected(s, point, reason), {
        action: 'reject',
        point: target,
      })
      // 审计修正（stage-review-2026-08-31 Spec-3）：plan 拒绝 → main 镜像复位（否则硬序门仍开）
      // P3b：同时撤销 main 清单确认位（files 保留存档；委托边界必须关闭）
      if (target === 'plan') {
        await syncPlanMirror(false)
        try {
          await window.neonforge?.plannedFiles?.unconfirmPlan?.()
        } catch (e) {
          console.error('[session] 方案确认位撤销失败', e)
        }
      }
      return r
    },
    // approve-files 批准（追加语义——A0 §5；files 已 trustPath 规范化）
    grantPlan: (files: string[]) => transition((s) => approvalGranted(s, files)),
    // S7（A0 审校 P1-2 接线）：授权拒绝——approvalDecided（§3.4 C6——拒绝记忆登记——同轮同类短封）
    rejectApproval: (request: ApprovalRequest, reason: RejectReason) =>
      transition((s) => approvalDecided(s, request, { confirm: false, reason })),
    // 工具结果汇入（进度/失败标记——坑 93 ② policy 不置失败）
    applyTool: (r: {
      name: string
      ok: boolean
      needApproval?: boolean
      policy?: boolean
      file?: string
    }) => transition((s) => applyToolResult(s, r)),
    // 确认卡触发 → 会话级 PENDING（D5）；S3：decisionContent 快照随置位（卡渲染唯一来源）
    setPending: (kind: Exclude<PendingKind, 'none'>, content?: Omit<DecisionContent, 'kind'>) =>
      transition((s) => setPending(s, kind, content)),
    // ADR-010：强制卡「我要重新描述」按钮专用——点卡 = 明确新一轮协商，rejectStreak 重置
    // （pending 期间打字拒绝不重置——C2 循环形态仍需累积触发强制卡）
    resetRejectStreak: () => transition((s) => ({ ...s, rejectStreak: 0 })),
    /**
     * 2026-11-30 全量审计 P1-1：重新打开「解决确认」。
     *
     * resolution 确认后 resolutionConfirmed 保持 true（A-025 只重置 planConfirmed）。
     * 同一会话里第二次完成声明到达时，若不重新打开，pending 会置成 resolution 但解决卡
     * 因 `!resolutionConfirmed` 不渲染 → 无法点、又冻结续聊 → 死锁。
     * 语义：又一次完成声明 = 又一个可确认的解决点（与 goal 确认后允许再提议方案同构）。
     */
    reopenResolution: () =>
      transition((s) => ({ ...s, resolutionConfirmed: false }), {
        action: 'system',
        point: 'resolution',
      }),
    // 规划幂等标记（clearTrust 任务边界——D2 同步 main 在组件层）
    setFilesApproved: (v: boolean) => transition((s) => ({ ...s, filesApproved: v })),
    // ADR-023 快速路径：授权创建（应用层在真实用户消息发送时调用——模型工具路径不可达）。
    // 显式发 task.quick_authorized（审计链起点）——它不属于 deriveStateEvents 的确认位 diff 派生。
    // rootPath 可为空（从零开始首条消息时目录未建；确认时 canAutoConfirmPlan 仍 fail-closed 要求已知根）
    authorizeQuick: async (a: {
      instruction: string
      policy: 'standard' | 'auto'
      rootPath?: string
    }) => {
      const instruction = a.instruction.trim()
      if (!instruction) return
      transition((s) => authorizeQuickTask(s, { ...a, since: new Date().toISOString() }))
      emit?.('task.quick_authorized', {
        instruction,
        policy: a.policy,
        rootPath: a.rootPath ?? '',
        since: new Date().toISOString(),
      })
    },
    // ADR-023：作废授权（用户「先给我方案」/卡片确认/任务边界）
    clearQuick: () => transition((s) => clearQuickAuthorization(s)),
    // ADR-023：快速路径自动确认（调用方必须先跑 canAutoConfirmPlan；via='quick' 入事件载荷）。
    // P3a（ADR-024）修复：原实现只做 syncPlanMirror(true)+onPlanConfirmed——**新任务自动确认不重置
    // main 清单/信任**（上一任务的 plannedFiles 与 taskTrust 跨任务残留；resolution 后再跑轻任务
    // 时旧文件仍在清单内，写门放行范围错误）。现与人工确认共用 syncPlanBoundary：
    // 新任务 → 原子 resetTaskPlan + onTaskBoundary；同任务修订 → addPlan 追加。
    // 注意 isNewTask 必须在 transition **之前**判定（转换后两确认位恒真）。
    autoConfirmPlanQuick: async (proposal: PlanProposal, rootPath: string): Promise<void> => {
      const isNewTask = planConfirmIsNewTask(stateRef.current, proposal)
      transition((s) => autoConfirmPlan(s, proposal, rootPath), {
        action: 'confirm',
        point: 'plan',
        via: 'quick',
        isNewTask,
      })
      await syncPlanBoundary(proposal, isNewTask)
      opts?.onPlanConfirmed?.(proposal)
    },
    // ADR-023：快速任务自动收口（证据核验通过后直接确认解决——不弹完成卡）
    autoResolveQuick: () =>
      transition(
        (s) => ({ ...s, resolutionConfirmed: true, pending: 'none', decisionContent: undefined }),
        { action: 'confirm', point: 'resolution', via: 'quick' },
      ),
    // D3（ADR-005）：启动恢复——main plannedFilesStore 权威状态 → 本地镜像（批准事实跨重启）；
    // 不走 transition（恢复是系统初始化非用户转换——不 emit 派生事件，防时间线污染）
    // ADR-013：与任务快照恢复并集——main 只承载批准事实；快照中已确认方案派生的清单不能被空 main 覆盖
    restorePlanned: (files: string[], approved: boolean) => {
      stateRef.current = {
        ...stateRef.current,
        plannedFiles: new Set([...stateRef.current.plannedFiles, ...files]),
        filesApproved: stateRef.current.filesApproved || approved,
      }
      setVersion((v) => v + 1)
    },
    // ADR-013（GitHub #11）：任务状态机跨重启——完整快照恢复（确认位/pending/进度/拒绝记忆）；
    // 与 restorePlanned 同语义：系统初始化，不派生领域事件。损坏/版本不符返回 false（保持初始态）。
    restoreTaskState: (snapshot: unknown): boolean => {
      const restored = fromTaskSnapshot(snapshot)
      if (!restored) return false
      stateRef.current = restored
      // P1-03 / 硬序门：main 的 planConfirmedRef 不随 renderer 重启恢复——必须镜像回写（失败不阻断恢复）
      void syncPlanMirror(restored.planConfirmed)
      setVersion((v) => v + 1)
      return true
    },
    // ADR-013：恢复后的陈旧 approval pending（对应工具卡已不在消息中）静默清理——
    // 不伪造 decision.resolved confirm（原 clearPending transition 会记录用户从未做过的批准）。
    clearPendingSilently: () => {
      if (stateRef.current.pending === 'none') return
      stateRef.current = {
        ...stateRef.current,
        pending: 'none',
        decisionContent: undefined,
      }
      setVersion((v) => v + 1)
    },
  }
}
