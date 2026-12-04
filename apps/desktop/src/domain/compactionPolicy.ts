// 对话压缩提示策略（2026-11-28 审计：收敛到 domain，main/renderer 共同导入）。
// 2026-12-04 ADR-022 F：原 24 条计数提示是虚假提示（真实触发线是 100 条，两者从不一致），
// 改为按 **token 计量**——提示「上下文已用约 X%」，与 token 预算触发线（窗口 60%）同一坐标系。
//
// 提示线（50%）早于触发线（60%）：用户先看到预警，下一次发送时若仍超线才真正压缩。
// 估算函数与触发判定同源（compactionPlan.estimateHistoryTokens / COMPACT_TRIGGER_RATIO）。
import { COMPACT_TRIGGER_RATIO, CONTEXT_WINDOW_TOKENS } from './compactionPlan.js'

/** 提示展示线：估算 ≥ 窗口的 50% 时展示温和提示（不触发真实压缩） */
export const COMPACT_HINT_RATIO = 0.5

export interface CompactHintInput {
  /** 当前请求视图的估算 token（压缩标记之后的视角：摘要 + 尾部） */
  estimatedTokens: number
  /** 模型上下文窗口（token）；未声明按 generic 128K */
  contextWindowTokens?: number
  /** 已压缩过（标记存在）——提示改为「早期对话已压缩为摘要」 */
  compacted?: boolean
}

/** 上下文用量提示文案（null = 不展示） */
export function compactHint(input: CompactHintInput): string | null {
  const window =
    input.contextWindowTokens && input.contextWindowTokens > 0
      ? input.contextWindowTokens
      : CONTEXT_WINDOW_TOKENS['generic-openai']
  const pct = Math.round((Math.max(0, input.estimatedTokens) / window) * 100)
  if (input.compacted) return `早期对话已压缩为摘要（请求上下文约 ${pct}%）`
  if (pct < Math.round(COMPACT_HINT_RATIO * 100)) return null
  return `上下文已用约 ${pct}%——达 ${Math.round(COMPACT_TRIGGER_RATIO * 100)}% 后自动把早期对话压成摘要（不丢关键信息）`
}
