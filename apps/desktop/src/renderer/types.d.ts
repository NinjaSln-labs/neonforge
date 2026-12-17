// renderer 侧 neonforge bridge 类型声明
export interface DirEntry {
  name: string
  path: string
  kind: 'file' | 'dir'
}

export interface ApiKeyStatusView {
  source: 'env' | 'file' | 'encrypted' | 'plaintext' | 'none'
  storedAt: string | null
  plaintextCopy: boolean
  rotateRecommended: boolean
  /** D-18：加密后端（Linux 值；其他平台缺省 = 系统原生密钥环） */
  storageBackend?: string
  /** D-18：后端质量——encrypted + basic_text 只能标「混淆存储」 */
  quality?: 'os_keychain' | 'obfuscated' | 'plaintext' | 'none'
}

export interface NeonForgeBridge {
  version: string
  config: {
    hasKey: () => Promise<boolean>
    getKeyStatus?: () => Promise<ApiKeyStatusView>
    getProvider: () => Promise<string>
    setKey: (key: string, providerId?: string, modelId?: string | null) => Promise<void>
    clearKey: () => Promise<void>
    getModel?: () => Promise<string | null>
    /** 2026-12-01：接入端点覆盖（本机网关/自建代理）——null = 接入方默认端点 */
    getBaseUrl?: () => Promise<string | null>
    setBaseUrl?: (
      url: string | null,
    ) => Promise<{ ok: boolean; url?: string | null; error?: string }>
    getWebAccess?: () => Promise<{
      enabled: boolean
      probeOk: boolean
      builtinProvider: 'ddg' | 'keenable' | null
      searchUrl: string | null
      hasSearchKey: boolean
      searchKey: string | null
      /** env/file 来源时 searchKey 为脱敏 null（应用内保存不覆盖） */
      searchKeySource?: 'env' | 'file' | 'config' | 'none'
      keenableApiKey: string | null
      hasKeenableKey: boolean
      keenableApiKeySource?: 'env' | 'file' | 'config' | 'none'
      keenablePublicTrial: boolean
    }>
    setWebAccess?: (patch: {
      enabled?: boolean
      searchUrl?: string | null
      searchKey?: string | null
      keenableApiKey?: string | null
      keenablePublicTrial?: boolean
      probe?: boolean
    }) => Promise<{
      ok: boolean
      error?: string
      config: {
        enabled: boolean
        probeOk: boolean
        builtinProvider: 'ddg' | 'keenable' | null
        searchUrl: string | null
        hasSearchKey: boolean
        searchKey: string | null
        searchKeySource?: 'env' | 'file' | 'config' | 'none'
        keenableApiKey: string | null
        hasKeenableKey: boolean
        keenableApiKeySource?: 'env' | 'file' | 'config' | 'none'
        keenablePublicTrial: boolean
      }
    }>
    listProviders: () => Promise<
      Array<{
        id: string
        label: string
        howToGetKey: { zh: string; en: string }
        docsUrl?: string
      }>
    >
  }
  gateway: {
    validate: (
      apiKey: string,
      providerId?: string,
      modelId?: string | null,
    ) => Promise<{
      ok: boolean
      error?: string
      suggestModelId?: string
      modelSource?: 'list' | 'manual' | 'fallback'
      models?: string[]
      selectedModel?: string
    }>
    activeModel?: () => Promise<{
      providerId: string
      providerLabel: string
      upstream: string
      shortName: string
      /** 2026-12-04 ADR-022 A：模型族上下文窗口（token）——压缩触发线的分母 */
      contextWindowTokens: number
    }>
    listModels?: (providerId?: string) => Promise<{
      ok: boolean
      providerId?: string
      models?: string[]
      resolved?: { flash: string; pro: string }
      source?: 'list' | 'manual' | 'fallback'
      /** 2026-11-29（P1-3-20）：/models 拉取失败原因——空 models 不等于「没有模型」 */
      listError?: string
      error?: string
    }>
    setModel?: (
      modelId: string | null,
      providerId?: string,
    ) => Promise<{
      ok: boolean
      error?: string
      active?: {
        providerId: string
        providerLabel: string
        upstream: string
        shortName: string
        /** 2026-12-04 ADR-022 A：切换后新模型的上下文窗口 */
        contextWindowTokens: number
      }
    }>
    streamChat: (opts: {
      /** 2026-11-24 审计：Key 由 main 读取，renderer 不传明文（可选仅为旧调用兼容） */
      apiKey?: string
      level?: string
      tools?: boolean
      forceTool?: boolean
      progressMode?: 'auto' | 'require-action' | 'require-advance'
      sessionId?: string
      taskId?: string
      messages: Array<{
        role: string
        content: string | null
        tool_calls?: unknown[]
        tool_call_id?: string
        reasoning_content?: string
      }>
    }) => Promise<{
      ok: boolean
      error?: string
      errorType?: 'key-invalid' | 'service' | 'unknown' | 'cancelled'
    }>
    onStreamChunk: (
      cb: (chunk: {
        type: string
        text?: string
        toolCall?: { name: string; args: Record<string, unknown> }
      }) => void,
    ) => () => void
    /** 2026-11-30（P1-3-6）：中止在途流式请求 */
    cancelStream?: () => Promise<{ ok: boolean; cancelled: boolean }>
  }
  usage: {
    summary: (
      sessionId?: string,
      taskId?: string,
    ) => Promise<{
      entries: number
      promptTokens: number
      completionTokens: number
      reasoningTokens: number
      totalTokens: number
      cost: number
      unknownCostEntries: number
      usageUnknownEntries: number
      cacheHitRate: number | null
    }>
    export: () => Promise<{ ok: boolean; path?: string; error?: string }>
  }
  budget: {
    get: () => Promise<{
      settings: BudgetSettings
      summary: {
        entries: number
        promptTokens: number
        completionTokens: number
        reasoningTokens: number
        totalTokens: number
        cost: number
        unknownCostEntries: number
        usageUnknownEntries: number
        cacheHitRate: number | null
      }
      state: { limit: number | null; spent: number; reached: boolean }
    }>
    set: (settings: BudgetSettings) => Promise<{
      ok: boolean
      error?: string
      settings?: BudgetSettings
      state?: { limit: number | null; spent: number; reached: boolean }
    }>
  }
  pricing: {
    get: () => Promise<PriceTableView>
    set: (table: PriceTableView) => Promise<{
      ok: boolean
      error?: string
      table?: PriceTableView
    }>
  }
  acceptance: {
    derive: (
      sessionId: string,
      verificationPlan: string[],
      source?: 'plan-verification' | 'user-dod' | 'manual',
    ) => Promise<AcceptanceRecord | null>
    list: (sessionId: string) => Promise<AcceptanceRecord | null>
    mark: (
      sessionId: string,
      itemId: string,
      status: 'passed' | 'failed' | 'waived',
      opts?: { evidenceRef?: string; manualReason?: string; reason?: string },
    ) => Promise<AcceptanceRecord | null>
    waive: (sessionId: string, itemId: string, reason: string) => Promise<AcceptanceRecord | null>
    applyEvidence: (sessionId: string, evidenceRefs: string[]) => Promise<AcceptanceRecord | null>
    evaluate: (sessionId: string) => Promise<GateResult | null>
    acceptEmpty: (sessionId: string) => Promise<AcceptanceRecord | null>
    clear: (sessionId: string) => Promise<void>
  }
  changeset: {
    list: (sessionId: string) => Promise<{
      id: string
      status: 'proposed' | 'reviewed' | 'applied' | 'reverted' | 'rejected' | 'conflicted'
      items: Array<{
        id: string
        path: string
        status: 'pending' | 'approved' | 'rejected' | 'applied' | 'reverted' | 'conflicted'
        baseHash: string | null
        afterHash: string | null
        snapshotRef: string | null
        reviewReason?: string
        /** P2 Flow 6（ADR-026）：写后待确认（strict 档写入——文件已落盘，待确认/拒绝回滚） */
        postWrite?: boolean
        /** 真实 diff（基线 ↔ 写后内容）；无变化/旧数据为缺省 */
        diff?: string | null
      }>
      createdAt: string
      updatedAt: string
    } | null>
    review: (
      sessionId: string,
      itemId: string,
      decision: 'approved' | 'rejected',
      reason?: string,
    ) => Promise<{ ok: boolean; error?: string }>
    revert: (sessionId: string) => Promise<{
      ok: boolean
      reverted: string[]
      conflicted: string[]
      error?: string
    }>
    clear: (sessionId: string) => Promise<void>
  }
  queue: {
    list: (sessionId: string) => Promise<QueueState>
    enqueue: (sessionId: string, title: string) => Promise<QueueResult>
    start: (sessionId: string, entryId: string) => Promise<QueueResult>
    block: (sessionId: string, entryId: string, reason: string) => Promise<QueueResult>
    resume: (sessionId: string, entryId: string) => Promise<QueueResult>
    pause: (sessionId: string, entryId: string) => Promise<QueueResult>
    complete: (sessionId: string, entryId: string) => Promise<QueueResult>
    /** 2026-11-30：完成/失败二选一（回合失败不得让队列卡在 running） */
    finish: (
      sessionId: string,
      entryId: string,
      outcome: 'completed' | 'failed',
      reason?: string,
    ) => Promise<QueueResult>
    // 2026-11-28 审计（D-1）：clear 已删——cancel 覆盖用户撤销
    cancel: (sessionId: string, entryId: string) => Promise<QueueResult>
    reorder: (sessionId: string, entryId: string, position: number) => Promise<QueueResult>
  }
  delivery: {
    applyDiff: (
      path: string,
      diff: string,
      approved?: boolean,
      sessionId?: string,
      rootPath?: string,
    ) => Promise<{ ok: boolean; file?: string; error?: string }>
    revertDiff: (
      path: string,
      sessionId?: string,
      rootPath?: string,
    ) => Promise<{ ok: boolean; error?: string }>
  }
  // S4 完成对账 V1a：系统代跑只读验证命令（可选——旧 mock/降级环境无则走纯逻辑判定）
  completion?: {
    verify: (
      commands: string[],
      rootPath?: string | null,
      files?: string[],
    ) => Promise<{
      results: Record<string, { ok: boolean; output?: string }>
      existing: string[]
    }>
  }
  workspace: {
    openFolder: () => Promise<string | null>
    listDir: (dirPath: string) => Promise<DirEntry[]>
    readFile: (
      filePath: string,
    ) => Promise<{ ok: true; content: string } | { ok: false; error: string }>
    readNotebook: (
      rootPath: string | null,
    ) => Promise<{ ok: true; content: string } | { ok: false; error: string } | null>
    initProject: (
      title: string,
    ) => Promise<{ ok: true; path: string; title: string } | { ok: false; error: string }>
    updateProjectTitle: (path: string, title: string) => Promise<{ ok: boolean; error?: string }>
  }
  chatLog: {
    log: (entry: {
      ts: string
      role: 'user' | 'assistant'
      content?: string
      toolCalls?: Array<{ name: string; status?: string }>
      error?: string
      session?: string
    }) => Promise<void>
    export: () => Promise<{ ok: boolean; path?: string; error?: string }>
  }
  // 2026-08-07 会话时间线（单会话所有步骤统一日志——用户/搭档/工具/授权/状态）
  timeline: {
    log: (evt: {
      session?: string
      type: string
      role?: 'user' | 'assistant' | 'system' | 'tool'
      detail?: Record<string, unknown>
    }) => Promise<void>
  }
  tools: NeonForgeTools
  plannedFiles: PlannedFilesApi // D3（ADR-005）：PlannedFiles 契约——权威在 main
  // BC-02 信任模式（ADR-015：三档预设——权威在 main；renderer 只读镜像 + 用户切换）
  trust: {
    get: () => Promise<TrustMode>
    set: (mode: TrustMode) => Promise<{ ok: boolean; mode: TrustMode; error?: string }>
  }
  // BC-02 权限规则（权威在 main userData；deny > allow > ask）
  permissions: {
    list: () => Promise<PermissionRuleView[]>
    set: (
      rules: PermissionRuleView[],
    ) => Promise<{ ok: boolean; rules: PermissionRuleView[]; error?: string }>
  }
  // #6 真机 2026-08-31（复验轮）：方案确认镜像——approve-files 硬序门
  session: {
    setPlanConfirmed: (v: boolean) => Promise<void>
  }
  context: {
    resolve: (
      files: string[],
    ) => Promise<{ fragments: Array<{ path: string; content: string; truncated: boolean }> }>
  }
  // 2026-11-28 审计（D-1）：rag.search 通道已删——CodeRag 走主进程内部 search 工具
  // ADR-018：问题台账 main 权威 + 加密同步目录
  problems: {
    load: () => Promise<{ problems: ProblemInstance[]; error?: string }>
    save: (
      problems: ProblemInstance[],
    ) => Promise<{ ok: boolean; problems: ProblemInstance[]; error?: string }>
    syncStatus: () => Promise<{
      deviceId: string
      folder: string | null
      lastSyncAt: string | null
      snapshotPath: string
      passphraseSource: 'env' | 'file' | 'none'
    }>
    chooseSyncFolder: () => Promise<{
      ok: boolean
      canceled?: boolean
      error?: string
      status?: ProblemSyncStatus
    }>
    setSyncFolder: (
      folder: string | null,
    ) => Promise<{ ok: boolean; error?: string; status?: ProblemSyncStatus }>
    syncNow: () => Promise<{
      ok: boolean
      error?: string
      message?: string
      syncedAt?: string
      merged?: number
      localOnly?: number
      remoteOnly?: number
      conflicts?: number
      /** ADR-018 §3：冲突摘要（id/revision/胜者）——不静默丢弃 */
      conflictDetails?: Array<{
        id: string
        localRevision: number
        remoteRevision: number
        winner: 'local' | 'remote'
      }>
      total?: number
      /** 合并后的权威台账——renderer 必须以此刷新内存态（防陈旧副本回写） */
      problems?: ProblemInstance[]
    }>
  }
  plugins: {
    list: () => Promise<Array<{ name: string; version: string; active: boolean }>>
    toggle: (name: string, active: boolean) => Promise<boolean>
  }
  extensions: {
    list: () => Promise<ExtensionInfo[]>
    toggle: (
      name: string,
      active: boolean,
    ) => Promise<{
      ok: boolean
      extension: ExtensionInfo | null
    }>
    authorize: (name: string) => Promise<{ ok: boolean; extension: ExtensionInfo | null }>
  }
  mcp: {
    config: () => Promise<{ path: string; servers: McpServerConfigView[] }>
    save: (servers: unknown) => Promise<{
      ok: boolean
      servers?: McpServerConfigView[]
      error?: string
    }>
    refresh: () => Promise<{ servers: McpServerStatus[]; configError?: string }>
    // 2026-11-28 审计（D-1）：status() 已删——refresh 的返回值含同样数据
  }
  git: {
    read: (
      action: 'status' | 'log' | 'diff' | 'branches',
      rootPath?: string,
      opts?: { path?: string; limit?: number },
    ) => Promise<{ ok: boolean; data?: unknown; error?: string }>
  }
  preheat: {
    status: () => Promise<{
      plan: { shouldPreheat: boolean; why: string; actions: string[] }
      cache: {
        standardPrefix: string
        hash: string
        history: Array<{ hash: string; at: string; hit: boolean }>
      } | null
    }>
  }
  compaction: {
    compact: (
      history: Array<{ role: string; content: string | null; reasoning_content?: string }>,
      sessionId?: string,
      opts?: { contextWindowTokens?: number; lastPromptTokens?: number | null },
    ) => Promise<
      | {
          ok: true
          summary: string
          kept: Array<{ role: string; content: string | null; reasoning_content?: string }>
          scrubbedChars?: number
          originalChars?: number
        }
      | { ok: false; error: string }
    >
  }
  /** ADR-027（Flow 8 应用生命周期）：崩溃恢复 / 上次项目 / 退出确认。
   *  可选通道——视觉页/旧 bridge 可能没有；渲染层必须容错降级（不自动恢复）。 */
  /** ADR-028（Flow 4 S11）：安装预览环境探测（只读） */
  install?: {
    env: (rootPath: string) => Promise<{
      ok: boolean
      error?: string
      hasNodeModules?: boolean
      packageManager?: 'npm' | 'pnpm' | 'yarn'
    }>
  }
  /** ADR-033（V2）：授权票据——UI 明示动作执行 approved=true 前申请 args 指纹票据（可选通道，旧 bridge 容错） */
  approval?: {
    requestTicket: (
      name: string,
      args: Record<string, unknown>,
      sessionId?: string,
    ) => Promise<{ ok: boolean; fingerprint?: string; error?: string }>
  }
  lifecycle?: {
    status: () => Promise<{ crashed: boolean; lastRoot: string | null }>
    setLastRoot: (root: string | null) => Promise<unknown>
    quitConfirm: (quit: boolean) => Promise<unknown>
    /** 退出确认请求推送；返回取消订阅 */
    onQuitRequested: (cb: (pending: number) => void) => () => void
  }
}

