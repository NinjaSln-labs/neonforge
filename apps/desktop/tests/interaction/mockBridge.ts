// MockBridge 工厂（测试域 DDD §9.3——T0 基建 1/3）
// 消除 L3 旧基建「27 个测试 27 份重复 mock」：参数化构造 =
//   状态预设（project/files/demo）+ 模型行为脚本（按 chat 轮次出 chunk 的表）+ 捕获通道（chatCount/sentMsgs/forceTool/approved/title）
// 特异行为逃生舱：extraInit / executeSource——与 bridge 同一作用域的源片段（旧 mock 中个别
// 带闭包状态的行为，如 O2 capCalls/__setCapData，以最小源片段保留，不做通用化）
// 注：addInitScript 只接受可序列化数据与源码字符串——闭包变量不过桥（Playwright 限制），故脚本一律数据化。
import type { Page } from '@playwright/test'
import type { DirEntry } from '../../src/renderer/types'

// ── 流 chunk（模型行为的最小单位）─────────────────────────────────────────

export type StreamChunk =
  | { type: 'content'; text: string }
  | { type: 'tool-call'; toolCall: { name: string; args: Record<string, unknown> } }
  | { type: 'done' }

export const chunk = {
  content: (text: string): StreamChunk => ({ type: 'content', text }),
  tool: (name: string, args: Record<string, unknown> = {}): StreamChunk => ({
    type: 'tool-call',
    toolCall: { name, args },
  }),
  done: (): StreamChunk => ({ type: 'done' }),
}

// 常用工具调用（减少测试样板）
export const toolCall = {
  write: (path: string, content = 'x'): StreamChunk => chunk.tool('write', { path, content }),
  edit: (path: string, oldText: string, newText: string): StreamChunk =>
    chunk.tool('edit', { path, old: oldText, new: newText }),
  read: (path: string): StreamChunk => chunk.tool('read', { path }),
  bash: (command: string): StreamChunk => chunk.tool('bash', { command }),
  approveFiles: (summary: string, files: Array<{ path: string; reason: string }>): StreamChunk =>
    chunk.tool('approve-files', { summary, files }),
  checkCapability: (dir = '/test'): StreamChunk => chunk.tool('check-capability', { dir }),
  // V1.5 S2：协议工具（propose_plan/report_completion/ask_user——A-017 并存测试 + Task 2.1 派生路径断言共用）
  // P3b（ADR-024）：propose_goal 已退场——proposePlan 的 goal 变为必填（合并卡标题）；
  // proposeGoal 保留仅为「旧模型残留调用 → fail-closed 拦截」类测试构造非法调用。
  proposeGoal: (statement: string, assumptions: string[] = []): StreamChunk =>
    chunk.tool('propose_goal', { statement, ...(assumptions.length ? { assumptions } : {}) }),
  proposePlan: (
    summary: string,
    files: Array<{ path: string; reason: string }>,
    extra: {
      assumptions?: string[]
      verification_plan?: string[]
      goal?: string
    } = {},
  ): StreamChunk =>
    chunk.tool('propose_plan', {
      summary,
      files,
      // P3b：goal 必填——未显式传时用 summary 兜底（既有测试单卡语义等价，显式合并卡用 mergedPlanPropose）
      goal: extra.goal?.trim() ? extra.goal.trim() : summary,
      ...(extra.assumptions?.length ? { assumptions: extra.assumptions } : {}),
      ...(extra.verification_plan?.length ? { verification_plan: extra.verification_plan } : {}),
    }),
  reportCompletion: (
    summary: string,
    verification: Array<{ command: string; output?: string; passed: boolean }>,
    pendingQuestions: string[] = [],
  ): StreamChunk =>
    chunk.tool('report_completion', {
      summary,
      verification,
      ...(pendingQuestions.length ? { pending_questions: pendingQuestions } : {}),
    }),
  askUser: (
    question: string,
    type: string,
    options: Array<{ label: string; description?: string }> = [],
    assumptions: string[] = [],
  ): StreamChunk =>
    chunk.tool('ask_user', {
      question,
      type,
      ...(options.length ? { options } : {}),
      ...(assumptions.length ? { assumptions } : {}),
    }),
}

