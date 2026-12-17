// 问题台账存储（ticket 06）：ProblemInstance 创建/持久化——断点续做基础（基线 §21 问题实例持久化）
import type { PendingKind } from '../domain/conversationState'
import type { ProblemInstance, ProblemSnapshot, ProblemStatus } from './types'

export const PROBLEMS_KEY = 'nf-problems'
// 2026-11-28 审计：上限单源——domain/problemLedger 的 PROBLEMS_MAX（原字面量重复，两处可漂移）
export { PROBLEMS_MAX } from '../domain/problemLedger'
import { PROBLEMS_MAX as MAX } from '../domain/problemLedger'
const PROBLEMS_MAX = MAX // 本地别名保持既有调用点不变

// 发送消息 → 创建问题实例（title 截断 20 字；status 理解中；updatedAt 时分；快照 goal=首句）
// ADR-030：初始态 = understanding（分析/澄清阶段；方案卡出现后由 deriveProblemStatus 推进）。
export function createProblem(text: string, sessionId?: string): ProblemInstance {
  const title = text.length > 20 ? text.slice(0, 20) + '…' : text
  const now = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  return {
    id: `p${Date.now()}`,
    title,
    status: 'understanding',
    updatedAt: now,
    updatedAtIso: new Date().toISOString(),
    revision: 1,
    snapshot: { goal: text, decisions: [], authorized: [], pending: [] },
    // 2026-11-29：记录会话 ID——验收记录按 sessionId 存，main 关闭前据此查门禁
    ...(sessionId ? { sessionId } : {}),
  }
}

// 更新问题快照（合并——保留已有字段，2026-08-02 断点续做深度增强）
export function updateProblemSnapshot(
  problem: ProblemInstance,
  patch: Partial<ProblemSnapshot>,
): ProblemInstance {
  const base = problem.snapshot ?? {
    goal: problem.title,
    decisions: [],
    authorized: [],
    pending: [],
  }
  return { ...problem, snapshot: { ...base, ...patch } }
}

/**
 * 2026-11-30 全量审计 P1-10：同标题复跑 → 复用的 Problem 实例必须改指向**当前会话**。
 *
 * 验收记录在 main 按 sessionId 存放，关闭门禁据 `problem.sessionId` 查记录。
 * 原实现复跑时只更新 updatedAt/status，保留旧 sessionId：
 *  - 旧会话验收通过 → 为这一轮的全新交付背书（门禁形同虚设）
 *  - 旧会话验收失败 → 把这一轮拦住（假阳性）
 *  - 一个会话里关闭多个 Problem 时，它们查到的是同一份记录
 * 复跑是一次新的交付，必须绑定承载它的会话。
 */
export function reopenProblemForRerun(
  existing: ProblemInstance,
  next: { text: string; sessionId?: string; updatedAt: string; updatedAtIso: string },
): ProblemInstance {
  const snap = updateProblemSnapshot(existing, {
    goal: next.text,
    pending: [
      ...(existing.snapshot?.pending ?? []).filter((x) => x !== next.text).slice(-4),
      next.text,
    ],
  })
  const { sessionId: _drop, ...rest } = snap
  void _drop
  return {
    ...rest,
    ...(next.sessionId ? { sessionId: next.sessionId } : {}),
    updatedAt: next.updatedAt,
    updatedAtIso: next.updatedAtIso,
    status: 'understanding',
  }
}

/** 问题台账 7 态派生（2026-12-17，ADR-030）——输入全是当前会话的真实流程事实：
 *  - closed：交付包「确认问题关闭」（终态，用户消息复跑时才由 reopenProblemForRerun 重开）
 *  - failed：最后一个 assistant 消息是错误（非 cancelled——对齐失败包口径）
 *  - pending：会话级单一决策点（plan=方案卡 / approval·goal·system_clarify=待你操作 / resolution=已交付待确认）
 *  - working：回合运行中；planConfirmed：方案确认位（卡片/文本/快速路径三通道同源）
 *  - delivered：交付包就绪（deliveryPkg.status === 'delivered'）
 * 优先级：closed > failed > 待决策 > 运行中/已交付 > 兜底（方案未确认=理解中；已确认=执行中）。
 * 纯函数、无 IO——L1 可枚举全部 7 态。 */
