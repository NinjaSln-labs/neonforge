import { useCallback, useEffect, useRef, useState } from 'react'
import SessionPanel from './SessionPanel'
import type { PlanConfirmResult } from './useConversationState'
import type { TurnSettledContext } from './useChatEngine'
import SettingsPanel from './SettingsPanel'
// 2026-08-07 无阶段重构 S4：DeliveryFlowPanel（阶段卡/推进按钮/STAGE_HINT）删除——阶段体系移除
import OutputPanel from './OutputPanel'
import ConversationPanel from './ConversationPanel'
import type { ConversationFlowState } from './ConversationPanel'
import type { DeliveryPackage, ProblemInstance, QueueEntry, QueueResult, QueueState } from './types'
import {
  createProblem,
  deriveProblemStatus,
  loadProblems,
  loadProblemsAuthoritative,
  saveProblems,
  saveProblemsMain,
  updateProblemSnapshot,
  reopenProblemForRerun,
} from './problemStore'
import { clearSession, loadWorkspaceSessionId, saveWorkspaceSessionId } from './sessionStore'
import { IconSettings } from './icons'
// 2026-08-15 Q10：demo 注入通道类型化单例
import { getDemoBridge } from './demoBridge'

function createSessionId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

// 任务工作台（对话面板「任务」Tab）——BC-12 真实用量 + BC-11 队列（用户排队的任务，non-auto-run）
const QUEUE_APPROVAL_BLOCK = '等待用户授权'
const QUEUE_STATUS_LABEL: Record<QueueEntry['status'], string> = {
  queued: '排队中',
  running: '进行中',
  blocked: '已阻塞',
  paused: '已暂停',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
}