// 模型语义块（测试域 §2——与领域术语对齐的标记文本）
export const goalConfirmText = (goal: string) => `好的。【目标确认：${goal}】`
export const planProposeText = (files: string[]) =>
  `【执行方案】\n${files.map((f) => `- ${f}`).join('\n')}`

// ── 工厂参数 ──────────────────────────────────────────────────────────────

export interface MockBridgeOptions {
  /** 项目状态预设：'open' = openFolder 返回 /test（启动页可「打开已有项目」）；'none' = null（从零开始） */
  project?: 'open' | 'none'
  /** listDir 返回的文件表（默认 []） */
  files?: DirEntry[]
  /** readFile 按路径返回内容（默认 '// ' + path） */
  fileContents?: Record<string, string>
  /** demo 注入（delivery/recentFiles/problems/compactUsagePct——纯数据） */
  demo?: Record<string, unknown>
  /** D3：plannedFiles 初始状态（main 权威 mock——load 返回；默认空清单未批准） */
  plannedFiles?: { files: string[]; approved: boolean }
  /** ADR-015：信任模式初始状态（main trust:get mock；默认 standard） */
  trustMode?: 'strict' | 'standard' | 'delegated'
  /** 模型行为脚本：按 chat 轮次（1-based）出 chunk 的轮次表 */
  script?: StreamChunk[][]
  /** 轮次表之外的轮次回复（默认静默） */
  defaultRound?: StreamChunk[]
  /** 每轮流式延迟（ms——等 initProject/流式消息先就绪的时序保险；默认 50 与旧 mock 一致——目标确认→方案→执行的点击时序稳定） */
  streamDelay?: number
  /** 手动推流模式：onStreamChunk 挂到 window.__emit，测试用 handle.emit() 逐轮推 */
  manualEmit?: boolean
  /** 授权模拟：'write-edit' = write/edit 需 approved（默认），'all' = 全部工具需 approved */
  approval?: 'none' | 'write-edit' | 'all'
  /** 按工具名的 execute 返回值覆盖（如 read → { ok: true, data: 'x' }） */
  executeResults?: Record<string, unknown>
  /** 捕获通道开关（handle.* 读取） */
  capture?: {
    chatCount?: boolean // window.__nfChatCount（getter）
    sentMsgs?: boolean // window.__nfSentMsgs（每次 streamChat 的 messages）
    forceToolCalls?: boolean // window.__nfForceToolCalls（每次 streamChat 的 forceTool）
    approvedFlags?: boolean // window.__nfApprovedFlags（write/edit 的 approved 标记）
    approvalSources?: boolean // window.__nfApprovalSources（write/edit 的 approvalSource 调用记录——ADR-015）
    trustSetCalls?: boolean // window.__nfTrustSetCalls（trust:set 调用记录）
    titleCalls?: boolean // window.__nfTitleCalls（updateProjectTitle 调用记录）
    planConfirmedCalls?: boolean // window.__nfPlanConfirmedCalls（session.setPlanConfirmed 镜像记录——A-016 硬序门）
  }
  /** 逃生舱：与 bridge 同作用域的附加源（可声明闭包状态、定义捕获 getter、改 bridge 字段） */
  extraInit?: string
  /** 逃生舱：替换 tools.execute 实现（同作用域——可引用 extraInit 声明的状态） */
  executeSource?: string
  /** 附加 bridge 字段（如 timeline/rag 特化——纯数据） */
  extra?: Record<string, unknown>
  /** config.hasKey（默认 true；config-page 视觉用 false） */
  hasKey?: boolean
  /** D-1 留 3：config:getKeyStatus 返回值（默认 none）——设置页「清除已保存密钥」入口按来源显示 */
  keyStatus?: {
    source: 'env' | 'file' | 'encrypted' | 'plaintext' | 'none'
    storedAt: string | null
    plaintextCopy: boolean
    rotateRecommended: boolean
  }
  /** D-1 留 3：usage:export 返回值（默认成功路径） */
  usageExport?: { ok: boolean; path?: string; error?: string }
  /** 2026-11-29：usage:summary 的 entries 随调用次数递增（断言「一轮结束重取」用） */
  usageEntriesFromPoll?: boolean
  /** D-1 留 3：acceptance 记录（默认 null = 无记录）——豁免/通过按钮按记录渲染 */
  acceptanceRecord?: unknown
  /** D-1 留 3：acceptance:waive 被调用时的入参记录（handle.waiveCalls 读取） */
  captureAcceptanceWaive?: boolean
  /** 2026-11-29（P1-3-16）：acceptance:mark 入参记录（handle.markCalls 读取） */
  captureAcceptanceMark?: boolean
  /** 2026-11-29 逐项审核：changeset:list 返回值（默认 null = 无变更集） */
  changeSet?: {
    id: string
    status: string
    items: Array<{
      id: string
      path: string
      status: string
      baseHash: string | null
      afterHash: string | null
      snapshotRef: string | null
      reviewReason?: string
      postWrite?: boolean
      diff?: string | null
    }>
    createdAt: string
    updatedAt: string
  } | null
  /** 2026-11-29 逐项审核：changeset:review 入参记录（handle.changeSetReviewCalls 读取） */
  captureChangeSetReview?: boolean
  /** 2026-12-15（V1.5 Flow 7）：队列种子——按 {id,title,status,...} 生成 entries；
   *  内置可变队列状态（start 会把它标 running 并记录调用）。 */
  queueEntries?: Array<Record<string, unknown>>
  /** 2026-12-15：queue.start 入参记录（handle.queueStartCalls 读取；默认开） */
  captureQueueStart?: boolean
  /** ADR-028（Flow 4 S11）：install:env 返回值（node_modules/包管理器探测） */
  installEnv?: { hasNodeModules: boolean; packageManager: 'npm' | 'pnpm' | 'yarn' }
}

