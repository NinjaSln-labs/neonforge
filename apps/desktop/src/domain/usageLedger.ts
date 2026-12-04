// BC-12 用量与成本（目标态实现）：纯领域逻辑——计量、成本、汇总、预算。
// 关键不变量（I19）：
// - 只接受 Provider 真实 usage；缺失字段记 unknown，不以字符数伪装。
// - 条目不可变；成本未知时 cost=null，不按 0 计算。
// - 台账条目不包含 prompt 内容/密钥（本模块只接收计量字段）。
// 价格表默认空：价格是易变的外部事实，未配置时诚实返回 unknown，而不是编造单价。

export type CacheOutcome = 'hit' | 'miss' | 'unknown'

export interface PriceRule {
  promptPerMillion: number
  completionPerMillion: number
  /** 缓存命中的 prompt token 单价（缺省沿用 promptPerMillion） */
  cacheHitPerMillion?: number
}

export interface PriceTable {
  version: string
  /** key = `${provider}:${model}`（lowercase） */
  models: Record<string, PriceRule>
}

export const EMPTY_PRICE_TABLE: PriceTable = { version: 'unconfigured-v1', models: {} }

/**
 * 2026-11-30 全量审计 P1-7：判定「本次调用的计量是否未知」。
 *
 * 原实现（ipc.ts）把 `reasoningTokens === null` 也算作未知。但 reasoning 是
 * `completion_tokens_details.reasoning_tokens`——**DeepSeek 专有**字段，且 preview/summarize
 * 等辅助请求强制 `thinking=none` 时也不返回。于是真实返回了 prompt/completion 的响应
 * 被整条标成「计量未知」并从汇总剔除：本机实测「OpenAI-compatible 无 details」与
 * 「thinking=none」两种最常见的形态都命中（UI 还谎报「Provider 未返回 usage」）。
 *
 * 正确的判定：只有**整个 usage 缺失**，或 prompt/completion 这两个计费主轴缺失，才算未知。
 * reasoning 缺失是「无该维度」，按 0 处理但不影响其它维度的真实性。
 */
export function isUsageUnknown(
  u: {
    promptTokens: number | null
    completionTokens: number | null
  } | null,
): boolean {
  return u === null || u.promptTokens === null || u.completionTokens === null
}

export interface UsageInput {
  id: string
  at: string
  provider: string
  model: string
  promptTokens: number
  completionTokens: number
  reasoningTokens: number
  cacheHitTokens: number | null
  cacheMissTokens: number | null
  sessionId?: string
  taskId?: string
  /** 2026-12-04 ADR-022 A：真实用量校准来源——main 侧从本台账反查最近一次主流请求的
   * **真实 promptTokens**（`UsageStore.lastMainPromptTokens`，无需 renderer 参与）。
   * `aux`（压缩摘要等辅助请求）不计入校准：它压缩的是历史副本，其 prompt 量不代表主流请求的上下文占用。 */
  kind?: 'main' | 'aux'
  /** 2026-11-29 审计修复（I19）：Provider 未返回可用 usage 时置 true。
   * 此时 token 数字段是 0 占位、**不参与汇总**——「未知」不得伪装成「真实 0」。 */
  usageUnknown?: boolean
}

export interface UsageEntry extends UsageInput {
  cache: CacheOutcome
  /** null = 价格未知（不得当作 0） */
  cost: number | null
  priceVersion: string
}

export interface UsageSummary {
  entries: number
  promptTokens: number
  completionTokens: number
  reasoningTokens: number
  totalTokens: number
  /** 已知成本之和；未知成本条目不计入 */
  cost: number
  unknownCostEntries: number
  /** 2026-11-29 审计修复：计量未知（Provider 未返回 usage）的条目数——与未知**成本**分开计 */
  usageUnknownEntries: number
  /** 0-1；无缓存信息时为 null */
  cacheHitRate: number | null
}

export interface BudgetState {
  limit: number | null
  spent: number
  reached: boolean
}

export function cacheOutcome(hitTokens: number | null, missTokens: number | null): CacheOutcome {
  if (hitTokens === null && missTokens === null) return 'unknown'
  if ((hitTokens ?? 0) > 0) return 'hit'
  if ((missTokens ?? 0) > 0) return 'miss'
  return 'unknown'
}

function priceKey(provider: string, model: string): string {
  return `${provider}:${model}`.toLowerCase()
}

function computeCost(input: UsageInput, table: PriceTable): number | null {
  const rule = table.models[priceKey(input.provider, input.model)]
  if (!rule) return null
  const hit = Math.max(0, input.cacheHitTokens ?? 0)
  const promptUncached = Math.max(0, input.promptTokens - hit)
  const promptRate = rule.promptPerMillion / 1_000_000
  const cacheRate = (rule.cacheHitPerMillion ?? rule.promptPerMillion) / 1_000_000
  const completionRate = rule.completionPerMillion / 1_000_000
  return (
    promptUncached * promptRate +
    hit * cacheRate +
    Math.max(0, input.completionTokens) * completionRate
  )
}

export function createUsageEntry(
  input: UsageInput,
  table: PriceTable = EMPTY_PRICE_TABLE,
): UsageEntry {
  return {
    ...input,
    promptTokens: Math.max(0, Math.floor(input.promptTokens)),
    completionTokens: Math.max(0, Math.floor(input.completionTokens)),
    reasoningTokens: Math.max(0, Math.floor(input.reasoningTokens)),
    cache: cacheOutcome(input.cacheHitTokens, input.cacheMissTokens),
    cost: computeCost(input, table),
    priceVersion: table.version,
  }
}

export function summarizeUsage(entries: readonly UsageEntry[]): UsageSummary {
  let promptTokens = 0
  let completionTokens = 0
  let reasoningTokens = 0
  let cost = 0
  let unknownCostEntries = 0
  let usageUnknownEntries = 0
  let cacheKnown = 0
  let cacheHits = 0
  for (const e of entries) {
    // 计量未知的条目不计入 token 汇总（否则「未知」会被当成真实 0 稀释统计）
    if (e.usageUnknown) {
      usageUnknownEntries++
    } else {
      promptTokens += e.promptTokens
      completionTokens += e.completionTokens
      reasoningTokens += e.reasoningTokens
    }
    if (e.cost === null) unknownCostEntries++
    else cost += e.cost
    if (e.cache !== 'unknown') {
      cacheKnown++
      if (e.cache === 'hit') cacheHits++
    }
  }
  return {
    entries: entries.length,
    promptTokens,
    completionTokens,
    reasoningTokens,
    // 2026-11-30 全量审计 P1-7：reasoning 是 completion 的**子集**（Provider 计费口径），
    // totalTokens 不得再加一次——原实现把推理 token 数了两遍。
    // reasoningTokens 仍单独返回（UI 展示「推理 N」），只是不参与总量。
    totalTokens: promptTokens + completionTokens,
    cost,
    unknownCostEntries,
    usageUnknownEntries,
    cacheHitRate: cacheKnown === 0 ? null : cacheHits / cacheKnown,
  }
}

export function evaluateBudget(
  summary: UsageSummary,
  limit: number | null | undefined,
): BudgetState {
  if (limit === null || limit === undefined || limit < 0) {
    return { limit: null, spent: summary.cost, reached: false }
  }
  return { limit, spent: summary.cost, reached: summary.cost >= limit }
}