export interface ProblemFlowFacts {
  closed: boolean
  failed: boolean
  pending: PendingKind
  working: boolean
  planConfirmed: boolean
  delivered: boolean
}

export function deriveProblemStatus(flow: ProblemFlowFacts): ProblemStatus {
  if (flow.closed) return 'closed'
  if (flow.failed) return 'failed-recoverable'
  if (flow.pending === 'plan') return 'awaiting-plan'
  if (flow.pending === 'approval' || flow.pending === 'goal' || flow.pending === 'system_clarify') {
    return 'awaiting-input'
  }
  if (flow.pending === 'resolution') return 'delivered'
  if (flow.working) return flow.planConfirmed ? 'executing' : 'understanding'
  if (flow.delivered) return 'delivered'
  if (flow.planConfirmed) return 'executing'
  return 'understanding'
}

// localStorage 加载（损坏数据忽略 → fallback；2026-08-15 Q9：旧版 authorized string[] 迁移为结构化 {tool, file}）
export function loadProblems(fallback: ProblemInstance[] = []): ProblemInstance[] {
  try {
    const raw = localStorage.getItem(PROBLEMS_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        return parsed
          .filter((p) => !(p && typeof p === 'object' && 'deletedAt' in p && p.deletedAt))
          .map(migrateAuthorized)
      }
    }
  } catch {
    /* 损坏/不可用——忽略 */
  }
  return fallback
}

// 旧存档迁移：`[工具] 路径` 字符串 → { tool, file }（解析失败保留原文为 file）
function migrateAuthorized(p: ProblemInstance): ProblemInstance {
  const auth = (p.snapshot?.authorized ?? []) as Array<{ tool: string; file: string } | string>
  if (!Array.isArray(auth) || auth.length === 0) return p
  const migrated = auth.map((a) => {
    if (typeof a !== 'string') return a // 已是结构化
    const m = a.match(/^\[(.+?)\] (.+)$/)
    return m ? { tool: m[1], file: m[2] } : { tool: 'unknown', file: a }
  })
  return p.snapshot ? { ...p, snapshot: { ...p.snapshot, authorized: migrated } } : p
}

// 持久化（上限截取——新问题在头部）
export function saveProblems(problems: ProblemInstance[]): void {
  try {
    localStorage.setItem(PROBLEMS_KEY, JSON.stringify(problems.slice(0, PROBLEMS_MAX)))
  } catch {
    /* 存储不可用——忽略（内存态仍工作） */
  }
}

// ADR-018：main 为权威；localStorage 仅降级。main 不可用/测试 mock 缺失时回退本地。
export async function loadProblemsAuthoritative(
  fallback: ProblemInstance[] = [],
): Promise<ProblemInstance[]> {
  const api = typeof window === 'undefined' ? undefined : window.neonforge?.problems
  if (!api?.load) return fallback
  try {
    const result = await api.load()
    if (result.problems.length > 0) return result.problems
    if (fallback.length > 0) {
      await api.save(fallback)
      return fallback
    }
    return []
  } catch {
    return fallback
  }
}

/** 2026-11-29：返回 main 的拒绝原因（null = 成功或被接受）。
 *  main 现在会强制验收门禁——拒绝必须让调用方看见，否则用户以为关闭成功而实际没有。 */
export async function saveProblemsMain(
  problems: ProblemInstance[],
): Promise<{ ok: boolean; error?: string }> {
  try {
    const r = await window.neonforge?.problems?.save?.(problems.slice(0, PROBLEMS_MAX))
    if (!r) return { ok: true } // mock 未实现 save：保持既有行为
    return { ok: r.ok, ...(r.error ? { error: r.error } : {}) }
  } catch {
    /* main 不可用——localStorage 仍保留 */
    return { ok: true }
  }
}
