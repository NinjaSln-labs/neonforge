// 2026-12-04 ADR-022：压缩策略重构的领域层测试。
// 覆盖：token 估算（中/英/混排）、token 预算触发、压缩输入裁剪、回合边界保留。
import { describe, it, expect } from 'vitest'
import {
  CONTEXT_WINDOW_TOKENS,
  COMPACT_TRIGGER_RATIO,
  COMPACT_KEEP_RATIO,
  COMPACT_HARD_MSG_LIMIT,
  estimateTextTokens,
  estimateHistoryTokens,
  shouldCompactHistory,
  scrubForCompaction,
  planCompaction,
  decideCompaction,
} from '../../src/domain/compactionPlan'

// ── 1. token 估算 ──────────────────────────────────────────────────────

describe('estimateTextTokens（CJK 1/字、ASCII 1/4 字符）', () => {
  it('中文 1 token/字', () => {
    expect(estimateTextTokens('中文测试')).toBe(4)
    expect(estimateTextTokens('这是一个较长的中文句子，包含标点。')).toBeGreaterThan(15)
  })

  it('英文 4 字符/token', () => {
    expect(estimateTextTokens('abcd')).toBe(1)
    expect(estimateTextTokens('abcdefgh')).toBe(2)
    expect(estimateTextTokens('')).toBe(0)
    expect(estimateTextTokens(null)).toBe(0)
  })

  it('中英混排相加', () => {
    // 2 汉字 + 8 英文 = 2 + 2 = 4
    expect(estimateTextTokens('中文abcdefgh')).toBe(4)
  })

  it('JSON/代码与英文同尺度（ASCII 段）', () => {
    expect(estimateTextTokens('{"ok":true}')).toBeGreaterThan(0)
    expect(estimateTextTokens('{"ok":true}')).toBeLessThan(10)
  })
})

describe('estimateHistoryTokens', () => {
  const mk = (n: number, content: string) =>
    Array.from({ length: n }, () => ({ role: 'user', content }))

  it('每条消息有固定开销', () => {
    // 空内容 3 条 > 0（每条 4 token 结构开销）
    expect(estimateHistoryTokens(mk(3, ''))).toBe(12)
  })

  it('工具调用参数计入', () => {
    const plain = [{ role: 'assistant', content: 'x', tool_calls: undefined }]
    const withCalls = [
      {
        role: 'assistant',
        content: 'x',
        tool_calls: [
          {
            id: 'h0',
            type: 'function',
            function: { name: 'write', arguments: '{"path":"a.ts","content":"..."}' },
          },
        ],
      },
    ]
    expect(estimateHistoryTokens(withCalls)).toBeGreaterThan(estimateHistoryTokens(plain))
  })
})

// ── 2. token 预算触发 ─────────────────────────────────────────────────

describe('shouldCompactHistory（token 预算制——条数退位）', () => {
  it('千条小消息（1M 窗口）不再因条数触发', () => {
    // 600 条各 10 字的小消息 ≈ 600 × （4+10）= 8400 token——远低于 1M×0.6
    const small = Array.from({ length: 600 }, () => ({ role: 'user', content: '短消息十个字' }))
    const v = shouldCompactHistory({
      history: small,
      contextWindowTokens: CONTEXT_WINDOW_TOKENS['deepseek-v4'],
    })
    expect(v.shouldCompact).toBe(false)
    expect(v.reason).toBe('ok')
  })

  it('百条大消息（超 60% 窗口）触发——主导因素是 token 不是条数', () => {
    // 100 条 × 3000 汉字 ≈ 300K token > 1M×0.6？否——再放大到每条 7000 字 ≈ 700K
    const big = Array.from({ length: 100 }, () => ({ role: 'user', content: '字'.repeat(7000) }))
    const v = shouldCompactHistory({
      history: big,
      contextWindowTokens: CONTEXT_WINDOW_TOKENS['deepseek-v4'],
    })
    expect(v.shouldCompact).toBe(true)
    expect(v.reason).toBe('tokens')
    expect(v.estimatedTokens).toBeGreaterThanOrEqual(v.triggerTokens)
  })

  it('128K 窗口在 76.8K token 触发', () => {
    const history = Array.from({ length: 20 }, () => ({ role: 'user', content: '字'.repeat(4000) }))
    const v = shouldCompactHistory({ history, contextWindowTokens: 128_000 })
    expect(v.triggerTokens).toBe(Math.floor(128_000 * COMPACT_TRIGGER_RATIO))
    expect(v.shouldCompact).toBe(true)
  })

  it('真实 promptTokens 校准与估算取大', () => {
    const tiny = [{ role: 'user', content: 'hi' }]
    const vLow = shouldCompactHistory({
      history: tiny,
      contextWindowTokens: 128_000,
      lastPromptTokens: 1000,
    })
    expect(vLow.shouldCompact).toBe(false)
    const vHigh = shouldCompactHistory({
      history: tiny,
      contextWindowTokens: 128_000,
      lastPromptTokens: 100_000,
    })
    expect(vHigh.shouldCompact).toBe(true)
  })

  it('防呆条数上限仍在（异常长数组不把请求撑爆）', () => {
    const many = Array.from({ length: COMPACT_HARD_MSG_LIMIT + 1 }, () => ({
      role: 'user',
      content: 'x',
    }))
    const v = shouldCompactHistory({
      history: many,
      contextWindowTokens: CONTEXT_WINDOW_TOKENS['deepseek-v4'],
    })
    expect(v.shouldCompact).toBe(true)
    expect(v.reason).toBe('hard-limit')
  })
})

