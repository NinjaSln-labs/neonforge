// Session Timeline BC 领域层（2026-08-15 重建——领域事件体系，非日志打点）
// 原则（DDD）：领域事件 = 聚合状态变化的事实——转换（命令）后 diff 派生（Event Sourcing-lite），
// 任意状态转换自动产生对应事件——替代「散落打点」（组件 tlog 30+ 处逐个手写事件）。
// 事件目录对齐 docs/domain/06-domain-events.md（task.*/plan.*/tool.*/capability.*/execution.*/stuck.*/conversation.*/problem.*）
// 纯逻辑无 React 依赖——L1 可测。

import type { ConversationState } from './conversationState.js'

// === Value Object: TimelineEvent（统一事件结构——对齐 04 §2.6 / session-timeline-domain §2.1） ===
export interface TimelineEvent {
  ts: string // ISO 时间戳（UTC）
  seq: number // 会话内序号（单调递增）
  session: string // 会话标识（UUID——多会话隔离）
  type: TimelineEventType
  role?: 'user' | 'assistant' | 'system' | 'tool'
  detail: Record<string, unknown>
  /** P2-07：事件唯一标识（session + 会话内 seq）——消费方去重/幂等 */
  eventId?: string
  /** P1-02：轻量 Outbox 投递键——重启重放时按此幂等跳过（普通直写事件可缺省） */
  outboxId?: string
  /** P2-07：事件 schema 版本（当前 1；破坏性载荷变更时递增） */
  version?: number
}