function TaskPanel({
  sessionId,
  refreshKey,
  onStartTask,
  onCancelRunning,
  rootPath,
}: {
  sessionId?: string
  refreshKey?: number
  onStartTask: (entry: QueueEntry) => void
  /** 2026-11-29（P1-3-2）：取消**运行中**任务时通知上层真正停止生成 */
  onCancelRunning: () => void
  rootPath?: string | null
}) {
  const [preheatInfo, setPreheatInfo] = useState<{
    cache: { hash: string; history: Array<{ hit: boolean }> } | null
  } | null>(null)
  const [usage, setUsage] = useState<{
    entries: number
    promptTokens: number
    completionTokens: number
    reasoningTokens: number
    totalTokens: number
    cost: number
    unknownCostEntries: number
    usageUnknownEntries: number
    cacheHitRate: number | null
  } | null>(null)
  const [budget, setBudget] = useState<{
    settings: { limitUsd: number | null; pauseOnReach: boolean }
    state: { limit: number | null; spent: number; reached: boolean }
  } | null>(null)
  const [queue, setQueue] = useState<QueueState>({ entries: [] })
  const [draft, setDraft] = useState('')
  const [msg, setMsg] = useState<string | null>(null)
  // BC-13 Git 只读视图（status + 最近提交；写操作走对话授权）
  const [git, setGit] = useState<{
    branch: string | null
    dirty: boolean
    files: Array<{ path: string }>
    log: Array<{ shortHash: string; subject: string }>
  } | null>(null)
  const [gitMsg, setGitMsg] = useState<string | null>(null)
  useEffect(() => {
    if (!rootPath) {
      setGit(null)
      setGitMsg(null)
      return
    }
    let cancelled = false
    void Promise.all([
      window.neonforge.git?.read('status', rootPath),
      window.neonforge.git?.read('log', rootPath, { limit: 5 }),
    ]).then(([statusRes, logRes]) => {
      if (cancelled) return
      if (!statusRes?.ok) {
        setGit(null)
        setGitMsg(statusRes?.error ?? '无法读取 Git 状态')
        return
      }
      setGitMsg(null)
      setGit({
        ...(statusRes.data as {
          branch: string | null
          dirty: boolean
          files: Array<{ path: string }>
        }),
        log: logRes?.ok ? (logRes.data as Array<{ shortHash: string; subject: string }>) : [],
      })
    })
    return () => {
      cancelled = true
    }
  }, [rootPath])
  useEffect(() => {
    void window.neonforge.preheat?.status?.().then(setPreheatInfo)
  }, [])
  useEffect(() => {
    void window.neonforge.usage?.summary(sessionId).then(setUsage)
    void window.neonforge.budget?.get?.().then(setBudget)
  }, [sessionId])
  const [usageExportMsg, setUsageExportMsg] = useState<string | null>(null)
  // 2026-11-28 审计（D-1 留 3）：usage:export 原无 UI——UsageStore.exportCsv 已实现（台账 → CSV 落盘）。
  const exportUsage = () => {
    setUsageExportMsg(null)
    void window.neonforge.usage.export().then((r) => {
      setUsageExportMsg(r.ok ? `已导出：${r.path ?? ''}` : (r.error ?? '导出失败'))
    })
  }
  useEffect(() => {
    if (!sessionId) {
      setQueue({ entries: [] })
      return
    }
    void window.neonforge.queue?.list(sessionId).then(setQueue)
  }, [sessionId, refreshKey])

  const applyResult = (r: QueueResult | undefined) => {
    if (!r) return
    if (r.ok && r.queue) {
      setQueue(r.queue)
      setMsg(null)
    } else {
      setMsg(r.error ?? '操作失败')
    }
  }
  const run = (fn: () => Promise<QueueResult> | undefined) => {
    void fn()?.then(applyResult)
  }
  const handleAdd = () => {
    const title = draft.trim()
    if (!sessionId || !title) return
    void window.neonforge.queue?.enqueue(sessionId, title).then((r) => {
      applyResult(r)
      if (r?.ok) setDraft('')
    })
  }
  const handleStart = (entry: QueueEntry) => {
    if (!sessionId) return
    void window.neonforge.queue?.start(sessionId, entry.id).then((r) => {
      applyResult(r)
      if (r?.ok) onStartTask(entry)
    })
  }

  const running = queue.entries.find((e) => e.status === 'running')
  const history = preheatInfo?.cache?.history ?? []
  const hitRate =
    history.length > 0
      ? Math.round((history.filter((h) => h.hit).length / history.length) * 100)
      : 0
  return (
    <div className="nf-task">
      <details open>
        <summary>任务队列</summary>
        {running ? (
          <p className="nf-meta">进行中：{running.title}</p>
        ) : (
          <p className="nf-placeholder">暂时没有进行中的任务</p>
        )}
        <form
          className="nf-queue__add"
          onSubmit={(e) => {
            e.preventDefault()
            handleAdd()
          }}
        >
          <input
            type="text"
            aria-label="添加待办任务"
            value={draft}
            placeholder="添加任务（描述你想完成的事）"
            onChange={(e) => setDraft(e.target.value)}
          />
          <button type="submit" disabled={!draft.trim() || !sessionId}>
            添加
          </button>
        </form>
        {msg ? <p className="nf-meta">⚠ {msg}</p> : null}
        {queue.entries.length === 0 ? (
          <p className="nf-placeholder">队列为空</p>
        ) : (
          <ul className="nf-queue">
            {queue.entries.map((entry, index) => (
              <li key={entry.id} className="nf-queue__item">
                <div className="nf-queue__title">
                  {index + 1}. {entry.title}
                </div>
                <div className="nf-meta">
                  状态：{QUEUE_STATUS_LABEL[entry.status]}
                  {entry.blockReason ? ` · ${entry.blockReason}` : ''}
                  {entry.failReason ? ` · ${entry.failReason}` : ''}
                </div>
                <div className="nf-queue__actions">
                  {(entry.status === 'queued' || entry.status === 'paused') && (
                    <>
                      <button
                        type="button"
                        onClick={() => handleStart(entry)}
                        disabled={Boolean(running)}
                        title={running ? '已有运行中的任务' : undefined}
                      >
                        开始
                      </button>
                      {entry.status === 'queued' && (
                        <button
                          type="button"
                          onClick={() =>
                            run(() => window.neonforge.queue.pause(sessionId!, entry.id))
                          }
                        >
                          暂停
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          run(() => window.neonforge.queue.cancel(sessionId!, entry.id))
                        }
                      >
                        取消
                      </button>
                      {index > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            run(() =>
                              window.neonforge.queue.reorder(sessionId!, entry.id, index - 1),
                            )
                          }
                        >
                          上移
                        </button>
                      )}
                      {index < queue.entries.length - 1 && (
                        <button
                          type="button"
                          onClick={() =>
                            run(() =>
                              window.neonforge.queue.reorder(sessionId!, entry.id, index + 1),
                            )
                          }
                        >
                          下移
                        </button>
                      )}
                    </>
                  )}
                  {entry.status === 'running' && (
                    <>
                      <button
                        type="button"
                        onClick={() =>
                          run(() => window.neonforge.queue.pause(sessionId!, entry.id))
                        }
                      >
                        暂停
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          run(() => window.neonforge.queue.complete(sessionId!, entry.id))
                        }
                      >
                        完成
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          // 2026-11-29 审计修复（P1-3-2）：取消**运行中**任务必须同时停止
                          // 聊天侧生成——原实现只翻队列状态，任务继续跑（孤儿，仍计费）
                          onCancelRunning()
                          run(() => window.neonforge.queue.cancel(sessionId!, entry.id))
                        }}
                      >
                        取消
                      </button>
                    </>
                  )}
                  {entry.status === 'blocked' && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          // 2026-11-30 全量审计 P1-9：「恢复」原实现只把 status 翻成 running，
                          // 既不发送对话也不收口——条目占住唯一活跃位却什么都不做，只有手动点
                          // 「完成」或「取消」能脱身（死按钮）。
                          // 恢复的语义是「重新开始这条任务」：resume 成功后走与「开始」相同的
                          // 启动路径（切回对话 + externalRequest 发送标题），由回合收口结算。
                          if (!sessionId) return
                          void window.neonforge.queue?.resume(sessionId, entry.id).then((r) => {
                            applyResult(r)
                            if (r?.ok) onStartTask(entry)
                          })
                        }}
                        disabled={Boolean(running)}
                      >
                        恢复
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          run(() => window.neonforge.queue.complete(sessionId!, entry.id))
                        }
                      >
                        完成
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          run(() => window.neonforge.queue.cancel(sessionId!, entry.id))
                        }
                      >
                        取消
                      </button>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </details>
      {/* 2026-08-03 A7 审计修复：占位措辞诚实化；BC-10 变更集状态在 DeliveryPanel */}
      <details>
        <summary>Git（只读）</summary>
        {gitMsg ? <p className="nf-meta">⚠ {gitMsg}</p> : null}
        {git ? (
          <>
            <p className="nf-meta">
              分支：{git.branch ?? '—'} ·{' '}
              {git.dirty ? `${git.files.length} 个未提交变更` : '工作区干净'}
            </p>
            {git.files.slice(0, 10).map((f) => (
              <p key={f.path} className="nf-meta">
                · {f.path}
              </p>
            ))}
            {git.log.length > 0 ? <p className="nf-meta">最近提交：</p> : null}
            {git.log.slice(0, 5).map((entry) => (
              <p key={entry.shortHash} className="nf-meta">
                · {entry.shortHash} {entry.subject}
              </p>
            ))}
          </>
        ) : null}
      </details>
      {/* 2026-11-29 审计修复（#3-18）：原来这里写死「待审核变更：无」——无论真实状态如何都这么显示。
          产品已把「待审核/已暂存计数」记为 V1.5 延后（00-product-design.md:516），正确做法是**不显示**，
          而不是显示一个恒为「无」的假状态。改指向真实位置。 */}
      <p className="nf-placeholder">变更审核在「产物」区</p>
      <details open>
        {/* 2026-11-29 审计修复（P1-3-19）：原标签写「本轮用量」，数据其实是 usage:summary(sessionId)
            ——整个会话的累计。改标签为实情。 */}
        <summary>本会话用量</summary>
        {usage ? (
          <>
            <p className="nf-meta">
              请求 {usage.entries} 次 · 输入 {usage.promptTokens} / 输出 {usage.completionTokens}{' '}
              tokens
              {usage.reasoningTokens > 0 ? `（推理 ${usage.reasoningTokens}）` : ''}
              {/* 2026-11-29 审计修复：计量未知的条目单独标出，不混入 token 数字（I19 不伪造精确） */}
              {usage.usageUnknownEntries > 0
                ? ` · ${usage.usageUnknownEntries} 条计量未知（Provider 未返回 usage）`
                : ''}
            </p>
            <p className="nf-meta">
              成本{' '}
              {usage.unknownCostEntries > 0
                ? `未知（${usage.unknownCostEntries} 条无价格）`
                : usage.entries === 0
                  ? '无用量数据'
                  : usage.cost.toFixed(4)}
              {usage.cacheHitRate !== null
                ? ` · 缓存命中率 ${Math.round(usage.cacheHitRate * 100)}%`
                : ' · 缓存口径未知'}
            </p>
            {budget ? (
              <p className="nf-meta">
                预算（本月）：
                {budget.state.limit === null
                  ? '未设置'
                  : `${budget.state.spent.toFixed(4)} / ${budget.state.limit}`}
                {budget.state.reached ? ' · 已达阈值' : ''}
                {budget.settings.pauseOnReach ? '（达阈值后下一轮暂停）' : ''}
              </p>
            ) : null}
          </>
        ) : (
          <p className="nf-meta">—</p>
        )}
        {/* 2026-11-30 审计修复（D5）：原标签写「前缀缓存 X% 命中」——那是 PrefixCache 对**本地
            前缀文本 hash** 的比较（preheat.ts:94 `ensure`），跟 Provider 侧上下文缓存是否命中
            毫无关系（被评估的请求不带任何会话历史）。真正可观测的缓存命中率在上一行的
            cacheHitRate（usage 里的 prompt_cache_hit_tokens）。这里改述为它实际是什么。 */}
        <p className="nf-meta">
          {preheatInfo?.cache
            ? `标准前缀 ${preheatInfo.cache.hash} · 本地复用 ${hitRate}%（未变化即不重建；非服务端命中率）`
            : '—'}
        </p>
        <div className="nf-settings__row">
          <span>
            导出用量台账 <em>全部请求的 token/成本明细写成 CSV（与本机台账同目录）</em>
          </span>
          <button
            type="button"
            className="nf-settings__export"
            onClick={exportUsage}
            aria-label="导出用量台账 CSV"
          >
            导出 CSV
          </button>
        </div>
        {usageExportMsg && <p className="nf-settings__export-msg">{usageExportMsg}</p>}
      </details>
    </div>
  )
}

