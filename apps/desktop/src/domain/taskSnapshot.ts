// A1 Task 聚合跨重启快照（GitHub #11 / ADR-013）：ConversationState ↔ 纯 JSON 值。
// 领域层单源序列化：Set → string[]；恢复时严格校验（损坏快照返回 null，不阻断启动）。
// 持久化位置由 renderer sessionStore 与消息存档同一记录原子写入（compaction 基准一致）。
import { isPlainObject as isRecord, isStringArray } from './guards.js'
import {
  type Assumption,
  type AssumptionSource,
  type CompletionClaim,
  type ConversationState,
  type DecisionContent,
  type DecisionKind,
  type GoalProposal,
  type PendingKind,
  type PlanProposal,
  type QuickAuthorization,
  type RejectKind,
  type RejectReason,
} from './conversationState.js'

export const TASK_SNAPSHOT_VERSION = 3 as const
/** 兼容版本：1 = ADR-013 初版（假设为 string[]）；2 = ADR-014（假设为 Assumption[]）；
 *  3 = ADR-023（confirmedGoalText + quickAuthorization + PlanProposal.goal/intent） */
const SUPPORTED_SNAPSHOT_VERSIONS = [1, 2, 3] as const

export interface DeniedApproval {
  toolName: string
  subject: string
}

export interface TaskSnapshot {
  version: (typeof SUPPORTED_SNAPSHOT_VERSIONS)[number]
  goalConfirmed: boolean
  planConfirmed: boolean
  resolutionConfirmed: boolean
  pending: PendingKind
  plannedFiles: string[]
  producedFiles: string[]
  filesApproved: boolean
  lastToolFailed: boolean
  decisionContent?: DecisionContent
  deniedApprovals: DeniedApproval[]
  rejectStreak: number
  lastRejectReason?: RejectReason | null
  pendingRepeatCount: number
  unresolvedTextReplies: number
  /** ADR-023（v3）：当前任务已确认的目标文本 */
  confirmedGoalText?: string
  /** ADR-023（v3）：快速路径授权（旧版本恢复时为 undefined——旧会话永不自动确认） */
  quickAuthorization?: QuickAuthorization
}

const PENDING_KINDS: readonly PendingKind[] = [
  'none',
  'goal',
  'plan',
  'approval',
  'resolution',
  'system_clarify',
]
const DECISION_KINDS: readonly DecisionKind[] = [
  'goal',
  'plan',
  'approval',
  'resolution',
  'system_clarify',
]
const REJECT_KINDS: readonly RejectKind[] = [
  'direction',
  'scope',
  'complexity',
  'missing-info',
  'modify',
  'other',
]

const ASSUMPTION_SOURCES: readonly AssumptionSource[] = [
  'model_inference',
  'user_choice',
  'clarification',
]
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

/** 当前任务状态 → 可持久化快照（字段全集；不丢失任何 A1 状态）。 */
export function toTaskSnapshot(state: ConversationState): TaskSnapshot {
  return {
    version: TASK_SNAPSHOT_VERSION,
    goalConfirmed: state.goalConfirmed,
    planConfirmed: state.planConfirmed,
    resolutionConfirmed: state.resolutionConfirmed,
    pending: state.pending,
    plannedFiles: [...state.plannedFiles],
    producedFiles: [...state.producedFiles],
    filesApproved: state.filesApproved,
    lastToolFailed: state.lastToolFailed,
    ...(state.decisionContent ? { decisionContent: state.decisionContent } : {}),
    deniedApprovals: state.deniedApprovals.map((d) => ({
      toolName: d.toolName,
      subject: d.subject,
    })),
    rejectStreak: state.rejectStreak,
    lastRejectReason: state.lastRejectReason ?? null,
    pendingRepeatCount: state.pendingRepeatCount,
    unresolvedTextReplies: state.unresolvedTextReplies,
    confirmedGoalText: state.confirmedGoalText,
    ...(state.quickAuthorization ? { quickAuthorization: state.quickAuthorization } : {}),
  }
}

/** 假设条目兼容解析（ADR-014）：旧字符串 → model_inference；新对象保留来源；非法 → null */
function parseAssumption(raw: unknown): Assumption | null {
  if (typeof raw === 'string') {
    return raw.trim() ? { text: raw, source: 'model_inference' } : null
  }
  if (!isRecord(raw) || typeof raw.text !== 'string' || !raw.text.trim()) return null
  const source = raw.source === undefined ? 'model_inference' : raw.source
  if (typeof source !== 'string' || !ASSUMPTION_SOURCES.includes(source as AssumptionSource)) {
    return null
  }
  return { text: raw.text, source: source as AssumptionSource }
}

function parseAssumptions(raw: unknown): Assumption[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) return null
  const out: Assumption[] = []
  for (const item of raw) {
    // 旧 string[] 存档允许空串（旧 schema 只校验 string）——空条目跳过，不能因一条无意义空串拒绝整个任务快照
    if (typeof item === 'string' && !item.trim()) continue
    const parsed = parseAssumption(item)
    if (!parsed) return null
    out.push(parsed)
  }
  return out
}