// ── 3. 压缩输入裁剪 ─────────────────────────────────────────────────

describe('scrubForCompaction（无用信息不参与压缩）', () => {
  it('read 的完整文件内容被压成一句', () => {
    const fileBody = 'export function add(a, b) {\n  return a + b\n}\n'.repeat(200)
    const r = scrubForCompaction([
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'h0', function: { name: 'read', arguments: '{"path":"src/a.ts"}' } }],
      },
      { role: 'tool', tool_call_id: 'h0', content: fileBody },
    ])
    const text = r.items.map((i) => i.content ?? '').join('\n')
    // 文件全文（重复 200 次）不得进摘要输入——只留首行摘要
    expect(text.match(/return a \+ b/g) ?? []).toHaveLength(0)
    expect(text).toContain('read 结果')
    expect(text).toContain('8999 字')
    // 体积显著缩小
    expect(r.scrubbedChars).toBeLessThan(r.originalChars / 4)
  })

  it('能力检测 JSON 只留结论', () => {
    const json = JSON.stringify({ ok: false, missing: ['node', 'npm'], caps: [] })
    const r = scrubForCompaction([
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'h0', function: { name: 'check-capability', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'h0', content: json },
    ])
    const text = r.items.map((i) => i.content ?? '').join('\n')
    expect(text).toContain('能力缺失：node、npm')
    expect(text).not.toContain('caps')
  })

  it('重复失败重试只留最后一次错误首行', () => {
    const err = 'Error: Cannot find module ./x\n    at Module._resolveFilename (...)\n'.repeat(5)
    const r = scrubForCompaction([
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'h0', function: { name: 'bash', arguments: '{"command":"node x.js"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'h0', content: err },
    ])
    const text = r.items.map((i) => i.content ?? '').join('\n')
    expect(text).toContain('Cannot find module ./x')
    expect(text.length).toBeLessThan(err.length / 3)
  })

  it('决策点工具参数完整保留（propose_plan 的文件清单不丢）', () => {
    const args = JSON.stringify({
      summary: '拆分模块',
      files: [
        { path: 'src/a.ts', reason: '入口' },
        { path: 'src/b.ts', reason: '工具' },
      ],
    })
    const r = scrubForCompaction([
      {
        role: 'assistant',
        content: '我的方案如下。',
        tool_calls: [{ id: 'h0', function: { name: 'propose_plan', arguments: args } }],
      },
    ])
    const text = r.items.map((i) => i.content ?? '').join('\n')
    expect(text).toContain('propose_plan')
    expect(text).toContain('拆分模块')
    expect(text).toContain('src/a.ts')
  })

  it('write/edit 保留路径与改动摘要（不保留文件全文）', () => {
    const args = JSON.stringify({ path: 'src/a.ts', content: 'x'.repeat(5000) })
    const r = scrubForCompaction([
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'h0', function: { name: 'write', arguments: args } }],
      },
    ])
    const text = r.items.map((i) => i.content ?? '').join('\n')
    expect(text).toContain('src/a.ts')
    expect(text.length).toBeLessThan(300) // 文件全文 5000 字不进摘要输入
  })

  it('用户消息完整保留', () => {
    const long = '我需要的界面是：'.padEnd(50, '很') + '（很长的澄清回答）'
    const r = scrubForCompaction([{ role: 'user', content: long }])
    expect(r.items[0]?.content).toBe(long)
  })
})