declare global {
  interface Window {
    neonforge: NeonForgeBridge
  }
}

export {}

// 交付包（ticket 05：产物 + 做了什么 + 验收对照 + 下一步 + 复跑）
export interface AcceptanceItem {
  label: string
  done: boolean
}
/** BC-14 验收记录（与 domain/acceptance.ts 保持结构一致） */
export interface AcceptanceRecord {
  id: string
  items: Array<{
    id: string
    label: string
    source: 'plan-verification' | 'user-dod' | 'manual'
    status: 'pending' | 'passed' | 'failed' | 'waived'
    evidenceRef?: string
    manualReason?: string
    waivedReason?: string
  }>
  createdAt: string
  updatedAt: string
}
export interface GateResult {
  verdict: 'passed' | 'failed' | 'incomplete' | 'passed-with-waivers'
  blocking: string[]
  waived: string[]
}
/** BC-11 队列条目（与 domain/taskQueue.ts 保持结构一致） */
export interface QueueEntry {
  id: string
  taskRef: string
  title: string
  status: 'queued' | 'running' | 'blocked' | 'paused' | 'completed' | 'failed' | 'cancelled'
  createdAt: string
  updatedAt: string
  blockReason?: string
  failReason?: string
}
export interface QueueState {
  entries: QueueEntry[]
}
export interface QueueResult {
  ok: boolean
  queue?: QueueState
  error?: string
}
/** BC-13 扩展视图（与 domain/extension.ts 保持结构一致） */
export interface ExtensionCapability {
  id: string
  name: string
  description: string
  risk: 'none' | 'low' | 'high'
}
export interface ExtensionInfo {
  id: string
  name: string
  version: string
  kind: 'builtin' | 'mcp' | 'git'
  status: 'registered' | 'active' | 'inactive' | 'failed'
  trust: 'builtin' | 'user-authorized' | 'untrusted'
  capabilities: ExtensionCapability[]
  active: boolean
  failureReason?: string
  authorizedAt?: string
}
export interface McpServerConfigView {
  name: string
  command: string
  args?: string[]
  cwd?: string
}
export interface McpServerStatus {
  name: string
  ok: boolean
  tools: Array<{ name: string; description?: string }>
  error?: string
}
/** BC-12 预算设置 */
export interface BudgetSettings {
  limitUsd: number | null
  pauseOnReach: boolean
}
/** BC-12 价格表（provider:model → 每百万 token 单价） */
export interface PriceTableView {
  version: string
  models: Record<
    string,
    { promptPerMillion: number; completionPerMillion: number; cacheHitPerMillion?: number }
  >
}
export interface DeliveryPackage {
  status: 'draft' | 'delivered' | 'closed'
  summary: string // 做了什么（人话摘要）
  artifacts: string[] // 产物清单
  acceptance: AcceptanceItem[] // 验收对照（对 DoD 逐项）
  nextSteps: string[] // 下一步/指导（含超出数字能力部分）
  rerunLabel?: string // 复跑入口文案
  rerunPrompt?: string // 复跑时重新发送的请求（= 用户原始需求）
  diffs?: { path: string; diff: string }[] // 开发者视图：待审核/已应用的 diff（05 执行层 A）
}

