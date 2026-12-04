// CompactionService（ticket 11；2026-12-04 ADR-022 重写）：main 侧 IO 编排的语义测试。
// 触发判定/估算/裁剪/计划在 domain 层（compactionPlan.test.ts 覆盖得更细）；这里只锁 main 的契约：
//   - shouldCompact 为 token 预算制（条数不再触发）；
//   - compact 用 planCompaction（回合边界保留）+ scrubForCompaction（摘要输入裁剪）；
//   - 失败路径降级不抛。
import { describe, it, expect } from 'vitest'
import { compaction, estimateTokens } from '../../src/main/compact'
import { COMPACT_HINT_RATIO, compactHint } from '../../src/domain/compactionPolicy'
import { CONTEXT_WINDOW_TOKENS, COMPACT_HARD_MSG_LIMIT } from '../../src/domain/compactionPlan'

describe('compactHint（2026-12-04 ADR-022 F：token 百分比，替代 24 条计数提示）', () => {
  const window = CONTEXT_WINDOW_TOKENS['generic-openai']

  it('用量低于提示线 → 不提示', () => {
    expect(
      compactHint({
        estimatedTokens: window * (COMPACT_HINT_RATIO - 0.1),
        contextWindowTokens: window,
      }),
    ).toBeNull()
  })

  it('超提示线 → 展示百分比（与触发线同一坐标系）', () => {
    const note = compactHint({
      estimatedTokens: Math.round(window * 0.55),
      contextWindowTokens: window,
    })
    expect(note).toContain('55%')
    expect(note).toContain('60%')
  })

  it('已压缩 → 提示改述为「已压缩为摘要」', () => {
    const note = compactHint({
      estimatedTokens: 1000,
      contextWindowTokens: window,
      compacted: true,
    })
    expect(note).toContain('已压缩为摘要')
  })

  it('未声明窗口 → 按 generic 128K', () => {
    expect(compactHint({ estimatedTokens: 10 })).toBeNull()
    expect(compactHint({ estimatedTokens: 80_000 })).toContain('63%')
  })
})

describe('CompactionService（main 侧编排——token 预算制）', () => {
  const hist = (n: number, charPerMsg = 1): Array<{ role: string; content: string | null }> =>
    Array.from({ length: n }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: charPerMsg > 1 ? '字'.repeat(charPerMsg) : `消息 ${i}`,
    }))

  it('shouldCompact：600 条小消息（1M 窗口）不因条数触发（旧 >100 规则已废除）', () => {
    const small = Array.from({ length: 600 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `消息 ${i}`,
    }))
    expect(compaction.shouldCompact(small, CONTEXT_WINDOW_TOKENS['deepseek-v4'])).toBe(false)
  })

  it('shouldCompact：token 超 60% 窗口触发（128K → 76.8K）', () => {
    expect(compaction.shouldCompact(hist(10, 4000))).toBe(false) // 40K < 76.8K
    expect(compaction.shouldCompact(hist(20, 4000))).toBe(true) // 80K > 76.8K
    expect(compaction.shouldCompact(hist(10, 8000))).toBe(true) // 80K > 76.8K
  })

  it('shouldCompact：防呆条数上限仍在（异常长数组）', () => {
    const many = Array.from({ length: COMPACT_HARD_MSG_LIMIT + 1 }, () => ({
      role: 'user',
      content: 'x',
    }))
    expect(compaction.shouldCompact(many, CONTEXT_WINDOW_TOKENS['deepseek-v4'])).toBe(true)
  })

  it('estimateTokens 仍可用（兼容导出——委托 domain 估算）', () => {
    expect(estimateTokens(hist(10, 4000))).toBeGreaterThan(30_000)
  })

  it('compact：历史不足一个可压回合 → 拒绝', async () => {
    const r = await compaction.compact('key', async () => ({ ok: true, summary: 's' }), hist(2))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('无需压缩')
  })

  it('compact：成功 → kept 按回合边界保留（打头是 user，含 summary/裁剪统计）', async () => {
    // 10 轮工具链：每轮 user → assistant(tool_calls) → tool（read 返回 4000 字文件内容）
    // 原始字符量 ≈ 工具结果 4000/轮；裁剪后工具结果只剩一句 → scrubbedChars 明显更小
    const history: Array<{
      role: string
      content: string | null
      tool_calls?: unknown[]
      tool_call_id?: string
    }> = []
    for (let i = 0; i < 10; i++) {
      history.push({ role: 'user', content: `第 ${i} 轮` })
      history.push({
        role: 'assistant',
        content: '',
        tool_calls: [{ id: `c${i}`, function: { name: 'read', arguments: '{"path":"a.ts"}' } }],
      })
      history.push({ role: 'tool', tool_call_id: `c${i}`, content: '文件正文'.repeat(1000) })
    }
    const r = await compaction.compact(
      'key',
      async () => ({ ok: true, summary: '对话摘要：解决了 X' }),
      history,
    )
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.summary).toContain('对话摘要')
      expect(r.kept.length).toBeGreaterThan(0)
      expect(r.kept.length).toBeLessThan(history.length)
      // 2026-12-04 修正：切点对齐「非 tool 消息」——kept 打头可以是 assistant(tool_calls)
      //（长工具链中间切），关键是工具组完整（不会出现无前置 tool_calls 的 tool 消息）
      expect(r.kept[0]?.role).not.toBe('tool')
      const firstTool = r.kept.findIndex((m) => m.role === 'tool')
      if (firstTool >= 0) expect(r.kept[firstTool - 1]?.tool_calls).toBeTruthy()
      expect(r.scrubbedChars).toBeGreaterThan(0)
      expect(r.originalChars).toBeGreaterThan(r.scrubbedChars)
    }
  })

  it('compact：保留 reasoning_content（ADR-007——DeepSeek V4 多轮 thinking 回放必须带）', async () => {
    const withReasoning = Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: '字'.repeat(4000),
      ...(i % 2 === 1 ? { reasoning_content: `思考 ${i}` } : {}),
    }))
    const r = await compaction.compact(
      'key',
      async () => ({ ok: true, summary: 's' }),
      withReasoning,
    )
    expect(r.ok).toBe(true)
    if (r.ok) {
      const keptAssistant = r.kept.filter((m) => m.role === 'assistant')
      expect(keptAssistant.length).toBeGreaterThan(0)
      expect(keptAssistant[0].reasoning_content).toBeTruthy()
    }
  })

  it('compact：summarize 失败 → 透传错误（降级不阻塞）', async () => {
    const r = await compaction.compact(
      'key',
      async () => ({ ok: false, error: 'network' }),
      hist(20, 4000),
    )
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toBe('network')
  })
})