// === 事件目录（领域事件穷举——新增事件必须在此登记，06 文档同步） ===
export type TimelineEventType =
  // —— Conversation 聚合：消息/会话 ——
  | 'conversation.message_sent' // 用户消息（含确认词/候选点选）
  | 'conversation.system_nudge' // 系统引导/提示注入（非用户通道——时间线取证）
  | 'conversation.assistant_start' // 模型轮开始（载荷：forceTool 判定）
  | 'conversation.assistant_done' // 模型轮完成（载荷：content/error）
  | 'conversation.interrupted' // 打断（停止按钮/silent）
  | 'conversation.stream_cancelled' // 2026-11-30（P1-3-6）：用户停止 → main 中止在途 HTTP
  | 'conversation.compacted' // 2026-12-04（ADR-022 F）：历史压缩真实发生（main 发——摘要落账）
  | 'conversation.compaction_failed' // 2026-12-05：压缩失败（截断/空摘要——main 发，诊断用）
  // —— Task 聚合：确认点（06 §1.1）——
  | 'task.goal_proposed' // 模型提议目标（【目标确认】标记）
  | 'task.quick_authorized' // 2026-12-05（ADR-023）：用户发送动作授予快速路径执行授权（审计链起点）
  | 'task.goal_confirmed' // 用户确认目标
  | 'task.goal_rejected' // 用户重新描述
  | 'task.plan_proposed' // P2-01：方案提议（规范名）
  | 'task.plan_confirmed' // 用户确认方案
  | 'task.plan_rejected' // 用户修改方案
  | 'task.resolution_proposed' // 模型汇报解决（规范名）
  | 'task.resolution_confirmed' // 用户确认解决
  | 'task.resolution_rejected' // 用户还要改
  | 'task.files_produced' // 产出文件增量（与 tool.executed 分离——P2-05 去重）
  | 'task.started' // 2026-12-17（ADR-030）：任务开始（指标口径——用户消息创建/复跑问题实例）
  | 'task.written' // 2026-12-17（ADR-030）：任务首次写入成功（指标口径——每任务实例一次）
  // —— Conversation 聚合：会话级单一 PENDING（06 §3.2 核心）——
  | 'session.pending_set' // 卡弹出 → 会话进入 PENDING（载荷：kind）
  | 'session.pending_cleared' // 用户决策 → PENDING 解除
  // —— Dialogue 聚合：无进展对话强制澄清（ADR-010——UAT-Sim A-024/A-025）——
  | 'dialogue.loop_guard' // 一级介入：loop guard 指令注入模型（载荷：rounds）
  | 'dialogue.forced_clarify' // 二级介入：系统强制澄清卡弹出（载荷：underlying）
  // 2026-11-28 审计：dialogue.needs_human 删除（ADR-010 三级路径从未实现；
  // 「转人工」由 stuck.needs_human 承载——见 ADR-019）
  // —— PlannedFiles：宿主边界（06 §1.2）——
  | 'plan.approved' // approve-files 批准（载荷：files 新增清单——追加语义）
  | 'plan.auto_confirmed' // 2026-12-05（ADR-023）：快速路径自动确认（载荷：goal/files——不置决策点）
  | 'plan.quick_fallback' // 2026-12-05（ADR-023）：快速路径回退卡片（载荷：reason——机械门拒绝原因）
  | 'quick.authorization_skipped' // 2026-12-05（ADR-023）：用户「先给我方案」覆盖（载荷：reason）
  // 2026-11-28 审计：plan.rejected 删除（清单外拦截由 tool.blocked gate=out-of-plan 承载——见 ADR-019）
  // 2026-11-28 审计：6 个历史别名（task.execution_*/task.achievement_*）删除——「读取窗口」不存在
  // （时间线是 write-only：重放/DLQ 按原始 type 字符串直写，不查注册表；query 也不按旧名过滤——ADR-019）
  // —— ToolRegistry：工具（06 §1.3）——
  | 'tool.requested' // 模型请求工具（载荷：name/args）
  | 'tool.blocked' // 工具被拦（载荷：gate——pending/confirm/out-of-plan/policy + reason）
  | 'tool.executing' // 开始执行（载荷：name/approved/?approvalSource）
  | 'tool.executed' // 成功（载荷：name/file?）
  | 'tool.failed' // 失败（载荷：name/error）
  | 'tool.approved' // 授权批准
  | 'tool.rejected' // 授权拒绝
  | 'tool.remembered' // 允许并记住（任务信任）
  // —— 授权安全（ADR-015）——
  | 'security.trust_delegation_denied' // 低危委托越界被 main 二次校验拒绝（载荷：name/path/reason）
  // 2026-11-30 全量审计：符号链接逃逸被 main 写入边界拦下（载荷：path/rootPath/?tool）
  // 原实现只在 tools.ts:282 发出，从未登记 → 写侧拒收，安全审计事实丢失（被拦了但审计链没有记录）。
  | 'security.symlink_escape_blocked'
  // 2026-11-30 全量审计 P1-5：自动批准（auto/未标注来源）的写入越出主进程可见边界被拦
  // （载荷：name/path/source/reason）——原实现只信 renderer 布尔，edit 在 main 无任何门控
  | 'security.auto_approval_boundary_denied'
  // 2026-12-17 ADR-033：授权票据核验失败（approved=true 但无匹配 args 指纹票据）——「批 A 跑 B」被拦
  | 'security.approval_ticket_denied'
  // —— Capability/Environment（06 §1.4）——
  | 'capability.checked' // 能力检查（载荷：capabilities/missing）
  | 'capability.ledger_updated' // Ledger 回填（载荷：capabilityId/ok——bash 失败归因降级）
  | 'environment.injected' // 环境快照注入模型
  // —— Conversation 聚合：会话生命周期（06 §1.6）——
  | 'conversation.created' // 会话创建（sessionId 生成）
  // —— 执行保障（06 §1.5）——
  | 'execution.forced' // forceTool=true（确认后无产出强制）
  | 'execution.released' // forceTool 释放
  | 'stuck.escalated' // 连续无产出升级
  | 'stuck.needs_human' // 升级仍无效转用户
  // —— Problem：问题台账（06 §1.7——2026-08-15 M3 建模）——
  | 'problem.created' // 问题实例创建/复跑
  | 'problem.rerun' // closed 复开 → 复跑（新 Task 关联同一 Problem）
  | 'problem.snapshot_updated' // 快照回写（goal/authorized/pending）
  | 'problem.closed' // 确认关闭（终态）
  // —— 用量与成本（BC-12）——
  | 'usage.recorded' // Provider 真实 usage 已入账（tokens/cost）
  | 'usage.budget_threshold_reached' // 周期预算达阈值（默认提醒一次；不硬中断）
  | 'usage.period_closed' // 周期结算（ADR-032：已结束自然月关账，main 启动/入账后检查）
  // —— ChangeSet（BC-10）——
  | 'changeset.proposed' // 变更集产生（真实变更记录）
  | 'changeset.reviewed' // 用户审核变更项
  | 'changeset.applied' // 变更应用成功
  | 'changeset.reverted' // 变更回滚成功
  | 'changeset.conflict_detected' // 基线不一致，拒绝覆盖
  // —— TaskQueue（BC-11）——
  | 'queue.entry_enqueued' // 任务入队
  | 'queue.entry_started' // 调度启动
  | 'queue.entry_blocked' // 等待用户决策/授权
  | 'queue.entry_resumed' // 阻塞恢复
  | 'queue.entry_paused' // 暂停
  | 'queue.entry_completed' // 完成/失败/取消终态（outcome）
  | 'queue.entry_cancelled'
  | 'queue.entry_reordered'
  // —— Extension（BC-13）——
  | 'extension.registered' // 扩展注册
  | 'extension.activated' // 激活
  | 'extension.deactivated' // 停用
  | 'extension.invocation_denied' // 未注册/未激活/未授权调用
  | 'extension.capabilities_changed' // 能力集合变化（授权范围重审）
  | 'extension.unregistered' // 扩展移除（MCP 配置删除等）
  // —— Acceptance（BC-14）——
  | 'acceptance.criteria_derived' // 从方案/DoD 派生验收项
  | 'acceptance.item_passed' // 验收项通过
  | 'acceptance.item_failed' // 验收项失败
  | 'acceptance.item_waived' // 验收项豁免
  | 'quality_gate.evaluated' // 门禁判定
  // —— Lifecycle：应用生命周期（ADR-027 Flow 8）——
  | 'lifecycle.recovered' // 崩溃后启动自动恢复到上次项目（载荷：rootPath）
  // —— Card：确认/授权卡 UI 生命周期（用户交互路径可观测——2026-08-15 补全）——
  | 'card.shown' // 卡弹出（载荷：card/name?/args?）
  | 'card.resolved' // 卡被确认/批准（载荷：card/action）
  | 'card.rejected' // 卡被拒绝（载荷：card/action）
  // 2026-11-28 审计：card.dismissed 删除（卡终结由 card.resolved/card.rejected 承载，
  // 任务重置由 conversation.created 承载——见 ADR-019）
  // —— Decision：领域决策点（意图确认重设计 §3.5——与 card.* 并存：card=UI 卡生命周期，decision=领域决策点）——
  | 'decision.requested' // 决策点出现（载荷：kind/since——决策点内容快照随 S3 增强）
  | 'decision.resolved' // 决策被确认/拒绝（载荷：point/action——reason 随 S3 回填）
  // —— Proposal：模型提议解析（S2 登记——§8.2 D；结构化提议事件——决策点产生前的解析层事实）——
  | 'proposal.plan' // 方案提议解析结果（载荷：ok/goal/files/summary——parse-error: reason 打点）
  | 'proposal.completion' // 完成声明解析结果（载荷：ok/summary/evidence 计数）
  | 'proposal.clarify' // ask_user 会话级澄清（V1.5 S1 Task 1.3——载荷：question/type/options）
  // —— Protocol：协议工具化（V1.5——文本标记降级打点；S5 兜底率统计基线）——
  | 'protocol.text_fallback' // 文本标记降级命中（载荷：marker/goal|plan|completion + content_snip——S3 打点）
  // —— Completion：完成对账（S4 登记——§3.5；证据不足诊断事件）——
  | 'completion.evidence_missing' // 完成声明被拒原因（载荷：ok/missing/unverifiable 清单——S4 打点）
  | 'completion.quick_resolved' // 2026-12-05（ADR-023）：快速任务证据通过自动收口（载荷：files/verified）
  // —— Gate：机制拒绝（ADR-016 / GitHub #16——§3.5）——
  | 'gate.denied' // ActionGate/rejection-memory 机制拒绝（非 ask；载荷：name/gate/reason/attribute/risk）
  // —— 元事件（运行时可观测——诊断/状态）——
  | 'conversation.status_change' // working/ready/approval-pending 变化
  | 'conversation.error' // 错误链路（errorType/message）
  | 'conversation.auto_continue' // 已确认后瞬态失败的一次自动续跑（载荷：errorType/reason——证明产品自动续跑）
  | 'execution.force_input' // forceTool 输入快照（取证——planned/produced/projectFiles 三集合）