// 问题台账（ticket 06：问题 = 一等公民 + 断点续做 + 复开）
//
// 2026-12-01 全量审计 D-9 曾把 7 态收窄到 2 态（其余 5 态当时没有任何写入方）。
// 2026-12-17（ADR-030）7 态重新全部赋值：由 problemStore.deriveProblemStatus 从真实流程事实
// （待决策 kind / 方案确认位 / 运行中 / 交付包就绪 / 失败包）派生，写入方 = MainWorkspace 的
// 状态派生 effect；每个状态都有真实生产者与测试（problemStore.test.ts + ledgerStates.interaction.ts）。
export type ProblemStatus =
  | 'understanding' // 已创建/复跑，方案未确认且无待决策（分析中/被拒绝后重拟）
  | 'awaiting-plan' // 方案卡待决策（pending === 'plan'）
  | 'executing' // 方案已确认（或执行中）；含批准后继续执行
  | 'awaiting-input' // 待你操作：授权卡 / 强制澄清卡 / 旧目标卡待决策
  | 'delivered' // 交付包就绪（或解决确认卡待决策）
  | 'closed' // 交付包「确认关闭」同步（终态；复跑由 handleUserMessage 重开）
  | 'failed-recoverable' // 回合失败（失败包出现）——可重试/换方案/回滚
