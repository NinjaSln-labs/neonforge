import { describe, it, expect } from 'vitest'
import {
  EMPTY_PRICE_TABLE,
  createUsageEntry,
  summarizeUsage,
  evaluateBudget,
  cacheOutcome,
  isUsageUnknown,
  type PriceTable,
  type UsageEntry,
} from '../../src/domain/usageLedger'

const table: PriceTable = {
  version: 'test-v1',
  models: {
    'deepseek:deepseek-flash': {
      promptPerMillion: 1,
      completionPerMillion: 2,
      cacheHitPerMillion: 0.2,
    },
  },
}

function entry(partial: Partial<UsageEntry> = {}): UsageEntry {
  return {
    id: 'u1',
    at: '2026-11-14T00:00:00.000Z',
    provider: 'deepseek',
    model: 'deepseek-flash',
    promptTokens: 1_000_000,
    completionTokens: 500_000,
    reasoningTokens: 100_000,
    cacheHitTokens: null,
    cacheMissTokens: null,
    cost: 2,
    priceVersion: 'test-v1',
    cache: 'unknown',
    ...partial,
  }
}

describe('UsageLedger（BC-12）', () => {
  it('cacheOutcome：命中/未命中/未知可区分', () => {
    expect(cacheOutcome(10, 20)).toBe('hit')
    expect(cacheOutcome(0, 20)).toBe('miss')
    expect(cacheOutcome(null, null)).toBe('unknown')
  })

  it('createUsageEntry：已知价格按 token 计算成本并记录价格版本', () => {
    const e = createUsageEntry(
      {
        id: 'u1',
        at: '2026-11-14T00:00:00.000Z',
        provider: 'deepseek',
        model: 'deepseek-flash',
        promptTokens: 1_000_000,
        completionTokens: 500_000,
        reasoningTokens: 100_000,
        cacheHitTokens: 200_000,
        cacheMissTokens: 800_000,
      },
      table,
    )
    // prompt 非缓存 800k × 1 + 缓存 200k × 0.2 + completion 500k × 2 = 0.8 + 0.04 + 1 = 1.84
    expect(e.cost).toBeCloseTo(1.84, 6)
    expect(e.priceVersion).toBe('test-v1')
    expect(e.cache).toBe('hit')
  })

  it('createUsageEntry：未知模型不按 0 计算', () => {
    const e = createUsageEntry(
      {
        id: 'u2',
        at: '2026-11-14T00:00:00.000Z',
        provider: 'unknown',
        model: 'm',
        promptTokens: 10,
        completionTokens: 20,
        reasoningTokens: 0,
        cacheHitTokens: null,
        cacheMissTokens: null,
      },
      EMPTY_PRICE_TABLE,
    )
    expect(e.cost).toBeNull()
    expect(e.priceVersion).toBe(EMPTY_PRICE_TABLE.version)
  })

  it('summarizeUsage：聚合 token、成本与未知成本条目', () => {
    const s = summarizeUsage([
      entry({ id: 'a', cost: 2 }),
      entry({ id: 'b', cost: 1, promptTokens: 0, completionTokens: 0, reasoningTokens: 0 }),
      entry({ id: 'c', cost: null }),
    ])
    expect(s.entries).toBe(3)
    expect(s.promptTokens).toBe(2_000_000)
    expect(s.completionTokens).toBe(1_000_000)
    expect(s.cost).toBe(3)
    expect(s.unknownCostEntries).toBe(1)
  })

  it('evaluateBudget：无预算不限制；达到阈值标记 reached', () => {
    const s = summarizeUsage([entry()])
    expect(evaluateBudget(s, null)).toEqual({ limit: null, spent: 2, reached: false })
    const b = evaluateBudget(s, 1)
    expect(b.reached).toBe(true)
    expect(b.limit).toBe(1)
  })

  // 2026-11-29 审计修复（I19）：Provider 未返回 usage 时落「计量未知」条目——
  // 该条目必须计入 entries 但**不参与** token 汇总，否则「未知」会被当成真实 0 稀释统计。
  it('usageUnknown 条目：计数但不参与 token 汇总', () => {
    const s = summarizeUsage([
      entry({ id: 'a', cost: null }),
      entry({
        id: 'u1',
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        usageUnknown: true,
      }),
    ])
    expect(s.entries).toBe(2)
    expect(s.usageUnknownEntries).toBe(1)
    // 只有第一条已知条目的 token 进入汇总
    expect(s.promptTokens).toBe(1_000_000)
    // 2026-11-30 全量审计 P1-7：reasoning 是 completion 的**子集**（两家 Provider 的计费口径
    // 都是如此），totalTokens 不得再加一次——原实现 1M+500K+100K=1.6M 把推理 token 数了两遍。
    expect(s.completionTokens).toBe(500_000)
    expect(s.reasoningTokens).toBe(100_000) // 单独维度仍保留（UI 展示「推理 N」）
    expect(s.totalTokens).toBe(1_500_000)
  })

  it('全未知：token 汇总为 0 但 usageUnknownEntries 如实计数（UI 据此显示「计量未知」）', () => {
    const s = summarizeUsage([
      entry({
        id: 'u1',
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        usageUnknown: true,
      }),
    ])
    expect(s.entries).toBe(1)
    expect(s.usageUnknownEntries).toBe(1)
    expect(s.totalTokens).toBe(0)
  })
})

// ============================================================================
// 2026-11-30 全量审计 P1-7：usageUnknown 判定不得因 reasoning 缺失而误杀
//
// reasoning 来自 completion_tokens_details.reasoning_tokens——DeepSeek 专有，
// 且 thinking=none 的辅助请求不返回。原判定把它也算进「未知」条件，于是
// 真实返回了 prompt/completion 的响应被整条标 unknown 并从汇总剔除。
// 本机实测：OpenAI-compatible 无 details、thinking=none 两种常见形态都命中。
// ============================================================================
describe('isUsageUnknown（P1-7）', () => {
  it('整个 usage 缺失 → unknown', () => {
    expect(isUsageUnknown(null)).toBe(true)
  })

  it('prompt 或 completion 缺失 → unknown（计费主轴）', () => {
    expect(isUsageUnknown({ promptTokens: null, completionTokens: 10 })).toBe(true)
    expect(isUsageUnknown({ promptTokens: 10, completionTokens: null })).toBe(true)
  })

  it('prompt/completion 齐全 → 已知（即使 reasoning 缺失）', () => {
    // 这是 OpenAI-compatible / thinking=none 的真实形态
    expect(isUsageUnknown({ promptTokens: 1200, completionTokens: 340 })).toBe(false)
    expect(isUsageUnknown({ promptTokens: 0, completionTokens: 0 })).toBe(false)
  })
})