// === 事件注册表（schema——新增事件三步：登记 → emit → 测试；dev 校验防散落） ===
export interface TimelineEventSpec {
  domain:
    | 'conversation'
    | 'task'
    | 'session'
    | 'plan'
    | 'tool'
    | 'security'
    | 'capability'
    | 'execution'
    | 'stuck'
    | 'problem'
    | 'usage'
    | 'changeset'
    | 'queue'
    | 'extension'
    | 'acceptance'
    | 'card'
    | 'decision'
    | 'proposal'
    | 'completion'
    | 'gate'
    | 'protocol'
    | 'lifecycle'
  role?: 'user' | 'assistant' | 'system' | 'tool'
  detailKeys?: string[] // 期望载荷字段（宽松约定——不强制全有，用于 dev 校验提示）
  dedupe?: boolean // 同会话同 detail 只记一次（卡 shown 等）
  /** 2026-11-30 全量审计 P1-13：谁能发这条事件。
   *  'main' = 主进程权威事实（落盘/门禁/进程/费用）——renderer 经 timeline:log 发会被拒收。
   *  省略 = 'any'（renderer 自己观察到的事实：对话流、卡片生命周期、提案、引导）。
   *  时间线是审计链：主进程发的事件与 renderer 发的事件必须能区分，否则可伪造。 */
  emitter?: 'main' | 'any'
}

