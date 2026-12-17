// 主进程 IPC harness（2026-11-28 审计批次 14）：headless L1 下驱动真实 registerIpc 注册的
// 真实 handler（electron mock 的 ipcMain 捕获 handler 表），覆盖「主进程发点」事件：
//   usage.recorded / usage.budget_threshold_reached（gateway:stream-chat 的 onUsage 入账路径）
//   capability.ledger_updated / tool.failed（tools:execute → bash 失败归因）
//
// 设计要点：
// - electron mock 只提供 src/main 链实际用到的面；真实存储类（UsageStore/BudgetStore/
//   PriceStore/Timeline）落到隔离临时目录，走真实读写代码。
// - 网络：provider baseURL 是静态 descriptor——测试边界改写全局 fetch，只把 provider origin
//   重定向到本地回环 mock SSE 服务器（非目标 URL 原样透传），不触碰产品代码。
// - 凭据：NEONFORGE_API_KEY 只放占位值（mock 服务器不校验）；不入库、不打印。
import { createServer, type Server } from 'node:http'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const UD = '/tmp/nf-main-harness'
const REAL_ORIGIN = 'https://api.commandcode.ai'

// —— electron mock：registerIpc 及其依赖链用到的全部面 ——
const handlers = new Map<string, (...args: unknown[]) => unknown>()
vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? UD : path.join(UD, name)),
  },
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn),
  },
  BrowserWindow: { getFocusedWindow: () => null, fromWebContents: () => null },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  Menu: { setApplicationMenu: () => {} },
  shell: { openExternal: async () => {} },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.from(''),
    decryptString: () => '',
  },
}))

// —— 回环 mock provider：GET /models → 500（gateway 走 fallback 上游名）；POST /chat/completions → SSE ——
// noUsageSse：模拟**默认接入方**（commandcode 未声明 streamUsage）——上游不回 usage 字段
const noUsageSse = () => ['data: {"choices":[{"delta":{"content":"ok"}}]}', 'data: [DONE]', '']
let sseForNext: string[] | null = null
// 2026-11-30（P1-3-6）：下一请求挂住不回（模拟长流），用于断言取消真的中止 HTTP
let holdNext = false
let heldClosed = 0
// 2026-11-29（P1-3-15）：下一个 /chat/completions 请求的 HTTP 状态（null = 200 + SSE）
let statusForNext: number | null = null
const CHAT_SSE = [
  'data: {"choices":[{"delta":{"content":"ok"}}]}',
  'data: {"usage":{"prompt_tokens":100,"completion_tokens":20,"completion_tokens_details":{"reasoning_tokens":0},"prompt_cache_hit_tokens":0,"prompt_cache_miss_tokens":100},"choices":[]}',
  'data: [DONE]',
  '',
]
// ADR-033：带 tool_call 的 SSE（gateway 解析完整 JSON 参数后 emit tool-call 给 renderer）
const toolCallSse = (name: string, args: Record<string, unknown>) => [
  `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name, arguments: JSON.stringify(args) } }] } }] })}`,
  'data: [DONE]',
  '',
]
let server: Server
let mockOrigin = ''
const received: Array<{ method: string; url: string; body: string }> = []

const realFetch = globalThis.fetch
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d.toString()))
    req.on('end', () => {
      received.push({ method: req.method ?? '', url: req.url ?? '', body })
      // provider baseURL 带前缀（…/provider/v1）——按后缀匹配
      if ((req.url ?? '').endsWith('/chat/completions')) {
        if (statusForNext !== null) {
          const code = statusForNext
          statusForNext = null
          res.writeHead(code, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'rate limited' }))
          return
        }
        if (holdNext) {
          // 挂住：只写一个增量后不结束——直到客户端 abort（连接关闭）或兜底定时器
          holdNext = false
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n')
          const t = setTimeout(() => {
            res.end()
          }, 10_000)
          res.on('close', () => {
            heldClosed++
            clearTimeout(t)
          })
          return
        }
        const chunks = sseForNext ?? CHAT_SSE
        sseForNext = null
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(chunks.join('\n'))
        res.end()
      } else {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end('{"error":"models unavailable"}')
      }
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  mockOrigin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  // 测试边界改写：仅把真实 provider origin 重定向到回环 mock（其余 URL 原样透传）
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const rewritten = url.startsWith(REAL_ORIGIN) ? mockOrigin + url.slice(REAL_ORIGIN.length) : url
    return realFetch(rewritten, init)
  }) as typeof fetch
})
afterAll(() => {
  globalThis.fetch = realFetch
  server.close()
})