// 主工作区（布局 v3 · AI Agent IDE：左会话区 | 中对话（核心）| 右产物区 | 底部状态栏）
// 定位：用户不写代码——对话指挥 agent，产物区查看 agent 产出；无常驻大编辑器
export default function MainWorkspace({
  rootPath,
  onBackStart,
  onKeyExpired,
  onProjectCreated,
  initialPrompt,
  recovered,
  onRecoveredDismiss,
}: {
  rootPath: string | null
  onBackStart: () => void
  onKeyExpired: () => void
  onProjectCreated?: (path: string) => void
  initialPrompt?: string // 2026-08-04 启动页方案 A：进入工作区预填对话输入框（不自动发送）
  /** ADR-027（Flow 8）：崩溃后启动自动恢复——顶部一次性恢复条 */
  recovered?: boolean
  onRecoveredDismiss?: () => void
}) {
  const [chatTab, setChatTab] = useState<'chat' | 'tasks'>('chat')
  // P1 修复：会话 ID 由工作区持有（Tab 切换会卸载对话面板——不得每次重挂载生成新会话导致台账/验收/变更集失联）
  // 2026-11-17 审查修复：会话 ID 跨重启保留（队列/验收/变更集以它为键；原每次启动新 UUID 导致重启后记录不可达）
  const [sessionId, setSessionId] = useState<string>(
    () => loadWorkspaceSessionId(rootPath) ?? createSessionId(),
  )
  const [activePath, setActivePath] = useState<string | null>(null)
  const [content, setContent] = useState<string>('')
  const [working, setWorking] = useState(false)
  // 2026-08-04 审计修复（D2）：有待批准工具操作（授权卡）——状态栏提示（键盘用户感知，Shift+Tab 可回退到授权卡）
  const [pendingApproval, setPendingApproval] = useState(false)
  // ADR-030（2026-12-17）：问题台账 7 态派生——ConversationPanel 上报的流程事实（待决策 kind /
  // 方案确认位 / 失败）；与 working / deliveryPkg 合成后经 deriveProblemStatus 写活动问题状态。
  const [convFlow, setConvFlow] = useState<ConversationFlowState>({
    pending: 'none',
    planConfirmed: false,
    failed: false,
  })
  const onFlowChange = useCallback((flow: ConversationFlowState) => {
    setConvFlow((prev) =>
      prev.pending === flow.pending &&
      prev.planConfirmed === flow.planConfirmed &&
      prev.failed === flow.failed
        ? prev
        : flow,
    )
  }, [])
  // 2026-08-05 用户反馈 2：isActionPromise 状态栏提示（非侵入——不插入对话流）——模型说要做没动手时提示可回复「继续」
  const [actionHint, setActionHint] = useState<string | null>(null)
  const [chatKey, setChatKey] = useState(0)
  const [rerunRequest, setRerunRequest] = useState<string | null>(null) // 05 B：复跑请求
  // 2026-11-29（P1-3-2）：外部停止请求（队列取消运行中任务）——自增触发 ConversationPanel 停止
  const [stopRequest, setStopRequest] = useState(0)
  const [queueRefreshKey, setQueueRefreshKey] = useState(0) // BC-11：队列变更后刷新任务面板
  // 2026-12-15（V1.5 状态栏计数通道）：待审核计数——源 = changeset 中 status==='pending' 的项数。
  // 0 项不渲染（防「恒 0 假状态」——2026-11-29 审计 #3-18 的同一裁定）；Flow 6 的 pending
  // 生产者上线后自然出现。已暂存计数本批只预留通道（V1 无暂存语义，D10 一体式），
  // 生效随 Flow 6（stagedCount 恒 0 → 不渲染）。
  const [pendingReviewCount, setPendingReviewCount] = useState(0)
  // 2026-12-15（V1.5 §五 状态栏）：当前 git 分支——TaskPanel 只读视图不复用（状态栏独立一处）。
  // 非 git 项目/读取失败 → null → 不渲染（不留假占位）。
  const [statusBranch, setStatusBranch] = useState<string | null>(null)
  const [stagedCount] = useState(0)
  const [showSettings, setShowSettings] = useState(false)
  // 竞品（Cursor/Claude）：模型名常驻可见——放状态栏右段，不抢对话区
  const [modelLabel, setModelLabel] = useState<string | null>(null)
  const refreshModelLabel = useCallback(() => {
    void window.neonforge.gateway.activeModel?.().then((m) => {
      if (m) setModelLabel(`${m.providerLabel} · ${m.shortName}`)
    })
  }, [])
  useEffect(() => {
    refreshModelLabel()
  }, [refreshModelLabel, showSettings])
  // 08 快捷键（D0 §6）：⌘, 打开/关闭设置 + ⌘N 新任务（全局）
  const handleNew = () => {
    // 2026-11-30 全量审计 P1-3 / P1-8：切换会话前必须**真正收口**在途回合。
    //
    // 原实现只换 sessionId + 清 UI 状态：main 侧 HTTP 继续跑（token 继续计费）、
    // 队列条目永不停下也永不结束（下一回合还会把它伪造成 completed）、
    // 旧面板卸载后 chunk 无人接收——用户的回复直接消失。
    // 先让旧回合明确失败收口，再发停止信号（停止走既有的 stopRequest 通道，含 main 侧 abort）。
    abandonRunningTurn('任务被新问题中止')
    setStopRequest((n) => n + 1)
    const nextSession = createSessionId()
    setSessionId(nextSession)
    sessionIdRef.current = nextSession
    setActiveProblem(null)
    activeProblemRef.current = null
    currentTaskRef.current = null
    setConvFlow({ pending: 'none', planConfirmed: false, failed: false })
    // 2026-11-17 审查修复：新任务必须清空旧任务确认位/主进程计划清单/交付镜像——
    // 原仅换 sessionId + 清消息，新面板继承 goalConfirmed/planConfirmed，方案卡不弹、写入门提前放行。
    setGoalConfirmed(false)
    setPlanConfirmed(false)
    setGoalSeq((s) => s + 1)
    goalTextRef.current = ''
    lastPromptRef.current = null
    setActivePath(null)
    setContent('')
    setDeliveryPkg(null)
    setRealChanges([])
    setActionHint(null)
    setPendingApproval(false)
    workingRefForQueue.current = false
    queueReviewPendingRef.current = null
    setWorking(false)
    setChatTab('chat')
    setRerunRequest(null)
    try {
      void window.neonforge.plannedFiles?.reset()
      void window.neonforge.session?.setPlanConfirmed?.(false)
    } catch {
      /* 主进程复位失败——renderer 新面板仍从空状态开始 */
    }
    // 2026-11-30 P1-4：清空的是本项目的会话存档（rootPath 未变——「新问题」不换目录）
    clearSession(rootPath)
    setChatKey((k) => k + 1)
  }
  // 会话 ID 持久化（per rootPath）——重启后 queue/acceptance/changeset 仍可定位
  useEffect(() => {
    saveWorkspaceSessionId(rootPath, sessionId)
  }, [rootPath, sessionId])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault()
        setShowSettings((v) => !v)
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        handleNew()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  const [deliveryPkg, setDeliveryPkg] = useState<DeliveryPackage | null>(initDeliveryPkg())
  const [problems, setProblems] = useState<ProblemInstance[]>(initProblems)
  const [problemsHydrated, setProblemsHydrated] = useState(false)
  const demoProblemsRef = useRef<ProblemInstance[] | null>(null)
  useEffect(() => {
    const demo = getDemoBridge()?.problems
    if (demo) {
      demoProblemsRef.current = demo
      setProblems(demo)
      setProblemsHydrated(true)
      return
    }
    void loadProblemsAuthoritative(loadProblems())
      .then((loaded) => {
        setProblems(loaded)
        // 审计 P1：ADR-018 以 main 为权威——启动加载成功后同步一次 localStorage 降级缓存，
        // 避免旧缓存/旧会话在 main 数据丢失时反而把陈旧台账写回 main。
        saveProblems(loaded)
      })
      .finally(() => setProblemsHydrated(true))
  }, [])
  const [activeProblem, setActiveProblem] = useState<string | null>(null)
  // ADR-030：活动问题镜像 + 当前任务记账。派生 effect 只改 activeProblemRef 指向的问题
  // （切换选中不改写历史问题状态）；currentTaskRef 让 task.written 每个任务实例只发一次。
  const activeProblemRef = useRef<string | null>(null)
  const currentTaskRef = useRef<{ problemId: string; written: boolean } | null>(null)
  // 13 交付包联动：真实工具执行（write/edit）成功 → 收集变更 → 生成真实交付包（覆盖 demo）
  const [realChanges, setRealChanges] = useState<Array<{ file: string; op: string }>>([])
  // 2026-08-04 体验修复：真实文件变更 → 文件树/@mention 刷新（write 成功后用户看不到新文件的根因）
  const [fileTreeRefreshKey, setFileTreeRefreshKey] = useState(0)
  const refreshProjectFiles = () => {
    if (!rootPath) return
    void window.neonforge.workspace
      .listDir(rootPath)
      .then((entries) =>
        setProjectFiles(entries.filter((e) => e.kind === 'file').map((e) => e.name)),
      )
  }
  const lastPromptRef = useRef<string | null>(null) // 最近用户输入——复跑 rerunPrompt 兜底
  const handleToolResult = (r: { name: string; file?: string; ok: boolean }) => {
    if (!r.ok || !r.file) return
    // ADR-030（指标口径）：task.written = 同一任务实例首次 write/edit 成功（每周完成写入的任务数
    // 的计数源；task.files_produced 仍由状态机按文件增量发——两者语义不同：这里每任务一次）。
    const task = currentTaskRef.current
    if (task && !task.written) {
      task.written = true
      tlog('task.written', { problemId: task.problemId, file: r.file })
    }
    setRealChanges((prev) =>
      prev.some((c) => c.file === r.file)
        ? prev
        : [...prev, { file: r.file as string, op: r.name }],
    )
    setFileTreeRefreshKey((k) => k + 1) // 文件变更 → 文件树重载
    refreshProjectFiles() // @mention 列表同步
    // 06 断点续做深度（基线 §21）：授权操作记录到问题快照 authorized（跨会话可回溯）
    // 2026-08-06 用户「HUD.js 授权清单记录了两次」：label=[工具名]文件——write+edit 各授权一次 → label 不同 → 两条记录；
    // 修复：按文件去重（同一文件任何工具授权过即视为已授权——TrustLadder 不重复显示）；
    // 举一反三：r.file 是绝对路径（writeExecutor 返回 filePath）→ endsWith 精确匹配唯一标识（不同目录同名文件绝对路径不同不误判；不用 includes 防路径后缀巧合）
    if (activeProblem) {
      setProblems((prev) =>
        prev.map((p) => {
          if (p.id !== activeProblem) return p
          // 2026-08-15 Q9：authorized 结构化（{tool, file}——原 `[工具] 路径` 字符串拼接；旧存档 string 归一后比较）
          const file = r.file as string // 闭包内 narrowing 丢失——外层已守卫 !r.file
          const entry = { tool: r.name, file }
          const rawAuth = (p.snapshot?.authorized ?? []) as Array<
            { tool: string; file: string } | string
          >
          const normalized = rawAuth.map((a) => {
            if (typeof a !== 'string') return a
            const m = a.match(/^\[(.+?)\] (.+)$/)
            return m ? { tool: m[1], file: m[2] } : { tool: 'unknown', file: a }
          })
          const alreadyFile = normalized.some((a) => a.file === r.file)
          if (!alreadyFile)
            tlog('problem.snapshot_updated', { problemId: activeProblem, field: 'authorized' })
          return alreadyFile ? p : updateProblemSnapshot(p, { authorized: [...normalized, entry] })
        }),
      )
    }
  }
  // 2026-08-04：目标确认回写——模型【目标确认：xxx】→ 更新台账标题/快照 goal + 项目 README（目录名不变）
  // 2026-08-07 无阶段重构 S4：requirementConfirmed → goalConfirmed（目标确认——无阶段下确认「达成什么」）；删 inferFlowModel（模型风格随阶段体系移除）
  const [goalSeq, setGoalSeq] = useState(0) // 2026-08-07 无阶段重构 S4：目标确认次数——每次确认 = 任务边界（信任清除驱动；goalConfirmed 恒 true 后靠它感知新目标）
  // 2026-08-08 会话日志（用户「每次应该是单独的会话日志」）：当前会话 ID——ConversationPanel 挂载（进入对话）生成后上报
  // （MainWorkspace 侧 timeline 事件 goal-confirmed/exec-confirmed 归属同一会话）
  const sessionIdRef = useRef(sessionId)
  // 会话 ID 变化 → 引用同步（timeline/tlog 等主线程侧记录用）
  useEffect(() => {
    sessionIdRef.current = sessionId
  }, [sessionId])
  const handleSessionStart = (id: string) => {
    sessionIdRef.current = id
  }
  // 2026-12-15（V1.5 状态栏计数）：待审核计数按会话加载 + 在「回合收口」时刷新
  // （changeset 变化发生在回合内——收口后重取一次；Flow 6 逐项审核后另有刷新点）
  // 2026-12-15：useCallback——effect 依赖列表显式（eslint exhaustive-deps 干净项）
  const refreshPendingReview = useCallback((sid: string | null) => {
    if (!sid) {
      setPendingReviewCount(0)
      return
    }
    void window.neonforge.changeset?.list(sid).then((c) => {
      if (sessionIdRef.current !== sid) return
      const n = c ? c.items.filter((i) => i.status === 'pending').length : 0
      setPendingReviewCount(n)
    })
  }, [])
  useEffect(() => {
    refreshPendingReview(sessionId)
  }, [sessionId, refreshPendingReview])
  useEffect(() => {
    if (!rootPath) {
      setStatusBranch(null)
      return
    }
    let cancelled = false
    // 防御：旧 mock/部分宿主无 git 命名空间时 `git?.read(...)` 返回 undefined——
    // 直接 .then 会抛 TypeError 被 ErrorBoundary 当成界面故障。Promise.resolve 归一。
    void Promise.resolve(window.neonforge.git?.read?.('status', rootPath)).then((r) => {
      if (cancelled) return
      setStatusBranch(r?.ok ? ((r.data as { branch: string | null }).branch ?? null) : null)
    })
    return () => {
      cancelled = true
    }
  }, [rootPath])
  // BC-11：授权状态与队列同步——等待授权时把运行中任务标为阻塞；恢复只在「授权通过」回调执行
  useEffect(() => {
    const sid = sessionIdRef.current
    if (!sid || !pendingApproval) return
    void window.neonforge.queue?.list(sid).then((q) => {
      const running = q.entries.find((e) => e.status === 'running')
      if (!running) return
      void window.neonforge.queue
        .block(sid, running.id, QUEUE_APPROVAL_BLOCK)
        .then((r) => r?.ok && setQueueRefreshKey((k) => k + 1))
    })
  }, [pendingApproval])
  // 2026-08-15 补齐：问题台账事件（06 §1.7 problem.*——M3 建模后接线）
  const tlog = (type: string, detail: Record<string, unknown>) => {
    try {
      void window.neonforge.timeline?.log?.({
        session: sessionIdRef.current || (rootPath ?? undefined),
        type,
        role: 'system',
        detail,
      })
    } catch {
      /* 日志失败不影响 */
    }
  }
  // 2026-08-04 P2：目标确认卡确认 → 回写（确定性收敛，不依赖模型标记）
  // 2026-08-07 无阶段重构 S4：不再 handleStageChange（无阶段无推进）——确认目标即结束澄清，进入能力检查/执行方案
  const [goalConfirmed, setGoalConfirmed] = useState(false)
  const [planConfirmed, setPlanConfirmed] = useState(false) // 2026-08-07 无阶段重构 S4：执行方案确认（ExecutionConfirmCard）
  // 2026-08-04 体验修复：需求阶段用户需求文本暂存（无阶段重构 S4：目标文本暂存——「确认目标」兜底回写/注入用——不依赖模型【目标确认：】标记）
  const goalTextRef = useRef('')
  // 2026-08-07 用户决策（行业共识——显式结构化确认，非确认词匹配）：确认全部走对话内嵌确认/拒绝卡片（像授权卡）
  // P3b（ADR-024）：合并单卡——方案确认即任务边界（isNewTask 时 goalSeq+1）；不再有目标卡路径的
  // 重入调用（原 `if (!goalConfirmed) handleGoalConfirmed()` 会在 syncPlanMirror 之后触发
  // planned-files:reset，把刚同步的清单清空而 planConfirmedRef 仍 true——main 不一致态）。
  const handlePlanConfirmed = (info?: PlanConfirmResult) => {
    setGoalConfirmed(info ? info.goalConfirmed : true)
    setPlanConfirmed(info ? info.planConfirmed : true)
    const goal = info?.goal?.trim() || goalTextRef.current || initialPrompt || '目标已确认'
    goalTextRef.current = goal
    if (activeProblem) {
      setProblems((prev) =>
        prev.map((p) =>
          p.id === activeProblem
            ? {
                ...updateProblemSnapshot(p, { goal }),
                title: goal.length > 20 ? goal.slice(0, 20) + '…' : goal,
              }
            : p,
        ),
      )
      tlog('problem.snapshot_updated', { problemId: activeProblem, field: 'goal' })
    }
    if (rootPath) void window.neonforge.workspace.updateProjectTitle(rootPath, goal)
    // P3b：仅新任务边界递增（同任务修订不重置本地信任——清单/信任的 main 侧重置已由 hook 原子 IPC 完成）
    if (info?.isNewTask) setGoalSeq((s) => s + 1)
  }
  // P3b（ADR-024）：目标卡退场——handleGoalConfirmed/handleGoalRejected 已无消费方删除。
  // goal 确认只余领域兼容壳（confirm('goal')，旧快照路径可达但无 UI 触发点）；
  // 其镜像/台账回写职责并入 handlePlanConfirmed 的 PlanConfirmResult（goal 字段）。
  const handleExecutionRejected = () => {
    // P3b（ADR-024）：合并卡拒绝 = 双确认位回退（对齐领域 userDecided 的拒绝语义）
    setGoalConfirmed(false)
    setPlanConfirmed(false)
  }
  // ADR-013：任务快照跨重启——恢复确认位到 MainWorkspace 渲染镜像（领域权威仍在 ConversationPanel stateRef）
  const handleTaskStateRestored = (s: { goalConfirmed: boolean; planConfirmed: boolean }) => {
    setGoalConfirmed(s.goalConfirmed)
    setPlanConfirmed(s.planConfirmed)
  }
  const handleUserMessage = (text: string) => {
    lastPromptRef.current = text
    // 2026-08-07 用户决策：确认词正则匹配删除（「可以撤销吗」也触发等误触发——行业共识是结构化确认动作）——
    // 确认只走卡片按钮（目标/执行/达成）+ 授权卡
    if (!goalConfirmed) goalTextRef.current = text // 目标未确认时用户说的话即目标描述
    // ticket 07：从零开始 → 首条消息创建真实项目目录（0-1 交付真实执行地基——后续模型在真实项目内 write/read）
    if (!rootPath && onProjectCreated) {
      void window.neonforge.workspace.initProject(text).then((r) => {
        if (r.ok) onProjectCreated(r.path)
      })
    }
    // 06 问题台账：发送 → 创建问题实例（持久化——断点续做基础；同标题复跑 → 更新状态不新增）
    // 2026-08-04 修复：setActiveProblem 移出 setProblems updater（React 严格模式 updater 双调 + updater 内 setState 反模式——activeProblem 设置不可靠，导致目标确认回写台账失败）
    const inst = createProblem(text, sessionId)
    const dup = problems.find((x) => x.title === inst.title)
    const targetId = dup ? dup.id : inst.id
    activeProblemRef.current = targetId
    currentTaskRef.current = { problemId: targetId, written: false }
    tlog(dup ? 'problem.rerun' : 'problem.created', {
      problemId: targetId,
      title: inst.title,
    })
    // ADR-030（指标口径）：任务开始 = 用户消息创建/复跑问题实例（同标题复跑标 rerun=true）。
    tlog('task.started', { problemId: targetId, ...(dup ? { rerun: true } : {}) })
    setActiveProblem(targetId)
    setProblems((prev) => {
      if (dup) {
        // 复跑/续做：保留快照（目标更新 + 记录待办）
        // 2026-11-30 全量审计 P1-10：复跑必须把 sessionId 指向**当前**会话——
        // 原实现保留旧 sessionId，关闭门禁查的是旧会话的验收记录（旧的一次通过会为
        // 新交付背书，旧的一次失败也会把新交付拦住）。语义收在 problemStore 里可单测。
        return [
          reopenProblemForRerun(dup, {
            text,
            sessionId,
            updatedAt: inst.updatedAt,
            updatedAtIso: inst.updatedAtIso ?? new Date().toISOString(),
          }),
          ...prev.filter((x) => x.id !== dup.id),
        ]
      }
      return [inst, ...prev]
    })
  }
  // 06 问题台账：台账持久化（localStorage 降级；main 为同步权威——ADR-018）
  // 2026-11-29：main 现在强制验收门禁（关闭前查记录）。拒绝时必须让用户看见，
  // 并回滚本地乐观关闭——否则 UI 显示已关闭而 main 仍保留旧状态，两边分叉。
  const [problemSaveError, setProblemSaveError] = useState<string | null>(null)
  useEffect(() => {
    saveProblems(problems)
    if (!problemsHydrated || demoProblemsRef.current) return
    void saveProblemsMain(problems).then((r) => {
      if (r.ok) {
        setProblemSaveError(null)
        return
      }
      setProblemSaveError(r.error ?? '问题台账保存被拒绝')
      // 回滚：从 main 重新取权威状态（关不掉的条目会回到原状态）
      void loadProblemsAuthoritative(problems).then((authoritative) => {
        if (authoritative.length > 0) setProblems(authoritative)
      })
    })
  }, [problems, problemsHydrated])
  // 06 问题台账：选中问题——closed 复开 → 复跑（「上次那个再跑一遍」）
  const handleSelectProblem = (id: string) => {
    activeProblemRef.current = id
    setActiveProblem(id)
    const p = problems.find((x) => x.id === id)
    if (p && p.status === 'closed') setRerunRequest(p.title)
  }
  // ADR-030（2026-12-17）：问题台账 7 态赋值——把当前会话的真实流程事实（待决策 kind / 方案确认位 /
  // 运行中 / 交付包就绪 / 失败包）派生为「当前活动问题」的 status 并写回台账。
  // 边界：
  //  - 只改 activeProblemRef 指向的问题（切换选中不重算/不改写历史问题——activeProblem 不在依赖里）；
  //  - closed 是终态——派生永不覆盖 closed（复开只经 handleUserMessage → reopenProblemForRerun）；
  //  - 派生只在事实变化时写（status 相同返回原数组，避免保存 effect 空转）。
  useEffect(() => {
    const pid = activeProblemRef.current
    if (!pid) return
    const delivered = deliveryPkg?.status === 'delivered'
    setProblems((prev) => {
      let changed = false
      const next = prev.map((p) => {
        if (p.id !== pid) return p
        const status = deriveProblemStatus({
          closed: p.status === 'closed',
          failed: convFlow.failed,
          pending: convFlow.pending,
          working,
          planConfirmed: convFlow.planConfirmed,
          delivered,
        })
        if (status === p.status) return p
        changed = true
        return { ...p, status }
      })
      return changed ? next : prev
    })
  }, [convFlow, working, deliveryPkg])
  // BC-11：用户从任务队列点「开始」→ 切回对话并发送该任务标题（走既有 externalRequest 通道）
  // 2026-11-30 审计修复：记住是**哪一条**队列任务——本回合收口时要把它标完成/失败。
  // 原来任务开跑后队列条目永远停在 running（UI 的「失败」标签写不出来，还占着并发位）。
  const startedQueueEntryRef = useRef<{ sessionId: string; entryId: string } | null>(null)
  const handleStartQueuedTask = (entry: QueueEntry) => {
    if (sessionId) startedQueueEntryRef.current = { sessionId, entryId: entry.id }
    setChatTab('chat')
    setRerunRequest(entry.title)
  }
  /**
   * 2026-12-15（V1.5 Flow 7）：队列自动推进——收口后取队首 queued（跳过 paused）再开。
   * 只在 `!failed && !pendingDecision` 时调用（setTimeout(0) 避开 panel state 批处理）。
   *
   * 竞态边界（与 send 的 finally 顺序相关）：send 在 finally 里先 releaseWorking，
   * 再 flushPendingSend——若用户在本回合末尾排了对话消息，flush 已开新回合且
   * `working` 已为 true；此时推进队列会给新回合开第二个 externalRequest（send 无守卫）。
   * 因此这里以「同步查 workingRef 不现实 + 延迟一拍后 working 已置位」为准：
   * 用户排队消息优先于队列推进（用户输入≠自动推进），工作态被占用即放弃推进，条目保持 queued。
   */
  const autoAdvanceQueue = (sid: string) => {
    setTimeout(() => {
      if (sessionIdRef.current !== sid) return // 会话已切走（新问题/复跑）——不推进
      void window.neonforge.queue?.list(sid).then((q) => {
        if (sessionIdRef.current !== sid) return
        // 对话回合已接管（排队消息 flush 出来的新回合 / 用户已手动发送）——不抢
        if (workingRefForQueue.current) return
        const next = q.entries.find((e) => e.status === 'queued')
        if (!next) return
        void window.neonforge.queue?.start(sid, next.id).then((r) => {
          if (!r?.ok) return
          startedQueueEntryRef.current = { sessionId: sid, entryId: next.id }
          setRerunRequest(next.title)
          setQueueRefreshKey((k) => k + 1)
        })
      })
    }, 0)
  }
  // 2026-12-15（V1.5 Flow 7）：working 的同步镜像——onWorkingChange 回调到达即更新 ref，
  // 不等 React 渲染提交（自动推进的 setTimeout(0) 可能早于 effect）。
  const workingRefForQueue = useRef(false)
  const setWorkingSynced = (w: boolean) => {
    workingRefForQueue.current = w
    setWorking(w)
  }
  /**
   * 2026-11-30 全量审计 P1-8 / P1-20：回合收口必须**认回合归属**，不能认「当前会话」。
   *
   * 原实现（P1 修复时引入）只记住「哪一条队列任务在跑」，收口时不校验它属于哪个会话：
   * 用户在任务跑着时点「新问题」（或从队列切到另一条任务），新会话第一个回合结束就会
   * 拿旧 sessionId 的 entryId 去 finish——把**旧**任务标成完成/失败，而真正被打断的那条
   * 永远停在 running（还占着单活跃位）。
   *
   * 现在收口带 sid 校验；不匹配时只清 ref（新回合与它无关），不伪造结果。
   */
  const settleStartedQueueEntry = (failed: boolean, reason?: string, sid?: string): void => {
    const started = startedQueueEntryRef.current
    if (!started) return
    // 有 sid 且不匹配 → 本回合不是那条任务——不动它，也不清 ref（它仍在跑）
    if (sid && started.sessionId !== sid) return
    startedQueueEntryRef.current = null
    void window.neonforge.queue?.finish?.(
      started.sessionId,
      started.entryId,
      failed ? 'failed' : 'completed',
      failed ? reason : undefined,
    )
    setQueueRefreshKey((k) => k + 1)
  }
  /**
   * 2026-11-30 全量审计 P1-8：会话切换前先把旧回合**明确收口**。
   * 在跑的队列任务不能静默变成孤儿——它被打断是事实，就记成 failed 并写原因。
   */
  const abandonRunningTurn = (reason: string): void => {
    settleStartedQueueEntry(true, reason)
  }
  /** 2026-12-15（V1.5 Flow 7）：审核暂停的挂起态——队列任务的收口存在待决策时记下 sessionId；
   *  用户在卡/授权上作出决策所触发的**下一次收口**（不再来自队列，startedQueueEntryRef 已清）
   *  才是本轮推进时机。没有这个显式挂起态，「下一次收口再走」永远不可达
   *  （settleStartedQueueEntry 在首收口就把 startedQueueEntryRef 清空了）。 */
  const queueReviewPendingRef = useRef<string | null>(null)
  const handleTurnSettled = (failed: boolean, ctx?: TurnSettledContext) => {
    const sid = sessionIdRef.current
    if (!sid) return
    const hasStarted = startedQueueEntryRef.current != null
    settleStartedQueueEntry(failed, failed ? '执行失败' : undefined, sid)
    refreshPendingReview(sid)
    // 2026-12-15（V1.5 Flow 7）自动推进语义：
    // a) 本回合是队列任务：失败 → 停（余项保持 queued 等手动），并清挂起态；
    //    成功但存在待决策（确认卡/授权卡）→ 审核暂停（记挂起态，不推进）；
    //    成功且无待决策 → 立即推进。
    // b) 本回合不是队列任务但存在挂起态：由用户解决决策点触发的收口——成功且仍无待决策才推进；
    //    再次失败或又出现待决策则继续挂起/停止。
    if (hasStarted) {
      if (failed) {
        queueReviewPendingRef.current = null
        return
      }
      if (ctx?.pendingDecision) {
        queueReviewPendingRef.current = sid
        return
      }
      queueReviewPendingRef.current = null
      autoAdvanceQueue(sid)
      return
    }
    if (queueReviewPendingRef.current === sid) {
      if (failed || ctx?.pendingDecision) {
        // 决策交互后的回合又失败/又出现新决策点——保持挂起（失败等用户手动）
        if (failed) queueReviewPendingRef.current = null
        return
      }
      queueReviewPendingRef.current = null
      autoAdvanceQueue(sid)
    }
  }
  // BC-11：授权结果 → 仅批准时恢复队列；拒绝保持 blocked（用户可取消/修改后恢复）
  const handleApprovalResolved = (result: 'approved' | 'rejected') => {
    if (result !== 'approved') {
      setQueueRefreshKey((k) => k + 1)
      return
    }
    const sid = sessionIdRef.current
    if (!sid) return
    void window.neonforge.queue?.list(sid).then((q) => {
      const blocked = q.entries.find(
        (e) => e.status === 'blocked' && e.blockReason === QUEUE_APPROVAL_BLOCK,
      )
      if (!blocked) return
      void window.neonforge.queue
        .resume(sid, blocked.id)
        .then((r) => r?.ok && setQueueRefreshKey((k) => k + 1))
    })
  }
  // 2026-08-03 A5 审计修复：交付包「确认问题关闭」→ 同步问题台账（SessionPanel 状态 closed——跨组件状态一致）
  const handleConfirmClosed = () => {
    const sid = sessionIdRef.current
    if (sid) {
      void window.neonforge.queue?.list(sid).then((q) => {
        const active = q.entries.find((e) => e.status === 'running' || e.status === 'blocked')
        if (!active) return
        void window.neonforge.queue
          ?.complete(sid, active.id)
          .then((r) => r?.ok && setQueueRefreshKey((k) => k + 1))
      })
    }
    if (!activeProblem) return
    // 2026-11-29 审计修复（P1-3-1）：不再在这里乐观写 problem.closed。
    // 关不关得掉由 main 的验收门禁决定，事件由 main 在保存成功后发出——
    // 否则被拒时时间线会留一条假的「已关闭」（审计链污染）。
    setProblems((prev) =>
      prev.map((p) => (p.id === activeProblem ? { ...p, status: 'closed' as const } : p)),
    )
    setDeliveryPkg((p) => (p ? { ...p, status: 'closed' } : p))
  }
  // ticket 12 ContextEngine：项目顶层文件 → @mention 列表（真实数据，替换 demo）
  const [projectFiles, setProjectFiles] = useState<string[]>([])
  // ADR-028（Flow 4 S11）：安装预览的环境探测——node_modules 存在则跳过安装；
  // 锁文件决定包管理器命令（无锁文件默认 npm）。随项目滚动/写入刷新。
  const [installEnv, setInstallEnv] = useState<{
    hasNodeModules: boolean
    packageManager: 'npm' | 'pnpm' | 'yarn'
  }>({ hasNodeModules: false, packageManager: 'npm' })
  useEffect(() => {
    if (!rootPath) {
      setProjectFiles([])
      setInstallEnv({ hasNodeModules: false, packageManager: 'npm' })
      return
    }
    void window.neonforge.workspace
      .listDir(rootPath)
      .then((entries) =>
        setProjectFiles(entries.filter((e) => e.kind === 'file').map((e) => e.name)),
      )
    // 环境探测走主进程 install:env——listDir 过滤 node_modules（目录白名单不含它），
    // renderer 看不到该目录（2026-12-01 审计 P2 的同一过滤在 workspace.Ignore 里）。
    void window.neonforge.install?.env(rootPath).then((r) => {
      if (!r?.ok) return
      setInstallEnv({
        hasNodeModules: !!r.hasNodeModules,
        packageManager: r.packageManager ?? 'npm',
      })
    })
  }, [rootPath, fileTreeRefreshKey])
  useEffect(() => {
    if (realChanges.length === 0) return
    setDeliveryPkg((prev) => ({
      status: 'delivered',
      summary: `已${realChanges.length === 1 ? '写入/修改 1 个文件' : `写入/修改 ${realChanges.length} 个文件`}（写前快照已建——可在对话中回滚）`,
      artifacts: realChanges.map((c) => c.file),
      acceptance: prev?.acceptance ?? [], // 保留阶段验收项（07 编排——若已设置）
      nextSteps: [],
      rerunLabel: '↻ 再跑一遍',
      rerunPrompt: lastPromptRef.current ?? undefined,
      diffs: prev?.diffs, // P2 Flow 6：保留真实 diff（由变更集同步写入）
    }))
  }, [realChanges])

  // P2 Flow 6（ADR-026）：真实 diff 供给——交付包 `diffs` 不再只依赖 demo 注入。
  // 数据源 = 变更集（真实写入记录，每项带 buildUnifiedDiff 派生的 diff）。
  // 变更集在回合内变化（真实写入 / 逐处审核 / 回滚）→ 用 fileTreeRefreshKey 与 changeSetEpoch 触发重取。
  const [changeSetEpoch, setChangeSetEpoch] = useState(0)
  // demo 注入的交付包（视觉基线/演示）优先——真实供给只在产品路径（无 demo bridge）时接管
  const demoDeliveryRef = useRef(getDemoBridge()?.delivery != null)
  const refreshDeliveryDiffs = useCallback((sid: string | null) => {
    if (!sid || demoDeliveryRef.current) return
    void window.neonforge.changeset?.list(sid).then((c) => {
      if (sessionIdRef.current !== sid) return
      // 只取「已应用」的真实项（可回滚）；写后待确认项在变更集区走确认/拒绝，不进入 diff 卡
      //（diff 卡的「接受并写入」会把已落盘内容再应用一次——禁止）
      const diffs = (c?.items ?? [])
        .filter((i) => typeof i.diff === 'string' && i.diff.length > 0 && i.status === 'applied')
        .map((i) => ({ path: i.path, diff: i.diff as string }))
      const hasChangeSet = (c?.items.length ?? 0) > 0
      setDeliveryPkg((p) => {
        if (!hasChangeSet) return p ? { ...p, diffs: [] } : p
        if (!p) {
          // 变更集有项（含写后待确认）→ 交付包存在（开发者视图/变更集区可见），diffs 只含可回滚项
          return {
            status: 'draft',
            summary: '',
            artifacts: [],
            acceptance: [],
            nextSteps: [],
            diffs,
          }
        }
        return { ...p, diffs }
      })
    })
  }, [])
  useEffect(() => {
    refreshDeliveryDiffs(sessionId)
  }, [sessionId, refreshDeliveryDiffs, fileTreeRefreshKey, changeSetEpoch])

  function initDeliveryPkg(): DeliveryPackage | null {
    // 数据源：测试注入（window.neonforge.demo.delivery——视觉基线/演示）——产品运行时无 demo 字段 → 空态（真实执行后联动生成）
    return getDemoBridge()?.delivery ?? null
  }

  function initProblems(): ProblemInstance[] {
    // 数据源：测试注入（window.neonforge.demo.problems）优先；否则 localStorage 持久化台账（断点续做基础）
    const demo = getDemoBridge()?.problems
    return demo ?? loadProblems()
  }

  const openFile = useCallback((filePath: string) => {
    void window.neonforge.workspace.readFile(filePath).then((res) => {
      if (res.ok) {
        setActivePath(filePath)
        setContent(res.content)
      }
    })
  }, [])

  // 2026-08-07 无阶段重构 S4：阶段机（flowStage/flowModel/stageHint/stageAdvance/advanceHint/handleStageChange）全部移除——
  // 无阶段流程：目标确认 → 能力检查 → 执行确认 → 达成循环（状态由 goalConfirmed/planConfirmed 表达）

  return (
    <div className="nf-app">
      {/* 2026-08-03 v31 A3：工作区总标题（sr-only——读屏文档结构，视觉隐藏） */}
      <h1 className="nf-sr-only">NeonForge 工作区</h1>
      {/* 左：会话区 */}
      <SessionPanel
        problems={problems}
        activeId={activeProblem}
        onSelect={handleSelectProblem}
        onNew={handleNew}
      />

      {/* 中：对话区（核心，最大）——对话 / 任务 Tabs */}
      <aside className="nf-panel nf-panel--center">
        <header className="nf-panel__header">
          {' '}
          <div className="nf-tabs">
            <button
              type="button"
              className={`nf-tabs__item${chatTab === 'chat' ? ' nf-tabs__item--active' : ''}`}
              onClick={() => setChatTab('chat')}
            >
              对话
            </button>
            <button
              type="button"
              className={`nf-tabs__item${chatTab === 'tasks' ? ' nf-tabs__item--active' : ''}`}
              onClick={() => setChatTab('tasks')}
            >
              任务
            </button>
          </div>
          <div className="nf-chat__actions">
            {/* 2026-11-30：语义 class 与样式 class 分开——原来「新问题/设置/启动页」共用
                .nf-session__new，测试选择器与读屏都分不清三个按钮。样式继续复用 .nf-session__new。 */}
            <button
              type="button"
              className="nf-chat__settings nf-session__new"
              onClick={() => setShowSettings((v) => !v)}
            >
              <IconSettings size={12} /> 设置
            </button>
            <button
              type="button"
              className="nf-chat__back-start nf-session__new"
              onClick={onBackStart}
            >
              启动页
            </button>
          </div>
        </header>
        {/* ADR-027（Flow 8）：崩溃后启动自动恢复的一次性提示条——说明「你现在在哪」，
            可关闭（不阻断使用）。恢复内容本身由 ADR-013 会话快照按 rootPath 键重建。 */}
        {recovered ? (
          <div className="nf-recovery" role="status" aria-label="恢复提示">
            <span className="nf-recovery__text">已恢复到上次意外关闭之前的位置</span>
            <button
              type="button"
              className="nf-recovery__dismiss"
              onClick={() => onRecoveredDismiss?.()}
            >
              知道了
            </button>
          </div>
        ) : null}
        {/* 2026-08-04 UX 修复：0-1 交付流面板移出滚动容器（原在 .nf-panel__body 内被对话内容滚出视口）
            2026-08-07 无阶段重构 S4：阶段卡/推进按钮删除 → 目标确认卡 + 执行确认卡（无阶段交互）
            2026-08-07 无阶段修复（用户「最上面的那块都不需要了」）：dock 顶部全清——GoalCard/执行确认卡都删除，
            确认流程全部走对话（模型【目标确认】标记 / 用户打字确认词）——dock 无任何卡片残留 */}
        {/* 2026-11-29 审计修复（P1-3-1）：验收门禁已移到 main——renderer 只做乐观更新，
            被拒时网络层回滚并把原因播到这里（原实现只在前端 disabled 关闭按钮，绕过 IPC 即可关） */}
        {problemSaveError ? (
          <p className="nf-panel__alert" role="alert">
            {problemSaveError}
          </p>
        ) : null}
        <div className="nf-panel__body">
          {/* 2026-11-30 全量审计 P1-3：对话面板**保活**，不再随 Tab 条件卸载。
              原实现 `chatTab === 'chat' ? <ConversationPanel/> : <TaskPanel/>`——切到「任务」Tab
              会卸载面板，`onStreamChunk` 监听随之摘掉（ConversationPanel.tsx:216-220），
              后续 chunk 无人接收：本轮回复直接从 UI 消失、存档只剩 user 消息，
              而 main 侧 HTTP 照跑、token 照计费（只有 stopGeneration 会真正 abort）。
              CSS 隐藏而非卸载：流所有权与消息状态留在原处，切回来仍是同一条对话。 */}
          <div style={chatTab === 'chat' ? undefined : { display: 'none' }}>
            <ConversationPanel
              key={chatKey}
              rootPath={rootPath}
              currentFile={activePath}
              onKeyExpired={onKeyExpired}
              onWorkingChange={setWorkingSynced}
              onApprovalChange={setPendingApproval}
              onApprovalResolved={handleApprovalResolved}
              onActionPromiseHint={setActionHint}
              externalRequest={rerunRequest}
              onExternalConsumed={() => setRerunRequest(null)}
              stopRequest={stopRequest}
              onToolResult={handleToolResult}
              onUserMessage={handleUserMessage}
              onPlanConfirmed={handlePlanConfirmed}
              onTurnSettled={handleTurnSettled}
              onFlowChange={onFlowChange}
              taskId={activeProblem}
              onPlanRejected={handleExecutionRejected}
              onTaskStateRestored={handleTaskStateRestored}
              planConfirmed={planConfirmed}
              goalSeq={goalSeq}
              recentFilesExternal={projectFiles}
              initialPrompt={initialPrompt}
              onSessionStart={handleSessionStart}
              sessionId={sessionId}
            />
          </div>
          {/* TaskPanel 仍按需挂载（它只读队列状态，卸载无副作用） */}
          {chatTab === 'tasks' ? (
            <TaskPanel
              sessionId={sessionId}
              refreshKey={queueRefreshKey}
              onStartTask={handleStartQueuedTask}
              onCancelRunning={() => {
                // 先切回对话区，用户能看到「已停止」
                setChatTab('chat')
                setStopRequest((n) => n + 1)
              }}
              rootPath={rootPath}
            />
          ) : null}
        </div>
      </aside>

      {/* 右：产物区（工程 / 产物） */}
      <OutputPanel
        rootPath={rootPath ?? ''}
        sessionId={sessionId}
        activePath={activePath}
        content={content}
        deliveryPkg={deliveryPkg}
        onOpenFile={openFile}
        onAdjustProblem={() =>
          setChatTab('chat')
        } /* 2026-08-03 A2 审计修复：继续调整 → 切回对话 Tab（原空函数无反应） */
        onConfirmed={handleConfirmClosed}
        onRerun={(prompt) => setRerunRequest(prompt)}
        fileTreeRefreshKey={fileTreeRefreshKey}
        hasNodeModules={installEnv.hasNodeModules}
        packageManager={installEnv.packageManager}
        // P2 Flow 6（ADR-026）：交付包内审核/回滚 → 重取真实 diff + 刷新状态栏待审核计数
        onChangeSetChange={() => {
          setChangeSetEpoch((n) => n + 1)
          refreshPendingReview(sessionIdRef.current)
        }}
        // 真实 diff 项都已在磁盘（状态 applied）——diff 卡只提供回滚，不提供重复 apply
        appliedDiffPaths={
          demoDeliveryRef.current ? [] : (deliveryPkg?.diffs ?? []).map((d) => d.path)
        }
      />

      {showSettings && (
        <SettingsPanel
          onClose={() => {
            setShowSettings(false)
            refreshModelLabel()
          }}
          onProblemsSynced={(synced) => {
            // ADR-018 审计修复：同步合并结果回到工作区内存态 + localStorage 降级缓存；
            // 随后 autosave 发回的是合并后的版本，不会再覆盖 main/远端赢家。
            if (demoProblemsRef.current) return
            setProblems(synced)
            saveProblems(synced)
          }}
        />
      )}

      {/* 2026-08-03 A4/C3 审计修复：移除硬编码假数据「待审核: 0」+ 状态栏 aria-live（处理中/就绪变化播报）
          2026-08-04 D2：待批准工具操作（授权卡）——状态栏 amber 提示（键盘用户感知） */}
      <footer className="nf-statusbar" role="status" aria-live="polite">
        <span className="nf-statusbar__left">
          {working ? (
            <>
              <span className="nf-statusbar__dot nf-statusbar__dot--working" />
              搭档处理中…
            </>
          ) : pendingApproval ? (
            <>
              <span className="nf-statusbar__dot nf-statusbar__dot--approval" />
              有操作待你批准（对话区授权卡）
            </>
          ) : actionHint ? (
            <>
              <span className="nf-statusbar__dot nf-statusbar__dot--hint" />
              {actionHint}
            </>
          ) : (
            <>
              <span className="nf-statusbar__dot nf-statusbar__dot--ready" />
              就绪
            </>
          )}
          {' │ '}
          {/* 2026-12-15（V1.5 状态栏 §五）：分支名——git 读取成功且有分支时显示；
              非 git 项目/读取失败 → 整段不渲染（不留假占位）。 */}
          {statusBranch ? (
            <>
              <span className="nf-statusbar__segment" title={`分支 ${statusBranch}`}>
                {statusBranch}
              </span>
              {' │ '}
            </>
          ) : null}
          {(rootPath ?? '从零开始').split(/[/\\]/).filter(Boolean).pop()}
          {/* 待审核 / 已暂存计数——N=0 不渲染（无来源不得显示恒 0 假状态）；
              已暂存待 Flow 6 的暂存生产者上线（V1 一体式，D10）。 */}
          {pendingReviewCount > 0 ? (
            <>
              {' │ '}
              <span className="nf-statusbar__segment nf-statusbar__segment--review">
                待审核 {pendingReviewCount} 处
              </span>
            </>
          ) : null}
          {stagedCount > 0 ? (
            <>
              {' │ '}
              <span className="nf-statusbar__segment nf-statusbar__segment--staged">
                已暂存 {stagedCount} 处
              </span>
            </>
          ) : null}
        </span>
        {modelLabel && (
          <span className="nf-statusbar__model" title={modelLabel}>
            {modelLabel}
          </span>
        )}
      </footer>
    </div>
  )
}