export interface MockBridgeHandle {
  /** 手动推流（manualEmit: true 时）——按序推一轮 chunk */
  emit(chunks: StreamChunk[]): Promise<void>
  chatCount(): Promise<number>
  sentMessages(): Promise<Array<{ role: string; content: string }>>
  forceToolCalls(): Promise<boolean[]>
  approvedFlags(): Promise<boolean[]>
  /** ADR-015：write/edit 的 approvalSource 调用记录（需 capture.approvalSources） */
  approvalSources(): Promise<Array<string | undefined>>
  /** ADR-015：trust:set 调用记录（需 capture.trustSetCalls） */
  trustSetCalls(): Promise<string[]>
  titleCalls(): Promise<Array<{ p: string; title: string }>>
  /** A-016：session.setPlanConfirmed 镜像调用记录（需 capture.planConfirmedCalls） */
  planConfirmedCalls(): Promise<boolean[]>
  /** 2026-12-15（V1.5 Flow 7）：queue.start 入参记录（默认开——自动推进断言用） */
  queueStartCalls(): Promise<Array<{ sessionId: string; entryId: string }>>
  /** D-1 留 3：acceptance:waive 入参记录（需 captureAcceptanceWaive） */
  waiveCalls(): Promise<Array<{ sessionId: string; itemId: string; reason: string }>>
  /** 2026-11-29（P1-3-16）：acceptance:mark 的入参记录 */
  markCalls(): Promise<Array<{ sessionId: string; itemId: string; status: string }>>
  /** 2026-11-29 逐项审核：changeset:review 入参记录（需 captureChangeSetReview） */
  changeSetReviewCalls(): Promise<
    Array<{ sessionId: string; itemId: string; decision: string; reason?: string }>
  >
  /** 读任意捕获值（含 escape hatch 自定义的 window.__*） */
  readCapture<T>(name: string): Promise<T | undefined>
}

// ── 实现 ──────────────────────────────────────────────────────────────────

/** 序列化 spec（addInitScript arg 与源码共用） */
interface Spec {
  project: 'open' | 'none'
  files: DirEntry[]
  fileContents: Record<string, string>
  demo: Record<string, unknown> | null
  plannedFiles: { files: string[]; approved: boolean }
  trustMode: 'strict' | 'standard' | 'delegated'
  rounds: StreamChunk[][]
  defaultRound: StreamChunk[]
  streamDelay: number
  manualEmit: boolean
  approval: 'none' | 'write-edit' | 'all'
  executeResults: Record<string, unknown>
  capture: {
    chatCount: boolean
    sentMsgs: boolean
    forceToolCalls: boolean
    approvedFlags: boolean
    approvalSources: boolean
    trustSetCalls: boolean
    titleCalls: boolean
    planConfirmedCalls: boolean
  }
  hasKey: boolean
  keyStatus: {
    source: 'env' | 'file' | 'encrypted' | 'plaintext' | 'none'
    storedAt: string | null
    plaintextCopy: boolean
    rotateRecommended: boolean
  }
  usageExport: { ok: boolean; path?: string; error?: string }
  usageEntriesFromPoll: boolean
  acceptanceRecord: unknown
  captureAcceptanceWaive: boolean
  captureAcceptanceMark: boolean
  /** 2026-12-15（V1.5 Flow 7）：内置可变队列（start/finish 会更新 status 并记录调用） */
  queueEntries: Array<Record<string, unknown>> | null
  captureQueueStart: boolean
  changeSet: unknown
  captureChangeSetReview: boolean
  installEnv: { hasNodeModules: boolean; packageManager: 'npm' | 'pnpm' | 'yarn' }
}