// 会话级状态快照（基线 §21 断点续做深度——目标/已决策/已授权/待办；2026-08-02 增强）
export interface ProblemSnapshot {
  goal: string // 目标（用户问题第一句）
  decisions: string[] // 已确认决策
  authorized: Array<{ tool: string; file: string }> // 已授权操作（2026-08-15 Q9 结构化——原 `[工具] 路径` 字符串拼接协议；旧存档 string[] 由 problemStore 迁移）
  pending: string[] // 待办/待确认
}
export interface ProblemInstance {
  id: string
  title: string // 用户的问题（第一句话）
  status: ProblemStatus
  updatedAt: string // 最近活动时间（展示）
  updatedAtIso?: string // 同步排序用 ISO 时间（旧数据缺失时回退 updatedAt）
  revision?: number // 同步冲突合并版本（ADR-018）
  deletedAt?: string // 同步 tombstone（本阶段 UI 不提供删除）
  snapshot?: ProblemSnapshot // 断点续做快照（可选——旧数据兼容）
  sessionId?: string // 2026-11-29：创建该问题的会话 ID——main 据此在关闭前查验收门禁
}

export interface ProblemSyncStatus {
  deviceId: string
  folder: string | null
  lastSyncAt: string | null
  snapshotPath: string
  passphraseSource: 'env' | 'file' | 'none'
}

