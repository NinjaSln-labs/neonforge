// BC-02 授权票据存储（main 本机 JSON；V2 / ADR-033）。
//
// 票据 = 某个 (sessionId, name, args 指纹) 的一次「已展示 / 已申请」调用的执行许可：
//   - 签发：模型流式 tool-call 到达 main 时自动签发（审批卡展示的正是这组 args）；
//     UI 明示动作（安装预览等）经 approval:request-ticket 申请。
//   - 核销：tools:execute 带 approved=true 且工具 requiresApproval 时，必须消费一张同键票据；
//     参数被替换（指纹不匹配）或无票 → 拒绝并落 security.approval_ticket_denied。
//
// 只存指纹与计数（不存 args 内容）；原子写 0600；损坏容忍 → 空（fail-closed）。
// 跨重启保留：恢复的待授权工具卡（ADR-013）批准时仍可匹配到原流签发的票据。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { argsFingerprint } from '../domain/approvalTicket.js'

export interface ApprovalTicket {
  sessionId: string | null
  name: string
  fingerprint: string
  /** 同键未消费票据数（模型可能重复发出同一调用） */
  count: number
  at: string
}

/** 未消费票据条目上限（超出丢最旧——未决卡紧邻其流式调用，不会被埋到 200 条之后） */
export const MAX_APPROVAL_TICKETS = 200

function normSession(sessionId: string | null | undefined): string | null {
  return typeof sessionId === 'string' && sessionId ? sessionId : null
}

export function validateApprovalTickets(input: unknown): ApprovalTicket[] {
  if (!input || typeof input !== 'object') return []
  const raw = (input as { tickets?: unknown }).tickets
  if (!Array.isArray(raw)) return []
  const out: ApprovalTicket[] = []
  for (const v of raw) {
    if (!v || typeof v !== 'object') continue
    const t = v as Partial<ApprovalTicket>
    if (typeof t.name !== 'string' || !t.name) continue
    if (typeof t.fingerprint !== 'string' || !t.fingerprint) continue
    if (typeof t.count !== 'number' || !Number.isFinite(t.count) || t.count < 1) continue
    out.push({
      sessionId: normSession(t.sessionId),
      name: t.name,
      fingerprint: t.fingerprint,
      count: Math.floor(t.count),
      at: typeof t.at === 'string' ? t.at : '',
    })
  }
  return out
}

export interface ApprovalTicketRequest {
  sessionId?: string | null
  name: string
  args: Record<string, unknown>
}

export class ApprovalTicketStore {
  constructor(private readonly filePath: string) {}

  private load(): ApprovalTicket[] {
    try {
      if (!existsSync(this.filePath)) return []
      return validateApprovalTickets(JSON.parse(readFileSync(this.filePath, 'utf-8')))
    } catch {
      return []
    }
  }

  private save(tickets: ApprovalTicket[]): void {
    try {
      const dir = path.dirname(this.filePath)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      // 与 budgetStore 同策略：带 pid+随机后缀临时文件 + rename（防并发写互相覆盖半截）
      const tmp = `${this.filePath}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 1, tickets }, null, 2), { mode: 0o600 })
      renameSync(tmp, this.filePath)
    } catch {
      /* 落盘失败忽略——核销侧读不到票会拒绝（fail-closed），不崩 IPC */
    }
  }

  /** 签发一张票据（同键已有未消费票据 → 计数 +1）。返回本次 args 指纹（调用方/测试可断言）。 */
  issue(req: ApprovalTicketRequest & { now?: string }): { fingerprint: string } {
    const sid = normSession(req.sessionId)
    const fingerprint = argsFingerprint(req.name, req.args ?? {})
    const tickets = this.load()
    const existing = tickets.find(
      (t) => t.sessionId === sid && t.name === req.name && t.fingerprint === fingerprint,
    )
    if (existing) existing.count += 1
    else
      tickets.push({
        sessionId: sid,
        name: req.name,
        fingerprint,
        count: 1,
        at: req.now ?? new Date().toISOString(),
      })
    while (tickets.length > MAX_APPROVAL_TICKETS) tickets.shift()
    this.save(tickets)
    return { fingerprint }
  }

  /** 核销：同 (sessionId, name, args 指纹) 存在未消费票据 → 计数 -1（到 0 移除）并返回 true。 */
  consume(req: ApprovalTicketRequest): boolean {
    const sid = normSession(req.sessionId)
    const fingerprint = argsFingerprint(req.name, req.args ?? {})
    const tickets = this.load()
    const i = tickets.findIndex(
      (t) => t.sessionId === sid && t.name === req.name && t.fingerprint === fingerprint,
    )
    if (i < 0) return false
    const t = tickets[i]!
    if (t.count > 1) t.count -= 1
    else tickets.splice(i, 1)
    this.save(tickets)
    return true
  }

  /** 未消费票据条目数（诊断/测试） */
  size(): number {
    return this.load().length
  }
}