// ── 4. 回合边界保留 ─────────────────────────────────────────────────

describe('planCompaction（尾部按预算 + 回合边界）', () => {
  const turn = (i: number) => [
    { role: 'user', content: `用户消息 ${i}` },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: `c${i}`, function: { name: 'write', arguments: '{"path":"a.ts"}' } }],
    },
    { role: 'tool', tool_call_id: `c${i}`, content: `结果 ${i}` },
  ]

  it('kept 打头必是非 tool 消息（工具组完整——不会孤立 tool_call_id）', () => {
    const history = [...turn(0), ...turn(1), ...turn(2), ...turn(3)]
    const plan = planCompaction(history, 30) // 预算很小 → 保留少
    expect(plan).not.toBeNull()
    if (!plan) return
    expect(plan.kept[0]?.role).not.toBe('tool')
    // kept 不出现「无前置 tool_calls 的 tool 消息」
    const firstTool = plan.kept.findIndex((m) => m.role === 'tool')
    if (firstTool >= 0) expect(plan.kept.slice(0, firstTool).some((m) => m.tool_calls)).toBe(true)
  })

  it('2026-12-04 真实长任务形态：单 user + 长工具链可在链中间切（不再永远 null）', () => {
    // 真实长任务 = 一条用户指令 + 几十轮工具链，链中间没有 user 消息。
    // 旧实现对 user 边界——只能回退到 index 0 → 恒 null（真实长任务反而压不了）。
    const chain: Array<{
      role: string
      content: string | null
      tool_calls?: unknown[]
      tool_call_id?: string
    }> = [{ role: 'user', content: '做这个任务' }]
    for (let i = 0; i < 40; i++) {
      chain.push({
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: `c${i}`, function: { name: 'read', arguments: `{"path":"f${i}.txt"}` } },
        ],
      })
      chain.push({ role: 'tool', tool_call_id: `c${i}`, content: '字'.repeat(16000) })
    }
    const plan = planCompaction(chain, 250_000)
    expect(plan).not.toBeNull()
    if (!plan) return
    expect(plan.kept.length).toBeGreaterThan(0)
    expect(plan.toSummarize.length).toBeGreaterThan(0)
    expect(plan.kept[0]?.role).not.toBe('tool')
    // 工具组完整：kept 内的 tool 消息都有前置 tool_calls
    const firstTool = plan.kept.findIndex((m) => m.role === 'tool')
    expect(firstTool).toBeGreaterThan(0)
    expect(plan.kept[firstTool - 1]?.tool_calls).toBeTruthy()
  })

  it('预算足够大 → 整段保留 → 不压缩（null）', () => {
    const history = [...turn(0), ...turn(1)]
    expect(planCompaction(history, 1_000_000)).toBeNull()
  })

  it('压缩前半段非空（toSummarize 有内容）', () => {
    const history = [...turn(0), ...turn(1), ...turn(2), ...turn(3), ...turn(4)]
    const plan = planCompaction(history, 20)
    expect(plan).not.toBeNull()
    if (!plan) return
    expect(plan.toSummarize.length).toBeGreaterThan(0)
    expect(plan.kept.length).toBeGreaterThan(0)
    expect(plan.toSummarize.length + plan.kept.length).toBe(history.length)
  })
})

describe('decideCompaction（触发 + 计划一条龙）', () => {
  it('未达阈值 → plan 为 null', () => {
    const history = [{ role: 'user', content: 'hi' }]
    const d = decideCompaction({ history, contextWindowTokens: 1_000_000 })
    expect(d.verdict.shouldCompact).toBe(false)
    expect(d.plan).toBeNull()
  })

  it('达阈值且可切 → plan 存在、kept 打头是 user', () => {
    const history = Array.from({ length: 40 }, (_, i) =>
      i % 2 === 0
        ? { role: 'user', content: '字'.repeat(2000) }
        : { role: 'assistant', content: '字'.repeat(2000) },
    )
    const d = decideCompaction({ history, contextWindowTokens: 128_000 })
    expect(d.verdict.shouldCompact).toBe(true)
    expect(d.plan).not.toBeNull()
    if (d.plan) {
      expect(d.plan.kept[0]?.role).toBe('user')
      expect(d.plan.cutIndex).toBeGreaterThan(0)
    }
  })

  it('保留预算是窗口的 25%', () => {
    // 128K × 0.25 = 32K 保留预算
    expect(Math.floor(128_000 * COMPACT_KEEP_RATIO)).toBe(32_000)
  })
})