// ToolRegistry（ticket 10/14）：renderer 侧工具接口（risk：none=L1 观察 / low=L3 文件操作 / high=L3 命令执行）
// 测试/演示注入通道（2026-08-15 Q10 类型化——仅测试 mock bridge 存在；产品运行时无 demo 字段）
// 2026-11-28 审计（D-2）：digitalDelivery / trustLadder / dodAlign 三块演示面板删除，对应注入位一并移除
export interface DemoBridge {
  delivery?: DeliveryPackage
  problems?: ProblemInstance[]
  recentFiles?: string[]
  /** 2026-12-04 ADR-022 F：压缩提示演示——上下文用量百分比（0 = 不提示；50+ = 提示线） */
  compactUsagePct?: number
  /** 压缩提示演示——模型上下文窗口（token；缺省 128K，与 generic-openai 一致） */
  compactWindowTokens?: number
  /** 压缩提示演示——已压缩过（提示改述为「早期对话已压缩为摘要」） */
  compacted?: boolean
}

export interface NeonForgeTools {
  list: () => Promise<
    Array<{
      name: string
      source: 'core' | 'lsp' | 'extension'
      requiresApproval: boolean
      risk: 'none' | 'low' | 'high'
    }>
  >
  execute: (
    name: string,
    args: Record<string, unknown>,
    opts?: {
      approved?: boolean
      approvalSource?: 'user' | 'auto' | 'delegate' | 'quick'
      rootPath?: string
      sessionId?: string
    },
  ) => Promise<{
    ok: boolean
    // 2026-12-01 审计 P2：原为 `{file?;snapshot?} | unknown`——联合里的 unknown 吞掉
    // 整个形状，类型等于没有。运行时两种形态：read/search 等返回文本（string），
    // write/edit 返回 {file, snapshot}（落盘与回滚依据）。消费方 useChatStream /
    // useToolApproval 两种都处理（typeof === 'string' 分支），据此显式列出。
    data?: string | { file?: string; snapshot?: boolean }
    error?: string
    needApproval?: boolean
    policy?: boolean
  }>
  revert: (filePath: string, sessionId?: string) => Promise<{ ok: boolean; error?: string }>
  // ticket 14 可撤销：停止当前活动命令（bash 高危——任何时刻可停，不卡死）
  cancel: () => Promise<{ ok: boolean; error?: string }>
}

