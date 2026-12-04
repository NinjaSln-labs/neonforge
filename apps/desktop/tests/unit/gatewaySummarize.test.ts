import { describe, it, expect, vi, afterEach } from 'vitest'
import { DeepSeekGateway } from '../../src/main/gateway'

// 2026-12-05 真实长任务实测修复（P1）：压缩摘要曾被输出预算截断且静默采纳。
//
// 实锤（Magpie 网关直连探针，6/6 次均产生 reasoning）：
// - 上游对 thinking:{type:'disabled'} 并未真正禁用推理——推理与正文共享 max_tokens；
// - max_tokens=1200 时三次全 finish_reason=length、正文 344–921 字符（真实跑剩 245 字）；
// - max_tokens=4000 时三次全 finish=stop、正文 1029–1239 字符（落在 ADR-022 600–1200 字目标）。
//
// 本测试锁住两条语义：
// 1) 请求的 max_tokens=4000（预算要容纳推理 + 600–1200 字正文）；
// 2) finish_reason=length → 返回 ok:false（残摘要绝不被采纳为标记——下一轮模型按残摘要
//    行动比不压缩更危险），错误文案带 finish_reason 与实际用量，便于时间线诊断。
describe('gateway summarization 输出预算（2026-12-05 截断修复）', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const hist = [{ role: 'assistant' as const, content: '（压缩输入）' }]

  function stubFetch(chatBody: unknown) {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ id: 'deepseek-v4-flash' }] }), { status: 200 }),
      ) // /models
      .mockResolvedValueOnce(new Response(JSON.stringify(chatBody), { status: 200 })) // /chat/completions
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  it('请求预算为 4000（推理与正文共享 max_tokens）', async () => {
    const fetchMock = stubFetch({
      choices: [{ message: { content: '对话摘要：…' }, finish_reason: 'stop' }],
    })
    const gw = new DeepSeekGateway()
    const r = await gw.summarize('k', hist, 'deepseek', null)
    expect(r.ok).toBe(true)
    const body = JSON.parse(String(fetchMock.mock.calls[1]![1]!.body))
    expect(body.max_tokens).toBe(4000)
    expect(body.stream).toBe(false)
  })

  it('finish_reason=length → ok:false（不采纳被截断的残摘要）', async () => {
    const fetchMock = stubFetch({
      choices: [
        {
          message: { content: '对话摘要：一、用户目标与演化 用户最初提' },
          finish_reason: 'length',
        },
      ],
      usage: { prompt_tokens: 2500, completion_tokens: 4000 },
    })
    const gw = new DeepSeekGateway()
    const r = await gw.summarize('k', hist, 'deepseek', null)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error).toContain('length')
      expect(r.error).toContain('4000')
    }
    void fetchMock
  })

  it('正常 stop + 空内容 → ok:false（空摘要不采纳）', async () => {
    stubFetch({ choices: [{ message: { content: '   ' }, finish_reason: 'stop' }] })
    const gw = new DeepSeekGateway()
    const r = await gw.summarize('k', hist, 'deepseek', null)
    expect(r).toMatchObject({ ok: false, error: '压缩返回空摘要' })
  })
})