beforeEach(() => {
  process.env.NEONFORGE_API_KEY = 'test-placeholder-key'
  // 2026-11-29：负载高时整套跑 flaky——各用例都调 registerIpc() 注册同名 handler，
  // handlers Map 不清空则上一用例的 handler 残留（异步流未结束时继续写已 rmSync 的 UD）。
  // 依赖 registerIpc 的幂等性：修复 ipc.ts 遗留 `}`（提前闭合函数体）后，二次调用会完整注册。
  handlers.clear()
})

// 2026-11-29：这两类用例走真实存储 IO（WAL 写入 + 时间线 fsync + 回环 HTTP），不做 mock。
// Mac 高负载下整套跑时被其它 worker 挤占，单例超过 5s 默认上限——放宽超时，不放宽断言。
describe(
  '主进程发点事件（headless IPC harness——真实 registerIpc handler）',
  { timeout: 30_000 },
  () => {
    it('gateway:stream-chat onUsage → usage.recorded（tokens/cost）与 budget_threshold_reached（一次去重）', async () => {
      const { initTools } = await import('../../src/main/tools.js')
      const { registerIpc } = await import('../../src/main/ipc.js')
      const { setTimelineUserData, resetTimelineRuntimeState, timelineFile } =
        await import('../../src/main/timelineLogger.js')

      // 隔离目录（真实存储代码 + 时间线 Outbox）
      rmSync(UD, { recursive: true, force: true })
      mkdirSync(path.join(UD, 'config'), { recursive: true })
      mkdirSync(path.join(UD, 'logs'), { recursive: true })
      setTimelineUserData(UD)
      resetTimelineRuntimeState()

      // 月预算 0（任何花费 ≥ 0 即达阈值 → 事件必然触发）
      const budget = await import('../../src/main/budgetStore.instance.js')
      budget.getBudgetStore().save({ limitUsd: 0, pauseOnReach: false })
      // 价格表：100 in + 20 out → 精确成本可断言
      const price = await import('../../src/main/priceStore.instance.js')
      price.getPriceStore().save({
        version: 'harness-v1',
        models: {
          'commandcode:deepseek/deepseek-v4.1-flash': {
            promptPerMillion: 1,
            completionPerMillion: 2,
          },
        },
      })

      initTools()
      registerIpc()
      const handler = handlers.get('gateway:stream-chat')
      expect(handler).toBeTypeOf('function')

      const sent: Array<Record<string, unknown>> = []
      const event = {
        sender: { send: (_ch: string, payload: Record<string, unknown>) => sent.push(payload) },
      }
      const r = (await handler!(event, {
        messages: [{ role: 'user', content: 'hi' }],
        sessionId: 'sess-usage-1',
      })) as { ok: boolean }
      expect(r.ok).toBe(true)
      // SSE 内容透传到 renderer
      expect(sent.some((p) => p.type === 'content' && p.text === 'ok')).toBe(true)
      expect(sent.at(-1)?.type).toBe('done')

      // —— 时间线载荷断言（Outbox 已同步 drain——文件可立即读）——
      const readEvents = (session: string) =>
        readFileSync(timelineFile(session), 'utf-8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { type: string; detail?: Record<string, unknown> })
      const events = readEvents('sess-usage-1')
      const recorded = events.filter((e) => e.type === 'usage.recorded')
      expect(recorded).toHaveLength(1)
      // cost = 100/1e6*1 + 20/1e6*2 = 1.4e-4
      // 2026-12-04 ADR-022 A：主流条目带 kind='main'（压缩校准只取主流真实 promptTokens）
      expect(recorded[0]?.detail).toEqual({
        provider: 'commandcode',
        model: 'deepseek/deepseek-v4.1-flash',
        tokens: 120,
        cost: 0.00014,
        kind: 'main',
      })
      const budgetEvt = events.filter((e) => e.type === 'usage.budget_threshold_reached')
      expect(budgetEvt).toHaveLength(1)
      expect(budgetEvt[0]?.detail).toEqual({ limit: 0, spent: 0.00014 })

      // 同进程第二轮流：再次达阈值但 budgetNotified 去重 → 不重复发
      const r2 = (await handler!(event, {
        messages: [{ role: 'user', content: 'again' }],
        sessionId: 'sess-usage-1',
      })) as { ok: boolean }
      expect(r2.ok).toBe(true)
      const events2 = readEvents('sess-usage-1')
      expect(events2.filter((e) => e.type === 'usage.recorded')).toHaveLength(2)
      expect(events2.filter((e) => e.type === 'usage.budget_threshold_reached')).toHaveLength(1)
    })

    // 2026-11-29 审计修复（P0）：默认接入方（commandcode）不声明 streamUsage → 上游不回 usage。
    // 原实现在此直接跳过 onUsage，台账恒空。修复后必须落一条「计量未知」条目，且不计入 token 汇总。
    it('无 usage 的流 → 仍落 usage.recorded（usageUnknown），token 为 null 且不伪造 0', async () => {
      const { initTools } = await import('../../src/main/tools.js')
      const { registerIpc } = await import('../../src/main/ipc.js')
      const { setTimelineUserData, resetTimelineRuntimeState, timelineFile } =
        await import('../../src/main/timelineLogger.js')
      const { getUsageStore } = await import('../../src/main/usageStore.instance.js')

      rmSync(UD, { recursive: true, force: true })
      mkdirSync(path.join(UD, 'config'), { recursive: true })
      mkdirSync(path.join(UD, 'logs'), { recursive: true })
      setTimelineUserData(UD)
      resetTimelineRuntimeState()
      initTools()
      registerIpc()
      const handler = handlers.get('gateway:stream-chat')!
      const event = { sender: { send: () => {} } }

      sseForNext = noUsageSse()
      const r = (await handler(event, {
        messages: [{ role: 'user', content: 'hi' }],
        sessionId: 'sess-usage-unknown',
      })) as { ok: boolean }
      expect(r.ok).toBe(true)

      const events = readFileSync(timelineFile('sess-usage-unknown'), 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { type: string; detail?: Record<string, unknown> })
      const recorded = events.filter((e) => e.type === 'usage.recorded')
      expect(recorded).toHaveLength(1)
      // tokens 为 null（不是 0）——「未知」不得伪装成精确计量
      expect(recorded[0]?.detail).toMatchObject({ usageUnknown: true, tokens: null })
      expect(recorded[0]?.detail?.provider).toBe('commandcode')

      // 台账里有一条 usageUnknown 条目；汇总时不计入 token（entries 计 1）
      const store = getUsageStore()
      const entries = store.load().filter((e) => e.sessionId === 'sess-usage-unknown')
      expect(entries).toHaveLength(1)
      expect(entries[0]?.usageUnknown).toBe(true)
      const summary = store.summary('sess-usage-unknown')
      expect(summary.entries).toBe(1)
      expect(summary.usageUnknownEntries).toBe(1)
      expect(summary.totalTokens).toBe(0)
    })

    // 2026-11-29 审计修复（P1-3-15）：429 限流原不重试——直接当服务故障抛给用户。
    // 这里用回环 mock 先回 429、再回正常 SSE，断言「重试确实发生且最终成功」。
    it('429 限流 → 自动重试一次后成功（不再直接报服务故障）', async () => {
      const { initTools } = await import('../../src/main/tools.js')
      const { registerIpc } = await import('../../src/main/ipc.js')
      const { setTimelineUserData, resetTimelineRuntimeState } =
        await import('../../src/main/timelineLogger.js')

      rmSync(UD, { recursive: true, force: true })
      mkdirSync(path.join(UD, 'config'), { recursive: true })
      mkdirSync(path.join(UD, 'logs'), { recursive: true })
      setTimelineUserData(UD)
      resetTimelineRuntimeState()
      initTools()
      registerIpc()

      const before = received.length
      statusForNext = 429 // 第一个请求被限流
      const sent: Array<Record<string, unknown>> = []
      const event = {
        sender: { send: (_ch: string, p: Record<string, unknown>) => sent.push(p) },
      }
      const r = (await handlers.get('gateway:stream-chat')!(event, {
        messages: [{ role: 'user', content: 'hi' }],
        sessionId: 'sess-429',
      })) as { ok: boolean }

      // 关键：最终成功（原实现这里会 ok=false）
      expect(r.ok).toBe(true)
      expect(sent.some((p) => p.type === 'content' && p.text === 'ok')).toBe(true)
      // 确实发了两次请求（429 + 重试）
      expect(received.length - before).toBeGreaterThanOrEqual(2)
    })

    it('tools:execute bash 失败 → capability.ledger_updated（首个归因 id）与 tool.failed（exit/stderr/命令）', async () => {
      const { initTools } = await import('../../src/main/tools.js')
      const { registerIpc } = await import('../../src/main/ipc.js')
      const { setTimelineUserData, resetTimelineRuntimeState, timelineFile } =
        await import('../../src/main/timelineLogger.js')

      rmSync(UD, { recursive: true, force: true })
      mkdirSync(path.join(UD, 'logs'), { recursive: true })
      setTimelineUserData(UD)
      resetTimelineRuntimeState()
      initTools()
      registerIpc()

      const handler = handlers.get('tools:execute')
      expect(handler).toBeTypeOf('function')
      const projectRoot = '/tmp/nf-main-harness-proj'
      mkdirSync(projectRoot, { recursive: true })
      // ADR-033：approved=true 需匹配 args 指纹票据（模型调用由流式 tool-call 自动签发；此处直接签）
      const { getApprovalTicketStore } =
        await import('../../src/main/approvalTicketStore.instance.js')
      getApprovalTicketStore().issue({
        sessionId: 'sess-bash-1',
        name: 'bash',
        args: { command: 'node -e "process.exit(1)"' },
      })

      // node 命令失败（exit 1）→ 归因 node-runtime（首个命中 id）
      const r = (await handler!(
        {},
        {
          name: 'bash',
          args: { command: 'node -e "process.exit(1)"' },
          approved: true,
          rootPath: projectRoot,
          sessionId: 'sess-bash-1',
        },
      )) as { ok: boolean; error?: string }
      expect(r.ok).toBe(false)

      const readEvents = (session: string) =>
        readFileSync(timelineFile(session), 'utf-8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { type: string; detail?: Record<string, unknown> })
      const events = readEvents('sess-bash-1')
      const ledger = events.filter((e) => e.type === 'capability.ledger_updated')
      expect(ledger).toHaveLength(1)
      expect(ledger[0]?.detail).toEqual({ capabilityId: 'node-runtime', ok: false })
      const failed = events.filter((e) => e.type === 'tool.failed')
      expect(failed).toHaveLength(1)
      expect(failed[0]?.detail).toMatchObject({
        name: 'bash',
        command: 'node -e "process.exit(1)"',
      })
      expect(String(failed[0]?.detail?.error)).toMatch(/^exit-1:/)

      // 不归因命令（ls 无输出 exit 1——不可构造 exit≠0 而不归因；用 `sh -c 'exit 3'`：
      // 命令文本不含 node/python/npm 关键词 → 不发 ledger 事件，但 tool.failed 照发）
      getApprovalTicketStore().issue({
        sessionId: 'sess-bash-1',
        name: 'bash',
        args: { command: "sh -c 'exit 3'" },
      })
      const r2 = (await handler!(
        {},
        {
          name: 'bash',
          args: { command: "sh -c 'exit 3'" },
          approved: true,
          rootPath: projectRoot,
          sessionId: 'sess-bash-1',
        },
      )) as { ok: boolean; error?: string }
      expect(r2.ok).toBe(false)
      const events2 = readEvents('sess-bash-1')
      expect(events2.filter((e) => e.type === 'capability.ledger_updated')).toHaveLength(1)
      expect(events2.filter((e) => e.type === 'tool.failed')).toHaveLength(2)
      rmSync(projectRoot, { recursive: true, force: true })
    })

    // 2026-12-17 ADR-033（V2）：授权票据 args 指纹——流式 tool-call 签发 → tools:execute approved=true
    // 须有指纹一致的未消费票据；参数被替换（批 A 跑 B）拒绝、不消费原票据并落审计事件。
    it('ADR-033：流式 tool-call 签发票据 → tools:execute approved=true 核验 args 指纹（替换拒绝 + 审计）', async () => {
      const { initTools } = await import('../../src/main/tools.js')
      const { registerIpc } = await import('../../src/main/ipc.js')
      const { setTimelineUserData, resetTimelineRuntimeState, timelineFile } =
        await import('../../src/main/timelineLogger.js')
      const { argsFingerprint } = await import('../../src/domain/approvalTicket.js')

      rmSync(UD, { recursive: true, force: true })
      mkdirSync(path.join(UD, 'config'), { recursive: true })
      mkdirSync(path.join(UD, 'logs'), { recursive: true })
      setTimelineUserData(UD)
      resetTimelineRuntimeState()
      initTools()
      registerIpc()
      const streamHandler = handlers.get('gateway:stream-chat')
      const execHandler = handlers.get('tools:execute')
      expect(streamHandler).toBeTypeOf('function')
      expect(execHandler).toBeTypeOf('function')
      const projectRoot = '/tmp/nf-main-harness-ticket-proj'
      mkdirSync(projectRoot, { recursive: true })

      const sent: Array<Record<string, unknown>> = []
      const event = {
        sender: { send: (_ch: string, payload: Record<string, unknown>) => sent.push(payload) },
      }
      const streamCall = async (command: string) => {
        sent.length = 0
        sseForNext = toolCallSse('bash', { command })
        const r = (await streamHandler!(event, {
          messages: [{ role: 'user', content: 'go' }],
          sessionId: 'sess-ticket-1',
        })) as { ok: boolean }
        expect(r.ok).toBe(true)
        const chunk = sent.find((p) => p.type === 'tool-call') as
          { toolCall?: { name: string; args: Record<string, unknown> } } | undefined
        expect(chunk?.toolCall).toEqual({ name: 'bash', args: { command } })
      }
      const exec = (command: string) =>
        execHandler!(
          {},
          {
            name: 'bash',
            args: { command },
            approved: true,
            approvalSource: 'user',
            rootPath: projectRoot,
            sessionId: 'sess-ticket-1',
          },
        ) as Promise<{ ok: boolean; error?: string }>

      // ① 流式发出 A → 签发票据 → 执行 A（同 args）放行一次；同 args 再次执行被拒（票据已消费、无票）
      await streamCall('printf ticket-ok')
      expect((await exec('printf ticket-ok')).ok).toBe(true)
      const replay = await exec('printf ticket-ok')
      expect(replay.ok).toBe(false)
      expect(String(replay.error)).toContain('授权票据核验失败')

      // ② 流式发出 A → 执行 B（参数被替换）→ 拒绝且不消费 A 的票据 → 执行 A 仍放行
      await streamCall('printf ticket-ok')
      const swapped = await exec('printf DIFFERENT')
      expect(swapped.ok).toBe(false)
      expect(String(swapped.error)).toContain('args 指纹不匹配')
      expect((await exec('printf ticket-ok')).ok).toBe(true)

      // ③ 两次拒绝各落一条 security.approval_ticket_denied（含 args 指纹）
      const denied = readFileSync(timelineFile('sess-ticket-1'), 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { type: string; detail?: Record<string, unknown> })
        .filter((e) => e.type === 'security.approval_ticket_denied')
      expect(denied).toHaveLength(2)
      expect(denied[0]?.detail).toEqual({
        name: 'bash',
        fingerprint: argsFingerprint('bash', { command: 'printf ticket-ok' }),
        reason: 'no-matching-approval-ticket',
      })
      expect(denied[1]?.detail).toMatchObject({
        name: 'bash',
        fingerprint: argsFingerprint('bash', { command: 'printf DIFFERENT' }),
        reason: 'no-matching-approval-ticket',
      })
      rmSync(projectRoot, { recursive: true, force: true })
    })

    // 2026-11-30 审计修复：spec usage-cost R1「关联到任务」——taskId 此前从不传入，
    // 台账 task_id 列恒空，「按任务汇总」无从实现。
    it('stream-chat 带 taskId → 用量条目归属该任务；可按任务汇总', async () => {
      const { initTools } = await import('../../src/main/tools.js')
      const { registerIpc } = await import('../../src/main/ipc.js')
      const { setTimelineUserData, resetTimelineRuntimeState } =
        await import('../../src/main/timelineLogger.js')
      const { getUsageStore } = await import('../../src/main/usageStore.instance.js')

      rmSync(UD, { recursive: true, force: true })
      mkdirSync(path.join(UD, 'config'), { recursive: true })
      mkdirSync(path.join(UD, 'logs'), { recursive: true })
      setTimelineUserData(UD)
      resetTimelineRuntimeState()
      initTools()
      registerIpc()

      const handler = handlers.get('gateway:stream-chat')
      const sent: Array<Record<string, unknown>> = []
      const event = {
        sender: { send: (_ch: string, payload: Record<string, unknown>) => sent.push(payload) },
      }
      const r = (await handler!(event, {
        messages: [{ role: 'user', content: 'hi' }],
        sessionId: 'sess-task-1',
        taskId: 'problem-42',
      })) as { ok: boolean }
      expect(r.ok).toBe(true)

      const entries = getUsageStore()
        .load()
        .filter((e) => e.sessionId === 'sess-task-1')
      expect(entries).toHaveLength(1)
      expect(entries[0]?.taskId).toBe('problem-42')
      // 按任务汇总（未过滤时也可见——只断言过滤生效）
      expect(getUsageStore().summary('sess-task-1', 'problem-42').entries).toBe(1)
      expect(getUsageStore().summary('sess-task-1', 'problem-999').entries).toBe(0)
    })

    // 2026-11-30 审计修复（P1-3-6）：停止按钮必须真的让 main 中止在途 HTTP。
    // 原链路只有 AbortSignal.timeout——用户点停止后请求继续跑、token 继续计费，
    // renderer 只是把后续 chunk 丢掉了。
    it('gateway:cancel-stream → 在途流式请求被中止（连接关闭），不再自动重试', async () => {
      const { initTools } = await import('../../src/main/tools.js')
      const { registerIpc } = await import('../../src/main/ipc.js')
      const { setTimelineUserData, resetTimelineRuntimeState } =
        await import('../../src/main/timelineLogger.js')

      rmSync(UD, { recursive: true, force: true })
      mkdirSync(path.join(UD, 'config'), { recursive: true })
      mkdirSync(path.join(UD, 'logs'), { recursive: true })
      setTimelineUserData(UD)
      resetTimelineRuntimeState()
      initTools()
      registerIpc()

      const streamHandler = handlers.get('gateway:stream-chat')
      const cancelHandler = handlers.get('gateway:cancel-stream')
      expect(streamHandler).toBeTypeOf('function')
      expect(cancelHandler).toBeTypeOf('function')

      const sent: Array<Record<string, unknown>> = []
      const streamEvent = {
        sender: { send: (_ch: string, payload: Record<string, unknown>) => sent.push(payload) },
      }
      holdNext = true
      heldClosed = 0
      const chatCallsBefore = received.filter((r) => r.url.endsWith('/chat/completions')).length

      // 不 await：流挂住，等取消
      const pending = streamHandler!(streamEvent, {
        messages: [{ role: 'user', content: 'hi' }],
        sessionId: 'sess-cancel-1',
      }) as Promise<{ ok: boolean; errorType?: string }>

      // 等到第一个增量落地（证明请求确实在路上），再取消
      await vi.waitFor(() => expect(sent.some((p) => p.type === 'content')).toBe(true), {
        timeout: 10_000,
      })
      const r = (await cancelHandler!(streamEvent)) as { ok: boolean; cancelled: boolean }
      expect(r).toEqual({ ok: true, cancelled: true })

      const res = await pending
      // 用户取消不是故障：ok:false + errorType 'cancelled'（renderer 不弹「出错了」）
      expect(res.ok).toBe(false)
      expect(res.errorType).toBe('cancelled')
      // 时间线只记一行诊断（不是错误）
      expect(sent.at(-1)?.type).not.toBe('done')
      // 服务端看到连接断开（真正的 abort，而不是继续读完）
      await vi.waitFor(() => expect(heldClosed).toBeGreaterThan(0), { timeout: 10_000 })
      // 不重试：整次调用只有一个 /chat/completions 请求
      const chatCallsAfter = received.filter((r) => r.url.endsWith('/chat/completions')).length
      expect(chatCallsAfter - chatCallsBefore).toBe(1)
      // 无在途流时再来一次：明确返回「没取消任何东西」，不假装成功
      expect(await cancelHandler!(streamEvent)).toEqual({ ok: true, cancelled: false })
    })
  },
)

// 供调试观察请求落点（不在断言中使用）
export const __harnessProbe = { received, getMockOrigin: () => mockOrigin }