function parseGoalProposal(raw: unknown): GoalProposal | undefined {
  if (!isRecord(raw) || typeof raw.statement !== 'string') return undefined
  const assumptions = parseAssumptions(raw.assumptions)
  if (!assumptions) return undefined
  return { statement: raw.statement, assumptions }
}

function parsePlanProposal(raw: unknown): PlanProposal | undefined {
  if (!isRecord(raw) || typeof raw.summary !== 'string') return undefined
  if (
    !Array.isArray(raw.files) ||
    !raw.files.every(
      (f) => isRecord(f) && typeof f.path === 'string' && typeof f.reason === 'string',
    )
  ) {
    return undefined
  }
  const assumptions = parseAssumptions(raw.assumptions)
  if (!assumptions || !isStringArray(raw.verificationPlan)) return undefined
  // ADR-023：goal/intent 可选（v2 快照无这两个字段——保持向后兼容）
  if (raw.goal !== undefined && (typeof raw.goal !== 'string' || !raw.goal.trim())) return undefined
  if (raw.intent !== undefined && raw.intent !== 'quick' && raw.intent !== 'plan') return undefined
  return {
    summary: raw.summary,
    files: raw.files.map((f) => ({ path: f.path as string, reason: f.reason as string })),
    assumptions,
    verificationPlan: raw.verificationPlan,
    ...(typeof raw.goal === 'string' && raw.goal.trim() ? { goal: raw.goal.trim() } : {}),
    ...(raw.intent === 'quick' || raw.intent === 'plan'
      ? { intent: raw.intent as 'quick' | 'plan' }
      : {}),
  }
}

function parseCompletionClaim(raw: unknown): boolean {
  if (!isRecord(raw)) return false
  if (typeof raw.summary !== 'string' || !isRecord(raw.evidence)) return false
  const evidence = raw.evidence
  return (
    Array.isArray(evidence.verification) &&
    evidence.verification.every(
      (v) =>
        isRecord(v) &&
        typeof v.command === 'string' &&
        (v.output === undefined || typeof v.output === 'string') &&
        (v.passed === undefined || typeof v.passed === 'boolean'),
    ) &&
    Array.isArray(evidence.diffs) &&
    evidence.diffs.every((d) => isRecord(d) && typeof d.path === 'string') &&
    isStringArray(evidence.pendingQuestions)
  )
}

function parseApproval(raw: unknown): boolean {
  if (!isRecord(raw)) return false
  return (
    typeof raw.toolName === 'string' &&
    typeof raw.subject === 'string' &&
    typeof raw.reason === 'string' &&
    typeof raw.risk === 'string' &&
    ['low', 'medium', 'high'].includes(raw.risk)
  )
}

function parseSystemClarify(raw: unknown): boolean {
  if (!isRecord(raw)) return false
  return (
    typeof raw.statement === 'string' &&
    typeof raw.underlying === 'string' &&
    ['goal', 'plan', 'resolution'].includes(raw.underlying)
  )
}

/** 决策内容深层校验：卡渲染会直接读 proposal.files/assumptions/pendingQuestions——结构不符必须拒绝。
 * 校验同时归一化（旧字符串假设 → Assumption[]——ADR-014），返回可安全渲染的干净对象。 */
export function normalizeDecisionContent(raw: unknown): DecisionContent | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.kind !== 'string' || !DECISION_KINDS.includes(raw.kind as DecisionKind)) {
    return undefined
  }
  if (typeof raw.since !== 'string') return undefined
  const kind = raw.kind as DecisionKind
  if (kind === 'goal') {
    const proposal = parseGoalProposal(raw.proposal)
    return proposal ? { kind, since: raw.since, proposal } : undefined
  }
  if (kind === 'plan') {
    const proposal = parsePlanProposal(raw.proposal)
    return proposal ? { kind, since: raw.since, proposal } : undefined
  }
  if (kind === 'resolution') {
    if (!parseCompletionClaim(raw.proposal)) return undefined
    return {
      kind,
      since: raw.since,
      proposal: raw.proposal as unknown as CompletionClaim,
    }
  }
  if (kind === 'system_clarify') {
    if (!parseSystemClarify(raw.proposal)) return undefined
    return {
      kind,
      since: raw.since,
      proposal: raw.proposal as unknown as DecisionContent['proposal'],
    }
  }
  if (kind === 'approval') {
    if (!parseApproval(raw.approval)) return undefined
    return {
      kind,
      since: raw.since,
      approval: raw.approval as unknown as DecisionContent['approval'],
    }
  }
  return undefined
}

function parseRejectReason(raw: unknown): RejectReason | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.kind !== 'string' || !REJECT_KINDS.includes(raw.kind as RejectKind)) {
    return undefined
  }
  if (raw.text !== undefined && typeof raw.text !== 'string') return undefined
  if (raw.target !== undefined && typeof raw.target !== 'string') return undefined
  return {
    kind: raw.kind as RejectKind,
    ...(typeof raw.text === 'string' ? { text: raw.text } : {}),
    ...(typeof raw.target === 'string' ? { target: raw.target } : {}),
  }
}