// D3（ADR-005）：PlannedFiles 契约——权威在 main（落盘 userData——批准事实跨重启）；
// renderer 保留镜像（同步渲染/判定），写操作经此同步 main（取代 files-approved/-reset）
interface PlannedFilesApi {
  load: () => Promise<{ files: string[]; approved: boolean }>
  add: (files: string[]) => Promise<{ files: string[]; approved: boolean }>
  /** ADR-015：方案确认同步清单（planConfirmed；不置 approve-files 的 approved） */
  addPlan: (
    files: string[],
  ) => Promise<{ files: string[]; approved: boolean; planConfirmed: boolean }>
  reset: () => Promise<{ files: string[]; approved: boolean }>
  /** P3a / ADR-024：新任务边界原子同步（reset+新清单+确认位一次落盘——消灭三次 IPC 窗口） */
  resetTaskPlan?: (
    files: string[],
  ) => Promise<{ files: string[]; approved: boolean; planConfirmed: boolean }>
  /** P3a / ADR-024：方案拒绝——保留清单存档、撤销确认位 */
  unconfirmPlan?: () => Promise<{ files: string[]; approved: boolean; planConfirmed: boolean }>
}

/** BC-02 权限规则视图（与 main tools.ts PermissionRule 保持结构一致） */
export interface PermissionRuleView {
  action: 'allow' | 'deny' | 'ask'
  tool: string
  specifier: string
}

/** BC-02 信任模式（与 domain/trustMode.ts 保持结构一致——ADR-015） */
export type TrustMode = 'strict' | 'standard' | 'delegated'