export const TIMELINE_EVENT_SPECS: Record<TimelineEventType, TimelineEventSpec> = {
  'conversation.message_sent': { domain: 'conversation', role: 'user', detailKeys: ['content'] },
  'conversation.system_nudge': {
    domain: 'conversation',
    role: 'system',
    detailKeys: ['content', 'kind'],
  },
  'conversation.assistant_start': {
    domain: 'conversation',
    role: 'assistant',
    detailKeys: ['forceTool'],
  },
  'conversation.assistant_done': {
    domain: 'conversation',
    role: 'assistant',
    detailKeys: ['content'],
  },
  'conversation.interrupted': { domain: 'conversation', role: 'system', detailKeys: ['source'] },
  'conversation.stream_cancelled': {
    domain: 'conversation',
    role: 'system',
    detailKeys: ['reason'],
  },
  // 2026-12-04 ADR-022 F：压缩真实发生（main 权威——Gateway.summarize 完成后的落账）。
  // before/after 用字符量（原始 vs 裁剪后的摘要输入）；kept 为保留尾部消息数。
  'conversation.compacted': {
    domain: 'conversation',
    role: 'system',
    detailKeys: ['beforeChars', 'afterChars', 'keptCount', 'summaryChars', 'ms'],
    emitter: 'main',
  },
  // 2026-12-05：压缩失败（摘要被输出预算截断 / 空摘要）——此前失败在时间线无痕，
  // 事后只能靠台账 completion==max_tokens 猜到（真实长任务实测踩中）。
  'conversation.compaction_failed': {
    domain: 'conversation',
    role: 'system',
    detailKeys: ['error'],
    emitter: 'main',
  },
  'task.goal_proposed': { domain: 'task', role: 'assistant', detailKeys: ['goalText'] },
  // ADR-023：用户发送动作授予快速路径授权（审计链起点——用户指令 → 授权 → 自动确认 → 执行）
  'task.quick_authorized': {
    domain: 'task',
    role: 'system',
    detailKeys: ['instruction', 'policy', 'rootPath', 'since'],
  },
  // ADR-023：快速路径自动确认成功（模型声明 intent:quick 且机械门通过——不置决策点）
  'plan.auto_confirmed': { domain: 'plan', role: 'system', detailKeys: ['goal', 'files'] },
  // ADR-023：快速路径回退卡片（canAutoConfirmPlan 拒绝——原因必须进审计链，否则误判不可复盘）
  'plan.quick_fallback': { domain: 'plan', role: 'system', detailKeys: ['reason'] },
  // ADR-023：用户自然语言覆盖（「先给我方案」）——本回合不创建快速授权
  'quick.authorization_skipped': { domain: 'task', role: 'system', detailKeys: ['reason'] },
  'task.goal_confirmed': { domain: 'task', role: 'system', detailKeys: ['point'] },
  'task.goal_rejected': { domain: 'task', role: 'system', detailKeys: ['point'] },
  'task.plan_proposed': { domain: 'task', role: 'assistant', detailKeys: ['plan', 'files'] },
  // ADR-023：确认来源可区分（card=点卡 / text=打字确认 / quick=快速路径自动确认）
  'task.plan_confirmed': {
    domain: 'task',
    role: 'system',
    detailKeys: ['point', '?via', '?newTask'],
  },
  'task.plan_rejected': { domain: 'task', role: 'system', detailKeys: ['point'] },
  'task.resolution_proposed': { domain: 'task', role: 'assistant', detailKeys: ['summary'] },
  'task.resolution_confirmed': { domain: 'task', role: 'system', detailKeys: ['point', '?via'] },
  'task.resolution_rejected': { domain: 'task', role: 'system', detailKeys: ['point'] },
  'task.files_produced': { domain: 'task', role: 'tool', detailKeys: ['files'] },
  // ADR-030（指标口径，docs/product/07-success-metrics.md §6）：任务开始 = 用户消息创建/复跑问题实例；
  // ?rerun = 同标题复跑复用既有问题实例（新 Task 关联同一 Problem——problemId 相同）。
  'task.started': { domain: 'task', role: 'system', detailKeys: ['problemId', '?rerun'] },
  // ADR-030（指标口径）：同一任务实例第一次 write/edit 成功——每周完成写入的任务数 / 任务续时按其计数。
  'task.written': { domain: 'task', role: 'system', detailKeys: ['problemId', 'file'] },
  'session.pending_set': { domain: 'session', role: 'system', detailKeys: ['kind'] },
  'session.pending_cleared': { domain: 'session', role: 'system', detailKeys: ['kind'] },
  'dialogue.loop_guard': { domain: 'session', role: 'system', detailKeys: ['rounds'] },
  'dialogue.forced_clarify': { domain: 'session', role: 'system', detailKeys: ['underlying'] },
  'plan.approved': { domain: 'plan', role: 'system', detailKeys: ['files'] },
  'tool.requested': { domain: 'tool', role: 'tool', detailKeys: ['name', 'args'] },
  'tool.blocked': { domain: 'tool', role: 'tool', detailKeys: ['name', 'gate', 'reason'] },
  'tool.executing': {
    domain: 'tool',
    role: 'tool',
    detailKeys: ['name', 'approved', '?approvalSource'],
    emitter: 'main',
  },
  'tool.executed': { domain: 'tool', role: 'tool', detailKeys: ['name', 'file'] },
  'tool.failed': { domain: 'tool', role: 'tool', detailKeys: ['name', 'error'] },
  'tool.approved': { domain: 'tool', role: 'system', detailKeys: ['name'] },
  'tool.rejected': { domain: 'tool', role: 'system', detailKeys: ['name'] },
  'tool.remembered': { domain: 'tool', role: 'system', detailKeys: ['name', 'file'] },
  // ADR-015：委托越界拒绝（main 第二道防线审计——渲染端委托判定不能被绕过）
  'security.trust_delegation_denied': {
    domain: 'security',
    role: 'system',
    detailKeys: ['name', 'path', 'reason'],
    emitter: 'main',
  },
  // 2026-11-30 全量审计：符号链接逃逸被拦（写入边界/服务目录边界——安全事实必须可追溯）
  'security.symlink_escape_blocked': {
    domain: 'security',
    role: 'system',
    detailKeys: ['path', 'rootPath', 'tool'],
    emitter: 'main',
  },
  // 2026-11-30 全量审计 P1-5：自动批准越界的审计事实（谁、哪条路径、什么来源、为何被拒）
  'security.auto_approval_boundary_denied': {
    domain: 'security',
    role: 'system',
    detailKeys: ['name', 'path', 'source', 'reason'],
    emitter: 'main',
  },
  // ADR-033：授权票据核验失败（tools:execute approved=true 无匹配 args 指纹票据）——安全事实可追溯
  'security.approval_ticket_denied': {
    domain: 'security',
    role: 'system',
    detailKeys: ['name', 'fingerprint', 'reason'],
    emitter: 'main',
  },
  'capability.checked': {
    domain: 'capability',
    role: 'tool',
    detailKeys: ['capabilities', 'missing'],
  },
  'capability.ledger_updated': {
    domain: 'capability',
    role: 'tool',
    detailKeys: ['capabilityId', 'ok'],
    emitter: 'main',
  },
  'environment.injected': { domain: 'capability', role: 'system', detailKeys: ['rootPath'] },
  'conversation.created': { domain: 'conversation', role: 'system', detailKeys: ['session'] },
  'execution.forced': { domain: 'execution', role: 'system', detailKeys: ['reason', '?mode'] },
  'execution.released': { domain: 'execution', role: 'system', detailKeys: ['reason', '?mode'] },
  'stuck.escalated': { domain: 'stuck', role: 'system', detailKeys: ['message'] },
  'stuck.needs_human': { domain: 'stuck', role: 'system', detailKeys: ['message'] },
  'problem.created': { domain: 'problem', role: 'system', detailKeys: ['problemId', 'title'] },
  'problem.rerun': { domain: 'problem', role: 'system', detailKeys: ['problemId', 'title'] },
  'problem.snapshot_updated': { domain: 'problem', role: 'system', detailKeys: ['problemId'] },
  // 2026-11-29（P1-3-17）：补门禁结论——「为什么允许关闭」必须可回溯。
  // 无 sessionId 时没有门禁可查，此时不带 verdict（不是「通过了」，是「没查」）。
  'problem.closed': {
    domain: 'problem',
    role: 'system',
    detailKeys: ['problemId', 'verdict'],
    emitter: 'main',
  },
  'usage.recorded': {
    domain: 'usage',
    role: 'system',
    // kind（2026-12-04 ADR-022 A）：main/aux——压缩校准只取主流条目的真实 promptTokens
    detailKeys: ['provider', 'model', 'tokens', 'cost', 'kind'],
    emitter: 'main',
  },
  'usage.budget_threshold_reached': {
    domain: 'usage',
    role: 'system',
    detailKeys: ['limit', 'spent'],
    emitter: 'main',
  },
  // 2026-11-28 审计保留登记（V2 周期结算预留——见 ADR-019）；2026-12-17 ADR-032 落地：
  // main 启动/用量入账后检查——已结束未关账的自然月各发一次（total = 该周期 summarizeUsage）
  'usage.period_closed': {
    domain: 'usage',
    role: 'system',
    detailKeys: ['period', 'total'],
    emitter: 'main',
  },
  'changeset.proposed': {
    domain: 'changeset',
    role: 'system',
    detailKeys: ['changeId', 'files'],
    emitter: 'main',
  },
  // 2026-11-29：已接线（changeset:review → ChangeSetService.review）。生产路径暂无可审核项
  // （recordMutation 直接置 applied），待 V1.5 Flow 6 真实 diff 供给后可见——见 ADR-019。
  'changeset.reviewed': {
    domain: 'changeset',
    role: 'system',
    detailKeys: ['changeId', 'itemId', 'decision', '?reason'],
    emitter: 'main',
  },
  'changeset.applied': {
    domain: 'changeset',
    role: 'system',
    detailKeys: ['changeId', 'files'],
    emitter: 'main',
  },
  'changeset.reverted': {
    domain: 'changeset',
    role: 'system',
    detailKeys: ['changeId', 'files'],
    emitter: 'main',
  },
  'changeset.conflict_detected': {
    domain: 'changeset',
    role: 'system',
    detailKeys: ['changeId', 'file'],
    emitter: 'main',
  },
  'queue.entry_enqueued': {
    domain: 'queue',
    role: 'system',
    detailKeys: ['entryId', 'taskRef', 'position'],
    emitter: 'main',
  },
  'queue.entry_started': {
    domain: 'queue',
    role: 'system',
    detailKeys: ['entryId', 'taskRef'],
    emitter: 'main',
  },
  'queue.entry_blocked': {
    domain: 'queue',
    role: 'system',
    detailKeys: ['entryId', 'reason'],
    emitter: 'main',
  },
  'queue.entry_resumed': {
    domain: 'queue',
    role: 'system',
    detailKeys: ['entryId'],
    emitter: 'main',
  },
  'queue.entry_paused': {
    domain: 'queue',
    role: 'system',
    detailKeys: ['entryId'],
    emitter: 'main',
  },
  'queue.entry_completed': {
    domain: 'queue',
    role: 'system',
    detailKeys: ['entryId', 'outcome'],
    emitter: 'main',
  },
  'queue.entry_cancelled': {
    domain: 'queue',
    role: 'system',
    detailKeys: ['entryId'],
    emitter: 'main',
  },
  'queue.entry_reordered': {
    domain: 'queue',
    role: 'system',
    detailKeys: ['entryId', 'position'],
    emitter: 'main',
  },
  'extension.registered': {
    domain: 'extension',
    role: 'system',
    detailKeys: ['extensionId', 'kind', 'version', 'capabilityDigest'],
    emitter: 'main',
  },
  'extension.activated': {
    domain: 'extension',
    role: 'system',
    detailKeys: ['extensionId'],
    emitter: 'main',
  },
  'extension.deactivated': {
    domain: 'extension',
    role: 'system',
    detailKeys: ['extensionId'],
    emitter: 'main',
  },
  'extension.invocation_denied': {
    domain: 'extension',
    role: 'system',
    detailKeys: ['extensionId', 'capability', 'reason'],
    emitter: 'main',
  },
  'extension.capabilities_changed': {
    domain: 'extension',
    role: 'system',
    detailKeys: ['extensionId', 'oldDigest', 'newDigest', 'added', 'removed'],
    emitter: 'main',
  },
  'extension.unregistered': {
    domain: 'extension',
    role: 'system',
    detailKeys: ['extensionId', 'kind'],
    emitter: 'main',
  },
  'acceptance.criteria_derived': {
    domain: 'acceptance',
    role: 'system',
    detailKeys: ['recordId', 'source', 'items'],
    emitter: 'main',
  },
  'acceptance.item_passed': {
    domain: 'acceptance',
    role: 'system',
    detailKeys: ['recordId', 'itemId', 'evidenceRef'],
    emitter: 'main',
  },
  'acceptance.item_failed': {
    domain: 'acceptance',
    role: 'system',
    detailKeys: ['recordId', 'itemId', 'reason'],
    emitter: 'main',
  },
  'acceptance.item_waived': {
    domain: 'acceptance',
    role: 'system',
    detailKeys: ['recordId', 'itemId', 'reason'],
    emitter: 'main',
  },
  'quality_gate.evaluated': {
    domain: 'acceptance',
    role: 'system',
    detailKeys: ['verdict', 'blocking', 'waived'],
    emitter: 'main',
  },
  // ADR-027（Flow 8）：崩溃后启动自动恢复（main 权威——lifecycle.json 的 running 标记判定）
  'lifecycle.recovered': {
    domain: 'lifecycle',
    role: 'system',
    detailKeys: ['rootPath'],
    emitter: 'main',
  },
  'card.shown': { domain: 'card', role: 'system', detailKeys: ['card'], dedupe: true },
  'card.resolved': { domain: 'card', role: 'system', detailKeys: ['card', 'action'] },
  'card.rejected': { domain: 'card', role: 'system', detailKeys: ['card', 'action'] },
  'decision.requested': {
    domain: 'decision',
    role: 'system',
    // 2026-11-30（P1-3-12）：?superseded = 重提议/强制澄清包装前的 pending kind（首次请求没有该字段）
    detailKeys: ['kind', 'since', 'content', '?superseded'],
  },
  'decision.resolved': {
    domain: 'decision',
    role: 'system',
    // S7（A0 审校 P1-4）：detailKeys 加 ?reason——reject 载荷带 RejectReason（设计 §3.5——reason 随 S7 回填落地）
    detailKeys: ['point', 'action', '?reason'],
  },
  'proposal.plan': {
    domain: 'proposal',
    role: 'assistant',
    // A-007：两形态载荷精确表达——ok 必选；成功 { goal, summary, files } / 失败 { reason } 形态字段可选
    // P3b（ADR-024）：goal 进载荷（合并卡提议的标题——审计链可从提议还原目标）
    detailKeys: ['ok', '?goal', '?summary', '?files', '?reason'],
  },
  'proposal.completion': {
    domain: 'proposal',
    role: 'assistant',
    detailKeys: ['ok', '?summary', '?verification', '?pendingQuestions'],
  },
  // V1.5 S1 Task 1.3：ask_user 会话级澄清（Task 1.2b 裁定——等价旧 <candidates> 文本块：
  // 不置 DecisionPoint，模型停轮等用户正文回复；options 可选）
  'proposal.clarify': {
    domain: 'proposal',
    role: 'assistant',
    detailKeys: ['question', 'type', '?options', '?assumptions'],
  },
  // V1.5 S3：文本标记降级命中（模型未走协议工具——done 分支探测到标记 → 打点 + 合成引导）
  'protocol.text_fallback': {
    domain: 'protocol',
    role: 'system',
    detailKeys: ['marker', '?content_snip'],
  },
  'completion.evidence_missing': {
    domain: 'completion',
    role: 'system',
    // S4：ok 必选（false——被拒）+ missing/unverifiable 清单（两形态可缺省）
    detailKeys: ['ok', '?missing', '?unverifiable'],
  },
  // ADR-023：快速任务自动收口（证据核验通过 → 直接确认解决，不弹「已解决」卡）
  'completion.quick_resolved': {
    domain: 'completion',
    role: 'system',
    detailKeys: ['files', 'verified'],
  },
  // ADR-016：机制拒绝（与 tool.blocked 分层——gate=领域机制拒绝，tool.blocked=工具执行层拦截）
  'gate.denied': {
    domain: 'gate',
    role: 'system',
    detailKeys: ['name', 'gate', 'reason', 'attribute', 'risk'],
  },
  'conversation.status_change': { domain: 'conversation', role: 'system', detailKeys: ['status'] },
  'conversation.error': { domain: 'conversation', role: 'system', detailKeys: ['errorType'] },
  'conversation.auto_continue': {
    domain: 'conversation',
    role: 'system',
    detailKeys: ['errorType', 'reason'],
  },
  'execution.force_input': {
    domain: 'execution',
    role: 'system',
    detailKeys: ['planned', 'produced'],
  },
}