/** 快速授权解析（ADR-023 v3）：存在时全部字段必须合法（损坏 → 整快照拒绝）。
 *  v1/v2 快照无此字段 → undefined（旧会话永不自动确认）。 */
function parseQuickAuthorization(raw: unknown): QuickAuthorization | null | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) return null
  if (typeof raw.instruction !== 'string' || !raw.instruction.trim()) return null
  if (raw.policy !== 'standard' && raw.policy !== 'auto') return null
  if (typeof raw.since !== 'string' || !raw.since) return null
  if (typeof raw.rootPath !== 'string' || !raw.rootPath) return null
  if (typeof raw.autoConfirmed !== 'boolean') return null
  return {
    instruction: raw.instruction,
    policy: raw.policy,
    since: raw.since,
    rootPath: raw.rootPath,
    autoConfirmed: raw.autoConfirmed,
  }
}

/** 快照 → 任务状态；版本/类型/枚举非法 → null（调用方回退 initialState，不崩）。 */
export function fromTaskSnapshot(raw: unknown): ConversationState | null {
  if (!isRecord(raw)) return null
  if (!SUPPORTED_SNAPSHOT_VERSIONS.includes(raw.version as 1 | 2 | 3)) return null
  if (typeof raw.pending !== 'string' || !PENDING_KINDS.includes(raw.pending as PendingKind)) {
    return null
  }
  // P3b（ADR-024）：旧快照的 pending:'goal' 归一为 none（目标卡已退场——保留会造出无卡可点的
  // 永久冻结 pending）；其 decisionContent（GoalProposal）一并丢弃（无渲染器）。不升快照版本：
  // 归一在恢复侧静默完成（旧存档仍可读）。
  const pending: PendingKind = raw.pending === 'goal' ? 'none' : (raw.pending as PendingKind)
  if (
    typeof raw.goalConfirmed !== 'boolean' ||
    typeof raw.planConfirmed !== 'boolean' ||
    typeof raw.resolutionConfirmed !== 'boolean' ||
    typeof raw.filesApproved !== 'boolean' ||
    typeof raw.lastToolFailed !== 'boolean'
  ) {
    return null
  }
  if (!isStringArray(raw.plannedFiles) || !isStringArray(raw.producedFiles)) return null
  if (!Array.isArray(raw.deniedApprovals)) return null
  const deniedApprovals: DeniedApproval[] = []
  for (const entry of raw.deniedApprovals) {
    if (!isRecord(entry)) return null
    if (typeof entry.toolName !== 'string' || typeof entry.subject !== 'string') return null
    deniedApprovals.push({ toolName: entry.toolName, subject: entry.subject })
  }
  if (
    !isCount(raw.rejectStreak) ||
    !isCount(raw.pendingRepeatCount) ||
    !isCount(raw.unresolvedTextReplies)
  ) {
    return null
  }
  // 归一后的 decisionContent：
  // - pending 原为 goal → 整份丢弃（见上）
  // - kind==='goal' 但 pending 非 goal（不一致快照）→ 丢弃（无渲染器，保留会冻结）
  // - system_clarify.underlying==='goal' → 丢弃（包装的是 GoalProposal，无法派生清单；不伪造 plan 包装）
  let decisionContent =
    raw.pending === 'goal' ? undefined : normalizeDecisionContent(raw.decisionContent)
  if (decisionContent?.kind === 'goal') decisionContent = undefined
  if (
    decisionContent?.kind === 'system_clarify' &&
    (decisionContent.proposal as { underlying?: unknown } | undefined)?.underlying === 'goal'
  ) {
    decisionContent = undefined
  }
  const lastRejectReason = parseRejectReason(raw.lastRejectReason)
  // ADR-023（v3）：confirmedGoalText 可选（v1/v2 无——兜底空串）；quickAuthorization 存在则必须合法
  if (raw.confirmedGoalText !== undefined && typeof raw.confirmedGoalText !== 'string') return null
  const quickAuthorization = parseQuickAuthorization(raw.quickAuthorization)
  if (quickAuthorization === null) return null
  // 非 approval 决策点必须有可渲染内容；approval 卡由消息中的授权工具调用承载（可无 decisionContent）
  if (pending !== 'none' && pending !== 'approval' && !decisionContent) return null
  return {
    goalConfirmed: raw.goalConfirmed,
    planConfirmed: raw.planConfirmed,
    resolutionConfirmed: raw.resolutionConfirmed,
    pending,
    plannedFiles: new Set(raw.plannedFiles),
    producedFiles: new Set(raw.producedFiles),
    filesApproved: raw.filesApproved,
    lastToolFailed: raw.lastToolFailed,
    ...(decisionContent ? { decisionContent } : {}),
    deniedApprovals,
    rejectStreak: raw.rejectStreak,
    lastRejectReason: lastRejectReason ?? null,
    pendingRepeatCount: raw.pendingRepeatCount,
    unresolvedTextReplies: raw.unresolvedTextReplies,
    confirmedGoalText: typeof raw.confirmedGoalText === 'string' ? raw.confirmedGoalText : '',
    ...(quickAuthorization ? { quickAuthorization } : {}),
  }
}