export async function installMockBridge(
  page: Page,
  opts: MockBridgeOptions = {},
): Promise<MockBridgeHandle> {
  const spec: Spec = {
    project: opts.project ?? 'open',
    files: opts.files ?? [],
    fileContents: opts.fileContents ?? {},
    demo: opts.demo ?? null,
    plannedFiles: opts.plannedFiles ?? { files: [], approved: false },
    trustMode: opts.trustMode ?? 'standard',
    rounds: opts.script ?? [],
    defaultRound: opts.defaultRound ?? [],
    streamDelay: opts.streamDelay ?? 50,
    manualEmit: opts.manualEmit ?? false,
    approval: opts.approval ?? 'write-edit',
    executeResults: opts.executeResults ?? {},
    capture: {
      chatCount: opts.capture?.chatCount ?? false,
      sentMsgs: opts.capture?.sentMsgs ?? false,
      forceToolCalls: opts.capture?.forceToolCalls ?? false,
      approvedFlags: opts.capture?.approvedFlags ?? false,
      approvalSources: opts.capture?.approvalSources ?? false,
      trustSetCalls: opts.capture?.trustSetCalls ?? false,
      titleCalls: opts.capture?.titleCalls ?? false,
      planConfirmedCalls: opts.capture?.planConfirmedCalls ?? false,
    },
    hasKey: opts.hasKey ?? true,
    keyStatus: opts.keyStatus ?? {
      source: 'none',
      storedAt: null,
      plaintextCopy: false,
      rotateRecommended: false,
    },
    usageExport: opts.usageExport ?? { ok: true, path: '/tmp/nf-usage.csv' },
    usageEntriesFromPoll: opts.usageEntriesFromPoll ?? false,
    acceptanceRecord: opts.acceptanceRecord ?? null,
    queueEntries: opts.queueEntries ?? null,
    captureQueueStart: opts.captureQueueStart !== false,
    captureAcceptanceWaive: opts.captureAcceptanceWaive ?? false,
    captureAcceptanceMark: opts.captureAcceptanceMark ?? false,
    changeSet: opts.changeSet ?? null,
    captureChangeSetReview: opts.captureChangeSetReview ?? false,
    installEnv: opts.installEnv ?? { hasNodeModules: false, packageManager: 'npm' },
  }

  const source = buildInitSource(spec, opts)
  await page.addInitScript(source)

  return {
    emit: (chunks) =>
      page.evaluate((cs) => {
        const emit = (window as unknown as { __emit?: (c: StreamChunk) => void }).__emit
        if (!emit) throw new Error('manualEmit 未就绪——需 installMockBridge({ manualEmit: true })')
        for (const c of cs) emit(c)
      }, chunks),
    chatCount: () => read<number>('__nfChatCount', page),
    sentMessages: () => read<Array<{ role: string; content: string }>>('__nfSentMsgs', page),
    forceToolCalls: () => read<boolean[]>('__nfForceToolCalls', page),
    approvedFlags: () => read<boolean[]>('__nfApprovedFlags', page),
    approvalSources: () =>
      read<Array<string | undefined>>('__nfApprovalSources', page).then((v) => v ?? []),
    trustSetCalls: () => read<string[]>('__nfTrustSetCalls', page).then((v) => v ?? []),
    titleCalls: () => read<Array<{ p: string; title: string }>>('__nfTitleCalls', page),
    planConfirmedCalls: () => read<boolean[]>('__nfPlanConfirmedCalls', page),
    queueStartCalls: () =>
      read<Array<{ sessionId: string; entryId: string }>>('__nfQueueStartCalls', page).then(
        (v) => v ?? [],
      ),
    markCalls: () =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __nfMarkCalls?: Array<{ sessionId: string; itemId: string; status: string }>
            }
          ).__nfMarkCalls ?? [],
      ),
    waiveCalls: () =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __nfWaiveCalls?: Array<{ sessionId: string; itemId: string; reason: string }>
            }
          ).__nfWaiveCalls ?? [],
      ),
    changeSetReviewCalls: () =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __nfChangeSetReviewCalls?: Array<{
                sessionId: string
                itemId: string
                decision: string
                reason?: string
              }>
            }
          ).__nfChangeSetReviewCalls ?? [],
      ),
    readCapture: <T>(name: string) => read<T>(name, page),
  }
}