// dev 校验（纯函数——未登记 type / 缺关键载荷字段 → warn 提示；消费方不阻断）
// A-007：detailKeys 支持 `?` 前缀可选标记（两形态载荷的公共字段必选、形态字段可选——schema 与载荷对齐）
export function validateTimelineEvent(type: string, detail: Record<string, unknown>): string[] {
  const warns: string[] = []
  const spec = TIMELINE_EVENT_SPECS[type as TimelineEventType]
  if (!spec) {
    warns.push(`timeline 事件未登记：${type}——按 A2 三步登记（TIMELINE_EVENT_SPECS → emit → 测试）`)
    return warns
  }
  for (const k of spec.detailKeys ?? []) {
    const optional = k.startsWith('?')
    const key = optional ? k.slice(1) : k
    if (!(key in detail) && !optional) warns.push(`timeline 事件 ${type} 缺载荷字段：${key}`)
  }
  return warns
}

// === 事件派生（Event Sourcing-lite）：转换前后状态 diff → 领域事件 ===
// 纯函数：任何 ConversationState 转换（userConfirmed/userRejected/approvalGranted/applyToolResult/setPending）
// 自动产生对应事件——应用层在转换单点（useConversationState.transition）收集后发送。
export interface DerivedStateEvent {
  type: TimelineEventType
  detail: Record<string, unknown>
}

