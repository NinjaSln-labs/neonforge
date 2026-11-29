import { describe, it, expect } from 'vitest'
import { normalizeGatewayUsage } from '../../src/main/gateway'

describe('Gateway usage 归一（BC-12）', () => {
  it('标准 usage + DeepSeek 缓存字段', () => {
    const u = normalizeGatewayUsage(
      {
        prompt_tokens: 100,
        completion_tokens: 50,
        completion_tokens_details: { reasoning_tokens: 8 },
        prompt_cache_hit_tokens: 30,
        prompt_cache_miss_tokens: 70,
      },
      'deepseek',
      'deepseek-flash',
    )
    expect(u).toMatchObject({
      providerId: 'deepseek',
      model: 'deepseek-flash',
      promptTokens: 100,
      completionTokens: 50,
      reasoningTokens: 8,
      cacheHitTokens: 30,
      cacheMissTokens: 70,
    })
  })

  it('OpenAI prompt_tokens_details.cached_tokens 作为缓存命中', () => {
    const u = normalizeGatewayUsage(
      { prompt_tokens: 20, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 12 } },
      'opencode-zen',
      'm',
    )
    expect(u?.cacheHitTokens).toBe(12)
    expect(u?.cacheMissTokens).toBeNull()
  })

  // 2026-11-29 审计修复（I19「不用估算伪装精确」）：语义由「缺字段补 0」改为「缺字段 = null」。
  // 旧契约把 `{usage:{}}` 归一成 promptTokens: 0，与「Provider 真的报了 0 token」无法区分——
  // 下游汇总会把「未知」当真实 0 平均掉。现在 null 表示未知，由 ipc 侧落 usageUnknown 条目。
  it('整个 usage 缺失 → null（调用方据此记「计量未知」）', () => {
    expect(normalizeGatewayUsage(null, 'deepseek', 'm')).toBeNull()
    expect(normalizeGatewayUsage(undefined as never, 'deepseek', 'm')).toBeNull()
  })

  it('usage 载荷存在但字段缺失 → 该字段 null（≠ 真实 0）', () => {
    expect(normalizeGatewayUsage({}, 'deepseek', 'm')).toMatchObject({
      promptTokens: null,
      completionTokens: null,
      reasoningTokens: null,
      cacheHitTokens: null,
    })
  })

  it('真实 0 仍返回 0（与未知可区分）', () => {
    const u = normalizeGatewayUsage(
      {
        prompt_tokens: 0,
        completion_tokens: 0,
        completion_tokens_details: { reasoning_tokens: 0 },
      },
      'deepseek',
      'm',
    )
    expect(u?.promptTokens).toBe(0)
    expect(u?.completionTokens).toBe(0)
    expect(u?.reasoningTokens).toBe(0)
  })

  it('畸形 token 值按未知（null），不影响同载荷其他合法字段', () => {
    const u = normalizeGatewayUsage(
      { prompt_tokens: 'bad', completion_tokens: 10 },
      'deepseek',
      'm',
    )
    expect(u?.promptTokens).toBeNull()
    expect(u?.completionTokens).toBe(10)
  })
})
