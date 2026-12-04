// Compaction（ticket 11；2026-12-04 ADR-022 重构）：对话历史压缩策略——超长历史 → 摘要
// 边界：Compaction=压缩策略与触发 + 保留尾部；真实摘要经 Gateway.summarize（thinking=none 压缩请求）
//
// 2026-12-04 重构要点（ADR-022）：
//   - 触发从「条数 >100 / 字符 >200K」改为 **token 预算制**（估算 ≥ 窗口 60%），条数只留 800 防呆上限；
//   - 保留尾部按 **窗口 25% 预算 + user 回合边界**切（不会孤立 tool_call_id → 不再有 400 隐患）；
//   - 摘要输入先经 `scrubForCompaction` 裁剪（read 全文/能力 JSON/排查流水不进摘要请求）。
//   纯策略函数在 domain/compactionPlan.ts（renderer 共用、L1 可测）；本文件只做 IO 编排。

import type { GatewayUsage } from './gateway.js'
import {
  CONTEXT_WINDOW_TOKENS,
  COMPACT_KEEP_RATIO,
  estimateHistoryTokens,
  planCompaction,
  scrubForCompaction,
  shouldCompactHistory,
} from '../domain/compactionPlan.js'

export interface CompactionService {
  /** 触发判定（ADR-022：token 预算制；contextWindowTokens 未传按 generic 128K） */
  shouldCompact(history: CompactHistoryItem[], contextWindowTokens?: number): boolean
  /** 执行压缩：返回 { summary, kept }——计划由 planCompaction 给出（回合边界保留） */
  compact(
    apiKey: string,
    summarize: (
      k: string,
      h: CompactHistoryItem[],
    ) => Promise<
      { ok: true; summary: string; usage?: GatewayUsage | null } | { ok: false; error: string }
    >,
    history: CompactHistoryItem[],
    opts?: { contextWindowTokens?: number; lastPromptTokens?: number | null },
  ): Promise<
    | {
        ok: true
        summary: string
        kept: CompactHistoryItem[]
        usage?: GatewayUsage | null
        /** 摘要输入裁剪前后字符数（诊断/时间线用） */
        scrubbedChars: number
        originalChars: number
      }
    | { ok: false; error: string }
  >
}

// 2026-08-21 ADR-007/provider 兼容：history 消息类型带可选 reasoning_content——DeepSeek V4 多轮 thinking
// 回放必须带（07 §2 / pi #3636）；compact 的 slice 引用保留完整字段，类型层面同步声明
export interface CompactHistoryItem {
  role: string
  content: string | null
  reasoning_content?: string
  tool_calls?: unknown[]
  tool_call_id?: string
}

// 字符估算 tokens（中文为主约 1 token/字——近似触发，非精确计量）。
// ADR-022：实现移到 domain/compactionPlan.estimateTextTokens；这里保留导出形式兼容旧引用。
export function estimateTokens(history: CompactHistoryItem[]): number {
  return estimateHistoryTokens(history)
}

export const compaction: CompactionService = {
  shouldCompact(history, contextWindowTokens) {
    return shouldCompactHistory({ history, contextWindowTokens }).shouldCompact
  },

  async compact(apiKey, summarize, history, opts) {
    const window = opts?.contextWindowTokens ?? CONTEXT_WINDOW_TOKENS['generic-openai']
    const plan = planCompaction(history, Math.floor(window * COMPACT_KEEP_RATIO))
    if (!plan) return { ok: false, error: '历史不足一个可压回合——无需压缩' }
    // ADR-022 B：摘要输入先裁剪（read 全文/能力 JSON/排查流水不进摘要请求）
    const { items: scrubbed, scrubbedChars, originalChars } = scrubForGateway(plan.toSummarize)
    const res = await summarize(apiKey, scrubbed)
    if (!res.ok) return res
    return {
      ok: true,
      summary: res.summary,
      kept: plan.kept,
      usage: res.usage,
      scrubbedChars,
      originalChars,
    }
  },
}

/** 走 domain 裁剪后再转成 summarize 需要的形态（reasoning 不进摘要请求） */
function scrubForGateway(items: CompactHistoryItem[]): {
  items: CompactHistoryItem[]
  scrubbedChars: number
  originalChars: number
} {
  const r = scrubForCompaction(
    items as ReadonlyArray<{
      role: string
      content: string | null
      tool_calls?: ReadonlyArray<{ id?: string; function?: { name?: string; arguments?: string } }>
      tool_call_id?: string
    }>,
  )
  return {
    items: r.items.map((i) => ({ role: i.role, content: i.content })),
    scrubbedChars: r.scrubbedChars,
    originalChars: r.originalChars,
  }
}