/** 转换原因（应用层在唯一写入口传入——确认/拒绝不能只靠确认位 diff 推断：
 * goal 重确认时 goalConfirmed 已为 true，确认位无「上升」；而任务边界重置会让确认位掉落。
 * ADR-023：via 区分确认来源（card=点卡 / text=打字确认 / quick=快速路径自动确认）——审计链用。 */
export interface StateTransitionCause {
  action: 'confirm' | 'reject' | 'system'
  point: 'goal' | 'plan' | 'resolution' | 'approval' | 'system_clarify'
  via?: 'card' | 'text' | 'quick'
  /** P3a（ADR-024）：本次方案确认为新任务边界（审计链区分「边界确认」与「同任务修订」） */
  isNewTask?: boolean
}

const TASK_DECISION_POINTS = new Set(['goal', 'plan', 'resolution'])

export function deriveStateEvents(
  prev: ConversationState,
  next: ConversationState,
  cause?: StateTransitionCause,
): DerivedStateEvent[] {
  const events: DerivedStateEvent[] = []
  // —— 确认点（Task 聚合——意图确认重设计 S1：execution→plan / achievement→resolution 语义更名）——
  // 2026-11-24 审计修复：确认位「掉落」不等于用户拒绝——goal 确认会重置 plan/resolution，
  // resolution 确认会重置 plan（任务边界语义）。原实现把任何 true→false 都发 *_rejected，
  // 导致解决确认/新目标确认时误发 plan_rejected/resolution_rejected；而初始目标/方案的普通拒绝
  // 是 false→false，反而从不发事件。现在：
  //   - 确认转换：一律不发拒绝事件（确认不会同时是拒绝；边界重置不是拒绝）；
  //   - 拒绝转换（cause 明确）：在 pending 清除/或直接拒绝处显式补发 task.*_rejected（覆盖 false→false）；
  //   - 无 cause（纯 diff 调用/测试）：以「更高层确认刚置真」判定边界重置，不发误报。
  const goalJustConfirmed = !prev.goalConfirmed && next.goalConfirmed
  const planJustConfirmed = !prev.planConfirmed && next.planConfirmed
  const resolutionJustConfirmed = !prev.resolutionConfirmed && next.resolutionConfirmed
  const confirmCause = cause?.action === 'confirm' ? cause.point : undefined
  // S5 真机 2026-12-01 D-1：「系统操作导致的确认位回落」不是用户拒绝。reopenResolution
  // （第二次完成声明前重新打开解决确认）会把 resolutionConfirmed 置 false——原实现无 cause，
  // 此处的 true→false 被误判成用户拒绝，时间线上出现「用户拒绝过解决」的假事实。
  const systemReset = cause?.action === 'system'
  const rejectCause =
    cause?.action === 'reject' && TASK_DECISION_POINTS.has(cause.point)
      ? (cause.point as 'goal' | 'plan' | 'resolution')
      : undefined
  const rejectedPoints = new Set<'goal' | 'plan' | 'resolution'>()
  const confirmedPoints = new Set<'goal' | 'plan' | 'resolution'>()
  const pushConfirmation = (point: 'goal' | 'plan' | 'resolution'): void => {
    if (confirmedPoints.has(point)) return
    confirmedPoints.add(point)
    const type =
      point === 'goal'
        ? 'task.goal_confirmed'
        : point === 'plan'
          ? 'task.plan_confirmed'
          : 'task.resolution_confirmed'
    events.push({
      type,
      detail: {
        point,
        ...(cause?.via ? { via: cause.via } : {}),
        ...(point === 'plan' && cause?.isNewTask !== undefined ? { newTask: cause.isNewTask } : {}),
      },
    })
  }
  const pushRejection = (point: 'goal' | 'plan' | 'resolution'): void => {
    if (rejectedPoints.has(point)) return
    rejectedPoints.add(point)
    const type =
      point === 'goal'
        ? 'task.goal_rejected'
        : point === 'plan'
          ? 'task.plan_rejected'
          : 'task.resolution_rejected'
    events.push({
      type,
      detail: {
        point,
        ...(next.lastRejectReason ? { reason: next.lastRejectReason } : {}),
      },
    })
  }
  if (!prev.goalConfirmed && next.goalConfirmed) pushConfirmation('goal')
  if (prev.goalConfirmed && !next.goalConfirmed && !confirmCause && !systemReset) {
    // P3b（ADR-024）：rejectCause 存在时不得派发 goal_rejected——合并卡拒绝会同时清 goalConfirmed，
    // 这只是「拒绝方案」的连带效果，不是「用户拒绝目标」（旧路径会派发假事实）。
    if (!rejectCause) pushRejection('goal')
  }
  if (!prev.planConfirmed && next.planConfirmed) pushConfirmation('plan')
  if (
    prev.planConfirmed &&
    !next.planConfirmed &&
    !confirmCause &&
    !systemReset &&
    !goalJustConfirmed &&
    !resolutionJustConfirmed
  ) {
    pushRejection('plan')
  }
  if (!prev.resolutionConfirmed && next.resolutionConfirmed) pushConfirmation('resolution')
  if (
    prev.resolutionConfirmed &&
    !next.resolutionConfirmed &&
    !confirmCause &&
    !systemReset &&
    !goalJustConfirmed &&
    !planJustConfirmed
  ) {
    pushRejection('resolution')
  }
  // 确认 cause：确认位已为 true 的重确认（goal 重提议/plan 重确认）也要记录事件
  //（纯 diff 只看到「没有上升」——ADR-006 目标重确认场景会漏）
  if (confirmCause && TASK_DECISION_POINTS.has(confirmCause)) {
    pushConfirmation(confirmCause as 'goal' | 'plan' | 'resolution')
  }
  // 拒绝 cause：显式补发（覆盖初始确认位 false→false / goal 重确认等 diff 不可见的拒绝）
  if (rejectCause) pushRejection(rejectCause)
  // —— 决策点（领域视图——设计 §3.5；与 card.* 并存：card=UI 卡生命周期，decision=领域决策点）——
  if (prev.pending === 'none' && next.pending !== 'none') {
    events.push({ type: 'session.pending_set', detail: { kind: next.pending } })
    // 2026-11-24 审计：decision.requested 带决策点内容快照（design §3.5「用户当时看到了什么」——
    // 原载荷只有 kind/since，事后无法审计确认卡/方案/证据内容）
    events.push({
      type: 'decision.requested',
      detail: {
        kind: next.pending,
        since: next.decisionContent?.since ?? '',
        ...(next.decisionContent ? { content: next.decisionContent } : {}),
      },
    })
  } else if (prev.pending !== 'none' && next.pending !== 'none') {
    // 2026-11-30 审计修复（P1-3-12）：决策点 some→some 原先不派生任何事件——重提议/强制澄清
    // 会**替换**用户面前的卡内容（decisionContent 换新），而审计链上看起来像「什么都没发生」：
    // 同 kind 新内容 = 模型重提议（同一决策点延续），不同 kind = 强制澄清包装（system_clarify）。
    // 没有这条，回放会认为用户一直盯着第一版方案/目标——「为什么又弹一张卡」无法回答。
    const before = prev.decisionContent
    const after = next.decisionContent
    const changed =
      prev.pending !== next.pending ||
      (before?.since ?? '') !== (after?.since ?? '') ||
      JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)
    if (changed) {
      events.push({
        type: 'decision.requested',
        detail: {
          kind: next.pending,
          since: after?.since ?? '',
          // 重提议标记让回放区分「首次请求」与「第 N 次请求」（没有它两者载荷同形）
          superseded: prev.pending,
          ...(after ? { content: after } : {}),
        },
      })
    }
  }
  if (prev.pending !== 'none' && next.pending === 'none') {
    events.push({ type: 'session.pending_cleared', detail: { kind: prev.pending } })
    // decision.resolved：确认/拒绝由状态 diff 推断（拒绝记忆新增 = approval 拒绝；否则按确认位变化）
    // S7（P1-4）：reject 载荷带 next.lastRejectReason（设计 §3.5——拒绝原因审计）
    if (prev.deniedApprovals.length < next.deniedApprovals.length) {
      events.push({
        type: 'decision.resolved',
        detail: {
          point: 'approval',
          action: 'reject',
          ...(next.lastRejectReason ? { reason: next.lastRejectReason } : {}),
        },
      })
    } else if (prev.pending === 'approval') {
      events.push({ type: 'decision.resolved', detail: { point: 'approval', action: 'confirm' } })
    } else {
      // ADR-010 UAT 二轮修复：system_clarify 的确认/拒绝按 underlying 确认位推断——
      // 原逻辑落 resolutionConfirmed 兜底，委派确认 goal 时被误记为 reject（真机 seq 97 实证）
      const point = prev.pending
      const underlying =
        point === 'system_clarify' && prev.decisionContent?.kind === 'system_clarify'
          ? (prev.decisionContent.proposal as { underlying?: 'goal' | 'plan' | 'resolution' })
              .underlying
          : undefined
      const effective = underlying ?? point
      const confirmed =
        effective === 'goal'
          ? next.goalConfirmed
          : effective === 'plan'
            ? next.planConfirmed
            : next.resolutionConfirmed
      events.push({
        type: 'decision.resolved',
        detail: {
          point,
          action: confirmed ? 'confirm' : 'reject',
          ...(!confirmed && next.lastRejectReason ? { reason: next.lastRejectReason } : {}),
        },
      })
      // 2026-11-24 审计修复：普通拒绝（初始确认位 false→false）diff 不可见——按 decision.resolved
      // 的同一判定显式补发（确认不发；与确认位 diff 通过 rejectedPoints 去重）。
      if (confirmed === false) pushRejection(effective as 'goal' | 'plan' | 'resolution')
    }
  }
  // —— PlannedFiles：批准清单追加（plan.approved）——
  const addedFiles = [...next.plannedFiles].filter((f) => !prev.plannedFiles.has(f))
  if (addedFiles.length > 0) events.push({ type: 'plan.approved', detail: { files: addedFiles } })
  // —— 产出进度（producedFiles 新增——P2-05：独立事件，不与 tool.executed（工具执行事实）重复）——
  const addedProduced = [...next.producedFiles].filter((f) => !prev.producedFiles.has(f))
  if (addedProduced.length > 0)
    events.push({ type: 'task.files_produced', detail: { files: addedProduced } })
  return events
}