function read<T>(name: string, page: Page): Promise<T | undefined> {
  return page.evaluate(
    (n) => (window as unknown as Record<string, unknown>)[n] as T | undefined,
    name,
  )
}

/** 生成 addInitScript 源码：spec 数据内联 + 逃生舱片段同作用域追加 */
function buildInitSource(spec: Spec, opts: MockBridgeOptions): string {
  const json = (v: unknown) => JSON.stringify(v)
  const needApprovalCond =
    spec.approval === 'none'
      ? 'false'
      : spec.approval === 'all'
        ? 'true'
        : `(name === 'write' || name === 'edit')`

  return `
(() => {
  const chatCountRef = { n: 0 }
  const sentMsgs = []
  const forceToolCalls = []
  const approvedFlags = []
  const approvalSources = []
  const trustSetCalls = []
  const titleCalls = []
  const planConfirmedCalls = []
  const waiveCalls = []
  const markCalls = []
  const changeSetReviewCalls = []
  const cbRef = { cb: null }

  const executeImpl = ${
    opts.executeSource ??
    `
    async (name, args, opts) => {
      if (${needApprovalCond} && !(opts && opts.approved)) {
        return { ok: false, needApproval: true, error: '「' + name + '」需要授权（L3）——approved=true 后执行' }
      }
      if ((name === 'write' || name === 'edit') && ${json(spec.capture.approvedFlags)}) approvedFlags.push(!!(opts && opts.approved))
      if ((name === 'write' || name === 'edit') && ${json(spec.capture.approvalSources)}) approvalSources.push(opts && opts.approvalSource)
      const result = ${json(spec.executeResults)}[name]
      if (result !== undefined) return result
      if (name === 'write' || name === 'edit') return { ok: true, data: { file: '/test/' + String((args && args.path) || '').split('/').pop(), snapshot: true } }
      if (name === 'read') return { ok: true, data: 'x' }
      return { ok: true, data: {} }
    }`
  }

  const bridge = {
    version: 'test',
    config: {
      hasKey: async () => ${json(spec.hasKey)},
      // getKey removed (audit 2026-11-24): renderer uses hasKey only
      getProvider: async () => 'commandcode',
      getModel: async () => null,
      setKey: async () => {},
      clearKey: async () => {},
      listProviders: async () => [
        { id: 'deepseek', label: 'DeepSeek 官方', howToGetKey: { zh: '', en: '' } },
        { id: 'commandcode', label: 'Command Code', howToGetKey: { zh: '', en: '' } },
        { id: 'opencode-zen', label: 'OpenCode Zen', howToGetKey: { zh: '', en: '' } },
        { id: 'opencode-go', label: 'OpenCode Go', howToGetKey: { zh: '', en: '' } },
      ],
      getKeyStatus: async () => (${json(spec.keyStatus)}),
      getWebAccess: async () => ({
        enabled: false,
        probeOk: false,
        searchUrl: null,
        searchKey: null,
        keenableApiKey: null,
        hasKeenableKey: false,
        keenablePublicTrial: false,
        builtinProvider: null,
      }),
      setWebAccess: async () => ({
        ok: true,
        config: {
          enabled: false,
          probeOk: false,
          searchUrl: null,
          searchKey: null,
          keenableApiKey: null,
          hasKeenableKey: false,
          keenablePublicTrial: false,
          builtinProvider: null,
        },
      }),
    },
    workspace: {
      openFolder: async () => ${json(spec.project === 'none' ? null : '/test')},
      listDir: async () => ${json(spec.files)},
      readFile: async (p) => {
        const overrides = ${json(spec.fileContents)}
        return { ok: true, content: overrides[p] !== undefined ? overrides[p] : '// ' + p }
      },
      readNotebook: async () => null,
      initProject: async (title) => ({ ok: true, path: '/test', title }),
      updateProjectTitle: async (p, title) => {
        if (${json(spec.capture.titleCalls)}) titleCalls.push({ p, title })
        return { ok: true }
      },
    },
    gateway: {
      validate: async () => ({ ok: true }),
      // 2026-12-04 ADR-022 A：上下文窗口由 main 按模型族声明——mock 显式给 128K
      // （引擎拿不到时会退到同一默认值；这里给出是为了让 L3 的压缩路径显式而非「碰巧一样」）
      activeModel: async () => ({
        providerId: 'commandcode',
        providerLabel: 'CommandCode',
        upstream: 'deepseek-v4.1-flash',
        shortName: 'Flash',
        contextWindowTokens: 128000,
      }),
      streamChat: async (opts = {}) => {
        chatCountRef.n++
        if (${json(spec.capture.sentMsgs)}) { sentMsgs.length = 0; sentMsgs.push.apply(sentMsgs, opts.messages || []) }
        if (${json(spec.capture.forceToolCalls)}) forceToolCalls.push(!!opts.forceTool)
        const rounds = ${json(spec.rounds)}
        const round = rounds[chatCountRef.n - 1] || ${json(spec.defaultRound)}
        if (round && round.length) {
          setTimeout(() => { for (const c of round) if (cbRef.cb) cbRef.cb(c) }, ${json(spec.streamDelay)})
        }
        return { ok: true }
      },
      onStreamChunk: (cb) => {
        cbRef.cb = cb
        if (${json(spec.manualEmit)}) window.__emit = cb
        return () => { cbRef.cb = null }
      },
      // 2026-11-30（P1-3-6）：停止按钮必须让 main 中止在途请求——记录调用次数供断言
      cancelStream: async () => {
        window.__nfCancelStreamCalls = (window.__nfCancelStreamCalls || 0) + 1
        return { ok: true, cancelled: true }
      },
    },
    install: {
      env: async () => ({ ok: true, ...${json(spec.installEnv)} }),
    },
    // ADR-033：授权票据申请（mock 不校票据；记录调用供断言）
    approval: {
      requestTicket: async (name, args, sessionId) => {
        window.__nfTicketCalls = window.__nfTicketCalls || []
        window.__nfTicketCalls.push({ name, args, sessionId })
        return { ok: true, fingerprint: 'mock' }
      },
    },
    delivery: {
      applyDiff: async () => ({ ok: true, file: '/test/a.txt' }),
      revertDiff: async () => ({ ok: true }),
    },
    // BC-14：验收记录/门禁 mock——production 总有该通道；list 返回 null = 无记录，
    // DeliveryPanel 只有 list 成功后才渲染「无验收来源」确认框（2026-11-17 审查修复）。
    acceptance: {
      derive: async () => null,
      list: async () => (${json(spec.acceptanceRecord)}),
      // 2026-11-29（P1-3-16）：记录 mark 入参——断言「未通过」按钮真的发 status=failed
      mark: async (sessionId, itemId, status, extra) => {
        if (${json(spec.captureAcceptanceMark ?? false)}) markCalls.push({ sessionId, itemId, status, extra })
        return (${json(spec.acceptanceRecord)})
      },
      // D-1 留 3：记录豁免入参（handle.waiveCalls 断言 reason 必填）
      waive: async (sessionId, itemId, reason) => {
        if (${json(spec.captureAcceptanceWaive)}) waiveCalls.push({ sessionId, itemId, reason })
        return (${json(spec.acceptanceRecord)})
      },
      applyEvidence: async () => null,
      evaluate: async () => null,
      // 注：豁免测试只断言渲染与入参；门禁结论用 null（DeliveryPanel 容忍）
      acceptEmpty: async () => ({ items: [], source: 'none' }),
      clear: async () => {},
    },
    // 2026-11-29 逐项审核：changeset 通道（list 用注入的变更集；review 只记入参 + 返回成功）
    changeset: {
      list: async () => (${json(spec.changeSet)}),
      review: async (sessionId, itemId, decision, reason) => {
        if (${json(spec.captureChangeSetReview)}) changeSetReviewCalls.push({ sessionId, itemId, decision, ...(reason ? { reason } : {}) })
        if (decision === 'rejected' && !(reason && String(reason).trim())) return { ok: false, error: '拒绝变更项必须填写原因' }
        return { ok: true }
      },
      revert: async () => ({ ok: false, reverted: [], conflicted: [], error: 'mock 未实现' }),
      clear: async () => {},
    },
    tools: {
      list: async () => [],      execute: executeImpl,
      revert: async () => ({ ok: true }),
      cancel: async () => ({ ok: false, error: '无活动命令' }),
    },
    // A-016（V1.5 Task 1.4）：session 通道补齐——renderer confirm('plan'/'goal') 镜像 setPlanConfirmed
    // 此前 mock 缺该通道（hook 可选链静默吞调）→ 镜像同步在 L3 从未被执行过；补 stub 即修复
    session: {
      setPlanConfirmed: async (v) => {
        planConfirmedCalls.push(v)
        return { ok: true }
      },
    },
    // ADR-015：信任模式（main trust:get/trust:set mock——内存态）
    trust: (() => {
      const state = { mode: ${json(spec.trustMode)} }
      return {
        get: async () => state.mode,
        set: async (mode) => {
          state.mode = mode
          if (${json(spec.capture.trustSetCalls)}) trustSetCalls.push(mode)
          return { ok: true, mode }
        },
      }
    })(),
    // D3（ADR-005）：PlannedFiles 三件套契约（main 权威 mock——内存态；恢复场景经 plannedFiles 选项预置）
    plannedFiles: (() => {
      const state = { files: ${json(spec.plannedFiles.files)}, approved: ${json(spec.plannedFiles.approved)}, planConfirmed: false }
      return {
        load: async () => ({ files: state.files, approved: state.approved }),
        add: async (files) => {
          state.files = [...new Set([...state.files, ...(files || [])])]
          state.approved = true
          return { files: state.files, approved: state.approved }
        },
        // ADR-015：方案确认同步——只置 planConfirmed（approve-files 的 approved 独立）
        addPlan: async (files) => {
          state.files = [...new Set([...state.files, ...(files || [])])]
          state.planConfirmed = true
          return { files: state.files, approved: state.approved, planConfirmed: true }
        },
        reset: async () => {
          state.files = []
          state.approved = false
          state.planConfirmed = false
          return { files: state.files, approved: state.approved }
        },
        // P3a（ADR-024）：新任务边界原子同步——files 替换（非追加）+ approved 复位 + 确认位置真；
        // 调用捕获供断言「新任务确实走过原子通道」（同任务修订只 addPlan）
        resetTaskPlan: async (files) => {
          window.__nfPlannedCalls = window.__nfPlannedCalls || []
          window.__nfPlannedCalls.push({ op: 'resetTaskPlan', files: [...(files || [])] })
          state.files = [...new Set(files || [])]
          state.approved = false
          state.planConfirmed = true
          return { files: state.files, approved: state.approved, planConfirmed: true }
        },
        // P3a（ADR-024）：方案拒绝——保留存档、撤销确认位
        unconfirmPlan: async () => {
          window.__nfPlannedCalls = window.__nfPlannedCalls || []
          window.__nfPlannedCalls.push({ op: 'unconfirmPlan' })
          state.planConfirmed = false
          return { files: state.files, approved: state.approved, planConfirmed: false }
        },
      }
    })(),
    // 2026-12-15（V1.5 状态栏）：默认 git 桩——非 git 项目（read 返回 ok:false）。
    // 状态栏与 TaskPanel 都读它；测试可用 extra.git 整体替换。
    git: {
      read: async () => ({ ok: false, error: '不是 Git 仓库' }),
    },
    context: { resolve: async () => ({ fragments: [] }) },
    rag: { search: async () => ({ hits: [] }) },
    plugins: { list: async () => [], toggle: async () => true },
    preheat: { status: async () => ({ plan: { shouldPreheat: false, why: '', actions: [] }, cache: null }) },
    compaction: { compact: async () => ({ ok: false, error: '未达阈值' }) },
    // BC-11 队列：默认空；测试可用 extra.queue 整体替换（P1-3-2 用例）
    // 2026-12-15（V1.5 Flow 7）：queueEntries 种子 → 内置可变队列（start/finish 会真实改状态，
    // 自动推进链路才可断言「第二条真的起跑」而不是只能靠调用记录猜）。
    queue: (() => {
      const queueState = { entries: (${json(spec.queueEntries)} || []).slice() };
      return {
        list: async () => ({ entries: queueState.entries.slice() }),
        enqueue: async () => ({ ok: true }),
        start: async (sessionId, entryId) => {
          if (${json(spec.captureQueueStart)}) {
            window.__nfQueueStartCalls = window.__nfQueueStartCalls || []
            window.__nfQueueStartCalls.push({ sessionId, entryId })
          }
          const e = queueState.entries.find((x) => x.id === entryId)
          if (e) e.status = 'running'
          return { ok: true }
        },
        block: async () => ({ ok: true }),
        resume: async () => ({ ok: true }),
        pause: async () => ({ ok: true }),
        complete: async () => ({ ok: true }),
        // 2026-11-30：任务收口（完成/失败）——记录入参供断言
        finish: async (sessionId, entryId, outcome, reason) => {
          window.__nfQueueFinishCalls = window.__nfQueueFinishCalls || []
          window.__nfQueueFinishCalls.push({ sessionId, entryId, outcome, reason })
          const e = queueState.entries.find((x) => x.id === entryId)
          if (e) e.status = outcome === 'completed' ? 'completed' : 'failed'
          return { ok: true }
        },
        cancel: async () => ({ ok: true }),
        reorder: async () => ({ ok: true }),
      }
    })(),
    // BC-12 预算：默认「未达阈值」；测试可用 extra.budget 整体替换（P1-3-7 用例）
    budget: {
      get: async () => ({
        settings: { limitUsd: null, pauseOnReach: false },
        summary: { entries: 0, promptTokens: 0, completionTokens: 0, reasoningTokens: 0,
          totalTokens: 0, cost: 0, unknownCostEntries: 0, usageUnknownEntries: 0, cacheHitRate: null },
        state: { limit: null, spent: 0, reached: false },
      }),
      set: async () => ({ ok: true }),
    },
    // D-1 留 3：usage:export 入口（导出 CSV 台账）
    // 2026-11-29（P1-3-19）：summary 每次调用自增——用于断言「一轮结束后确实重新取数」
    // （原桩恒返回 0，刷新与否在 DOM 上看不出差别）。
    usage: {
      summary: async () => {
        window.__nfUsageCalls = (window.__nfUsageCalls || 0) + 1;
        const entries = ${spec.usageEntriesFromPoll ? 'window.__nfUsageCalls - 1' : '0'};
        return {
          entries,
          promptTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          cost: 0,
          unknownCostEntries: 0,
          usageUnknownEntries: 0,
          cacheHitRate: null,
        };
      },
      export: async () => (${json(spec.usageExport)}),
    },
    chatLog: { log: async () => {}, export: async () => ({ ok: true, path: '/tmp/nf-test-export.md' }) },
    timeline: { log: async () => {} },
    ${opts.extra ? `...${json(opts.extra)},` : ''}
    ${spec.demo ? `demo: ${json(spec.demo)},` : ''}
  }

  ${opts.extraInit ?? ''}

  window.neonforge = bridge
  if (${json(spec.capture.chatCount)}) Object.defineProperty(window, '__nfChatCount', { get: () => chatCountRef.n })
  if (${json(spec.capture.sentMsgs)}) window.__nfSentMsgs = sentMsgs
  if (${json(spec.capture.forceToolCalls)}) window.__nfForceToolCalls = forceToolCalls
  if (${json(spec.capture.approvedFlags)}) window.__nfApprovedFlags = approvedFlags
  if (${json(spec.capture.approvalSources)}) window.__nfApprovalSources = approvalSources
  if (${json(spec.capture.trustSetCalls)}) window.__nfTrustSetCalls = trustSetCalls
  if (${json(spec.capture.titleCalls)}) window.__nfTitleCalls = titleCalls
  if (${json(spec.capture.planConfirmedCalls)}) window.__nfPlanConfirmedCalls = planConfirmedCalls
  if (${json(spec.captureAcceptanceWaive)}) window.__nfWaiveCalls = waiveCalls
  if (${json(spec.captureAcceptanceMark)}) window.__nfMarkCalls = markCalls
  if (${json(spec.captureChangeSetReview)}) window.__nfChangeSetReviewCalls = changeSetReviewCalls
})()
`
}