// === Domain Service 接口：TimelineLogger（append + query——基础设施实现） ===
// 对齐 04 §3.5（append 便捷方法）+ 通用接入（A3 查询层——本规划 §二-A）
/** 事件类型是否已登记（2026-11-29 审计修复 P1-3-10）。
 *  时间线是审计链——未登记的类型意味着「没人定义过它的语义」，写进去只会污染回放。
 *  原先写侧只用 `spec?.` 可选读取，从未拒绝：任意字符串都能落盘。 */
export function isTimelineEventType(type: string): type is TimelineEventType {
  return Object.prototype.hasOwnProperty.call(TIMELINE_EVENT_SPECS, type)
}

export interface TimelineLogger {
  append(event: Omit<TimelineEvent, 'ts' | 'seq'>): void
  query(filter: {
    session?: string
    type?: TimelineEventType | TimelineEventType[]
    from?: string
    to?: string
    limit?: number
  }): TimelineEvent[]
}

// === A6 去重键（dedupe 事件——同会话同 detail 签名只记一次；纯函数 L1 可测） ===
export function dedupeKey(type: string, detail: Record<string, unknown>): string {
  return `${type}:${JSON.stringify(detail)}`
}

// === 模型提议检测（task.*_proposed——assistant_done content 标记 → 提议事件；纯函数 L1 可测） ===
// 06 §1.1：task.goal_proposed（【目标确认】标记）/ task.plan_proposed（【执行方案】）/ task.resolution_proposed（【已达成】）
// P2-01：新事件名（plan/resolution）。2026-11-28 审计：旧别名（task.execution_*/task.achievement_*）已删除
// ——时间线是 write-only，无读取窗口（ADR-019）
export function detectProposed(content: string): Array<{
  type: 'task.goal_proposed' | 'task.plan_proposed' | 'task.resolution_proposed'
  detail: Record<string, unknown>
}> {
  const out: Array<{
    type: 'task.goal_proposed' | 'task.plan_proposed' | 'task.resolution_proposed'
    detail: Record<string, unknown>
  }> = []
  const t = String(content ?? '')
  if (/【目标确认[:：]/.test(t))
    out.push({
      type: 'task.goal_proposed',
      detail: { goalText: t.match(/【目标确认[:：]\s*([^】]+)/)?.[1]?.trim() ?? '' },
    })
  if (t.includes('【执行方案')) out.push({ type: 'task.plan_proposed', detail: { plan: t } })
  if (t.includes('【已达成')) out.push({ type: 'task.resolution_proposed', detail: { summary: t } })
  return out
}
