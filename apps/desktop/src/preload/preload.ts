import { contextBridge, ipcRenderer } from 'electron'

// D3（ADR-005）：PlannedFiles 契约载荷（main plannedFilesStore 最小契约）
interface PlannedFilesPayload {
  files: string[]
  approved: boolean
}

// BC-02 权限规则载荷（main permissionRulesStore；空 specifier = 该工具全部参数）
interface PermissionRuleView {
  action: 'allow' | 'deny' | 'ask'
  tool: string
  specifier: string
}

// ADR-018：问题台账同步载荷（main 权威；snapshot 结构透传）
interface ProblemLedgerView {
  id: string
  title: string
  status: string
  updatedAt: string
  updatedAtIso?: string
  revision?: number
  deletedAt?: string
  // 2026-11-29 审计修复（P1-3-1）：验收门禁在 main 关闭前按此查 acceptanceStore。
  // 漏了这个字段，renderer 创建的 sessionId 就会在类型层被「看不见」——门禁读不到数据只能放行。
  sessionId?: string
  snapshot?: {
    goal: string
    decisions: string[]
    authorized: Array<{ tool: string; file: string }>
    pending: string[]
  }
}

// bridge：gateway + config + workspace（IPC 收敛，renderer 不直接碰 node/electron）
contextBridge.exposeInMainWorld('neonforge', {
  version: process.env.npm_package_version ?? '0.1.0',
  config: {
    hasKey: () => ipcRenderer.invoke('config:has-key'),
    getKeyStatus: () =>
      ipcRenderer.invoke('config:key-status') as Promise<{
        source: 'env' | 'file' | 'encrypted' | 'plaintext' | 'none'
        storedAt: string | null
        plaintextCopy: boolean
        rotateRecommended: boolean
      }>,
    getProvider: () => ipcRenderer.invoke('config:get-provider'),
    setKey: (key: string, providerId?: string, modelId?: string | null) =>
      ipcRenderer.invoke('config:set-key', key, providerId, modelId),
    clearKey: () => ipcRenderer.invoke('config:clear-key'),
    listProviders: () => ipcRenderer.invoke('config:list-providers'),
    getModel: () => ipcRenderer.invoke('config:get-model'),
    // 2026-12-01：接入端点覆盖（本机网关/自建代理）——null = 使用接入方默认端点
    getBaseUrl: () => ipcRenderer.invoke('config:get-base-url') as Promise<string | null>,
    setBaseUrl: (url: string | null) =>
      ipcRenderer.invoke('config:set-base-url', { url }) as Promise<{
        ok: boolean
        url?: string | null
        error?: string
      }>,
    getWebAccess: () => ipcRenderer.invoke('config:get-web-access'),
    setWebAccess: (patch: {
      enabled?: boolean
      searchUrl?: string | null
      searchKey?: string | null
      keenableApiKey?: string | null
      keenablePublicTrial?: boolean
      probe?: boolean
    }) => ipcRenderer.invoke('config:set-web-access', patch),
  },
  gateway: {
    validate: (apiKey: string, providerId?: string, modelId?: string | null) =>
      ipcRenderer.invoke('gateway:validate', apiKey, providerId, modelId),
    activeModel: () =>
      ipcRenderer.invoke('gateway:active-model') as Promise<{
        providerId: string
        providerLabel: string
        upstream: string
        shortName: string
        /** 2026-12-04 ADR-022 A：模型族上下文窗口（token）——压缩触发线的分母 */
        contextWindowTokens: number
      }>,
    listModels: (providerId?: string) =>
      ipcRenderer.invoke('gateway:list-models', { providerId }) as Promise<{
        ok: boolean
        providerId?: string
        models?: string[]
        resolved?: { flash: string; pro: string }
        source?: 'list' | 'manual' | 'fallback'
        /** 2026-11-29（P1-3-20）：/models 拉取失败原因——空 models 不等于「没有模型」 */
        listError?: string
        error?: string
      }>,
    setModel: (modelId: string | null, providerId?: string) =>
      ipcRenderer.invoke('gateway:set-model', { modelId, providerId }) as Promise<{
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
      }>,
    streamChat: (opts: {
      // 2026-11-24 审计：Key 由 main 读取，renderer 不传明文（旧字段保留可选仅为兼容）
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
    }) => ipcRenderer.invoke('gateway:stream-chat', opts),
    onStreamChunk: (
      cb: (chunk: {
        type: string
        text?: string
        toolCall?: { name: string; args: Record<string, unknown> }
      }) => void,
    ) => {
      const listener = (
        _e: unknown,
        chunk: {
          type: string
          text?: string
          toolCall?: { name: string; args: Record<string, unknown> }
        },
      ) => cb(chunk)
      ipcRenderer.on('gateway:stream-chunk', listener)
      return () => ipcRenderer.removeListener('gateway:stream-chunk', listener)
    },
    /** 2026-11-30（P1-3-6）：中止在途流式请求——停止按钮必须真的让 main 停（不再计费） */
    cancelStream: () => ipcRenderer.invoke('gateway:cancel-stream'),
  },
  usage: {
    summary: (sessionId?: string, taskId?: string) =>
      ipcRenderer.invoke('usage:summary', sessionId, taskId),
    export: () =>
      ipcRenderer.invoke('usage:export') as Promise<{
        ok: boolean
        path?: string
        error?: string
      }>,
  },
  budget: {
    get: () =>
      ipcRenderer.invoke('budget:get') as Promise<{
        settings: { limitUsd: number | null; pauseOnReach: boolean }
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
      }>,
    set: (settings: unknown) =>
      ipcRenderer.invoke('budget:set', settings) as Promise<{
        ok: boolean
        error?: string
        settings?: { limitUsd: number | null; pauseOnReach: boolean }
        state?: { limit: number | null; spent: number; reached: boolean }
      }>,
  },
  pricing: {
    get: () =>
      ipcRenderer.invoke('pricing:get') as Promise<{
        version: string
        models: Record<
          string,
          { promptPerMillion: number; completionPerMillion: number; cacheHitPerMillion?: number }
        >
      }>,
    set: (table: unknown) =>
      ipcRenderer.invoke('pricing:set', table) as Promise<{
        ok: boolean
        error?: string
        table?: {
          version: string
          models: Record<string, { promptPerMillion: number; completionPerMillion: number }>
        }
      }>,
  },
  acceptance: {
    derive: (
      sessionId: string,
      verificationPlan: string[],
      source?: 'plan-verification' | 'user-dod' | 'manual',
    ) => ipcRenderer.invoke('acceptance:derive', { sessionId, verificationPlan, source }),
    list: (sessionId: string) => ipcRenderer.invoke('acceptance:list', sessionId),
    mark: (
      sessionId: string,
      itemId: string,
      status: 'passed' | 'failed' | 'waived',
      opts?: { evidenceRef?: string; manualReason?: string; reason?: string },
    ) => ipcRenderer.invoke('acceptance:mark', { sessionId, itemId, status, ...opts }),
    waive: (sessionId: string, itemId: string, reason: string) =>
      ipcRenderer.invoke('acceptance:waive', { sessionId, itemId, reason }),
    applyEvidence: (sessionId: string, evidenceRefs: string[]) =>
      ipcRenderer.invoke('acceptance:apply-evidence', { sessionId, evidenceRefs }),
    evaluate: (sessionId: string) => ipcRenderer.invoke('acceptance:evaluate', sessionId),
    acceptEmpty: (sessionId: string) => ipcRenderer.invoke('acceptance:accept-empty', sessionId),
    clear: (sessionId: string) => ipcRenderer.invoke('acceptance:clear', sessionId),
  },
  changeset: {
    list: (sessionId: string) => ipcRenderer.invoke('changeset:list', sessionId),
    review: (
      sessionId: string,
      itemId: string,
      decision: 'approved' | 'rejected',
      reason?: string,
    ) =>
      ipcRenderer.invoke('changeset:review', { sessionId, itemId, decision, reason }) as Promise<{
        ok: boolean
        error?: string
      }>,
    revert: (sessionId: string) =>
      ipcRenderer.invoke('changeset:revert', sessionId) as Promise<{
        ok: boolean
        reverted: string[]
        conflicted: string[]
        error?: string
      }>,
    clear: (sessionId: string) => ipcRenderer.invoke('changeset:clear', sessionId),
  },
  queue: {
    list: (sessionId: string) => ipcRenderer.invoke('queue:list', sessionId),
    enqueue: (sessionId: string, title: string) =>
      ipcRenderer.invoke('queue:enqueue', { sessionId, title }),
    start: (sessionId: string, entryId: string) =>
      ipcRenderer.invoke('queue:start', { sessionId, entryId }),
    block: (sessionId: string, entryId: string, reason: string) =>
      ipcRenderer.invoke('queue:block', { sessionId, entryId, reason }),
    resume: (sessionId: string, entryId: string) =>
      ipcRenderer.invoke('queue:resume', { sessionId, entryId }),
    pause: (sessionId: string, entryId: string) =>
      ipcRenderer.invoke('queue:pause', { sessionId, entryId }),
    complete: (sessionId: string, entryId: string) =>
      ipcRenderer.invoke('queue:complete', { sessionId, entryId }),
    // 2026-11-30 审计修复：finish = 完成/失败二选一。原来只有 complete，回合失败时队列卡在
    // running（UI 有「失败」标签却永远写不出来，且占用并发位）。
    finish: (
      sessionId: string,
      entryId: string,
      outcome: 'completed' | 'failed',
      reason?: string,
    ) => ipcRenderer.invoke('queue:finish', { sessionId, entryId, outcome, reason }),
    // 2026-11-28 审计（D-1）：删 queue.clear——无 UI 语义（cancel 已覆盖用户撤销）。
    cancel: (sessionId: string, entryId: string) =>
      ipcRenderer.invoke('queue:cancel', { sessionId, entryId }),
    reorder: (sessionId: string, entryId: string, position: number) =>
      ipcRenderer.invoke('queue:reorder', { sessionId, entryId, position }),
  },
  delivery: {
    applyDiff: (
      path: string,
      diff: string,
      approved?: boolean,
      sessionId?: string,
      rootPath?: string,
    ) =>
      ipcRenderer.invoke('delivery:apply-diff', {
        path,
        diff,
        approved: approved ?? false,
        sessionId,
        rootPath,
      }) as Promise<{ ok: boolean; file?: string; error?: string }>,
    revertDiff: (path: string, sessionId?: string, rootPath?: string) =>
      ipcRenderer.invoke('delivery:revert-diff', { path, sessionId, rootPath }) as Promise<{
        ok: boolean
        error?: string
      }>,
  },
  // S4 完成对账 V1a：系统代跑只读验证命令（main 侧 fail-closed——非只读不执行）
  completion: {
    // V1b+：返回代跑结果 + 计划清单文件的存在性（bash 途径产出也认定已产出）
    verify: (commands: string[], rootPath?: string | null, files?: string[]) =>
      ipcRenderer.invoke('completion:verify', {
        commands,
        rootPath: rootPath ?? null,
        files: files ?? [],
      }) as Promise<{
        results: Record<string, { ok: boolean; output?: string }>
        existing: string[]
      }>,
  },
  workspace: {
    openFolder: () => ipcRenderer.invoke('workspace:open-folder') as Promise<string | null>,
    listDir: (dirPath: string) =>
      ipcRenderer.invoke('workspace:list-dir', dirPath) as Promise<
        Array<{ name: string; path: string; kind: 'file' | 'dir' }>
      >,
    readFile: (filePath: string) =>
      ipcRenderer.invoke('workspace:read-file', filePath) as Promise<
        { ok: true; content: string } | { ok: false; error: string }
      >,
    readNotebook: (rootPath: string | null) =>
      ipcRenderer.invoke('workspace:read-notebook', rootPath) as Promise<
        { ok: true; content: string } | { ok: false; error: string } | null
      >,
    initProject: (title: string) =>
      ipcRenderer.invoke('workspace:init-project', title) as Promise<
        { ok: true; path: string; title: string } | { ok: false; error: string }
      >,
    updateProjectTitle: (path: string, title: string) =>
      ipcRenderer.invoke('workspace:update-project-title', path, title) as Promise<{
        ok: boolean
        error?: string
      }>,
  },
  // 2026-08-04：对话日志（自动记录 + 导出）
  chatLog: {
    log: (entry: {
      ts: string
      role: 'user' | 'assistant'
      content?: string
      toolCalls?: Array<{ name: string; status?: string }>
      session?: string
    }) => ipcRenderer.invoke('chat:log', entry) as Promise<void>,
    export: () =>
      ipcRenderer.invoke('chat:export') as Promise<{ ok: boolean; path?: string; error?: string }>,
  },
  // 2026-08-07 会话时间线（单会话所有步骤统一日志——用户/搭档/工具/授权/状态——分析一步到位）
  timeline: {
    log: (evt: {
      session?: string
      type: string
      role?: 'user' | 'assistant' | 'system' | 'tool'
      detail?: Record<string, unknown>
    }) => ipcRenderer.invoke('timeline:log', evt) as Promise<void>,
    // 2026-11-28 审计（D-1）：timeline.query 通道已删——timeline 是只写审计存储，
    // 消费方是人/分析工具而非 renderer（查询经 JSONL 文件直接读取）。
  },
  tools: {
    list: () =>
      ipcRenderer.invoke('tools:list') as Promise<
        Array<{
          name: string
          source: 'core' | 'lsp' | 'extension'
          requiresApproval: boolean
          risk: 'none' | 'low' | 'high'
        }>
      >,
    execute: (
      name: string,
      args: Record<string, unknown>,
      opts?: {
        approved?: boolean
        approvalSource?: 'user' | 'auto' | 'delegate'
        rootPath?: string
        sessionId?: string
      },
    ) =>
      ipcRenderer.invoke('tools:execute', {
        name,
        args,
        approved: opts?.approved ?? false,
        approvalSource: opts?.approvalSource,
        rootPath: opts?.rootPath,
        sessionId: opts?.sessionId,
      }) as Promise<{
        ok: boolean
        data?: unknown
        error?: string
        needApproval?: boolean
        policy?: boolean
      }>,
    revert: (filePath: string, sessionId?: string) =>
      ipcRenderer.invoke('tools:revert', { path: filePath, sessionId }) as Promise<{
        ok: boolean
        error?: string
      }>,
    // ticket 14 可撤销：停止当前活动命令（bash 高危——任何时刻可停）
    cancel: () => ipcRenderer.invoke('tools:cancel') as Promise<{ ok: boolean; error?: string }>,
  },
  // ADR-028（Flow 4 S11）：安装预览环境探测（只读；node_modules / 包管理器）
  install: {
    env: (rootPath: string) =>
      ipcRenderer.invoke('install:env', rootPath) as Promise<{
        ok: boolean
        error?: string
        hasNodeModules?: boolean
        packageManager?: 'npm' | 'pnpm' | 'yarn'
      }>,
  },
  // ADR-033（V2）：授权票据——UI 明示动作（安装预览等）在执行 approved=true 前申请 args 指纹票据
  approval: {
    requestTicket: (name: string, args: Record<string, unknown>, sessionId?: string) =>
      ipcRenderer.invoke('approval:request-ticket', { name, args, sessionId }) as Promise<{
        ok: boolean
        fingerprint?: string
        error?: string
      }>,
  },
  // D3（ADR-005）：PlannedFiles 三件套契约（权威在 main——落盘 userData；取代 files-approved/-reset）
  plannedFiles: {
    load: () => ipcRenderer.invoke('planned-files:load') as Promise<PlannedFilesPayload>,
    add: (files: string[]) =>
      ipcRenderer.invoke('planned-files:add', files) as Promise<PlannedFilesPayload>,
    // ADR-015：方案确认同步（planConfirmed——不改变 approve-files 的 approved 事实）
    addPlan: (files: string[]) =>
      ipcRenderer.invoke('planned-files:sync-plan', files) as Promise<
        PlannedFilesPayload & { planConfirmed: boolean }
      >,
    reset: () => ipcRenderer.invoke('planned-files:reset') as Promise<PlannedFilesPayload>,
    // P3a / ADR-024：新任务边界原子同步（reset+新清单+确认位一次落盘）
    resetTaskPlan: (files: string[]) =>
      ipcRenderer.invoke('planned-files:reset-task-plan', files) as Promise<
        PlannedFilesPayload & { planConfirmed: boolean }
      >,
    // P3a / ADR-024：方案拒绝——保留清单存档、撤销确认位
    unconfirmPlan: () =>
      ipcRenderer.invoke('planned-files:unconfirm-plan') as Promise<
        PlannedFilesPayload & { planConfirmed: boolean }
      >,
  },
  // BC-02 信任模式（ADR-015：三档预设——authority 在 main userData；trustPolicyStore）
  trust: {
    get: () => ipcRenderer.invoke('trust:get') as Promise<'strict' | 'standard' | 'delegated'>,
    set: (mode: 'strict' | 'standard' | 'delegated') =>
      ipcRenderer.invoke('trust:set', { mode }) as Promise<{
        ok: boolean
        mode: 'strict' | 'standard' | 'delegated'
        error?: string
      }>,
  },
  // BC-02 权限规则（authority 在 main userData；deny > allow > ask）
  permissions: {
    list: () => ipcRenderer.invoke('permissions:list') as Promise<PermissionRuleView[]>,
    set: (rules: PermissionRuleView[]) =>
      ipcRenderer.invoke('permissions:set', { rules }) as Promise<{
        ok: boolean
        rules: PermissionRuleView[]
        error?: string
      }>,
  },
  // #6 真机 2026-08-31（复验轮）：方案确认布尔镜像——approve-files 硬序门（main 侧 planConfirmedRef）
  session: {
    setPlanConfirmed: (v: boolean) =>
      ipcRenderer.invoke('session:plan-confirmed', v) as Promise<void>,
  },
  context: {
    resolve: (files: string[]) =>
      ipcRenderer.invoke('context:resolve', { files }) as Promise<{
        fragments: Array<{ path: string; content: string; truncated: boolean }>
      }>,
  },
  // 2026-11-28 审计（D-1）：rag 通道已删——CodeRag 走主进程内部 search 工具。
  problems: {
    load: () =>
      ipcRenderer.invoke('problems:load') as Promise<{
        problems: ProblemLedgerView[]
        error?: string
      }>,
    save: (problems: ProblemLedgerView[]) =>
      ipcRenderer.invoke('problems:save', { problems }) as Promise<{
        ok: boolean
        problems: ProblemLedgerView[]
        error?: string
      }>,
    syncStatus: () =>
      ipcRenderer.invoke('problems:sync-status') as Promise<{
        deviceId: string
        folder: string | null
        lastSyncAt: string | null
        snapshotPath: string
        passphraseSource: 'env' | 'file' | 'none'
      }>,
    chooseSyncFolder: () =>
      ipcRenderer.invoke('problems:choose-sync-folder') as Promise<{
        ok: boolean
        canceled?: boolean
        error?: string
        status?: {
          deviceId: string
          folder: string | null
          lastSyncAt: string | null
          snapshotPath: string
          passphraseSource: 'env' | 'file' | 'none'
        }
      }>,
    setSyncFolder: (folder: string | null) =>
      ipcRenderer.invoke('problems:set-sync-folder', { folder }) as Promise<{
        ok: boolean
        error?: string
        status?: {
          deviceId: string
          folder: string | null
          lastSyncAt: string | null
          snapshotPath: string
          passphraseSource: 'env' | 'file' | 'none'
        }
      }>,
    syncNow: () =>
      ipcRenderer.invoke('problems:sync-now') as Promise<{
        ok: boolean
        error?: string
        message?: string
        syncedAt?: string
        merged?: number
        localOnly?: number
        remoteOnly?: number
        conflicts?: number
        conflictDetails?: Array<{
          id: string
          localRevision: number
          remoteRevision: number
          winner: 'local' | 'remote'
        }>
        total?: number
        problems?: ProblemLedgerView[]
      }>,
  },
  plugins: {
    list: () =>
      ipcRenderer.invoke('plugins:list') as Promise<
        Array<{ name: string; version: string; active: boolean }>
      >,
    toggle: (name: string, active: boolean) =>
      ipcRenderer.invoke('plugins:toggle', { name, active }) as Promise<boolean>,
  },
  extensions: {
    list: () =>
      ipcRenderer.invoke('extensions:list') as Promise<
        Array<{
          id: string
          name: string
          version: string
          kind: 'builtin' | 'mcp' | 'git'
          status: 'registered' | 'active' | 'inactive' | 'failed'
          trust: 'builtin' | 'user-authorized' | 'untrusted'
          capabilities: Array<{
            id: string
            name: string
            description: string
            risk: 'none' | 'low' | 'high'
          }>
          active: boolean
          failureReason?: string
        }>
      >,
    toggle: (name: string, active: boolean) =>
      ipcRenderer.invoke('extensions:toggle', { name, active }),
    authorize: (name: string) => ipcRenderer.invoke('extensions:authorize', name),
  },
  mcp: {
    config: () =>
      ipcRenderer.invoke('mcp:config') as Promise<{
        path: string
        servers: Array<{ name: string; command: string; args?: string[]; cwd?: string }>
      }>,
    save: (servers: unknown) => ipcRenderer.invoke('mcp:save', servers),
    refresh: () =>
      ipcRenderer.invoke('mcp:refresh') as Promise<{
        servers: Array<{
          name: string
          ok: boolean
          tools: Array<{ name: string; description?: string }>
          error?: string
        }>
        configError?: string
      }>,
    // 2026-11-28 审计（D-1）：mcp.status 通道已删——SettingsPanel 用 refresh 的返回值。
  },
  git: {
    read: (
      action: 'status' | 'log' | 'diff' | 'branches',
      rootPath?: string,
      opts?: { path?: string; limit?: number },
    ) =>
      ipcRenderer.invoke('git:read', { action, rootPath, ...opts }) as Promise<{
        ok: boolean
        data?: unknown
        error?: string
      }>,
  },
  preheat: {
    status: () =>
      ipcRenderer.invoke('preheat:status') as Promise<{
        plan: { shouldPreheat: boolean; why: string; actions: string[] }
        cache: {
          standardPrefix: string
          hash: string
          history: Array<{ hash: string; at: string; hit: boolean }>
        } | null
      }>,
  },
  compaction: {
    compact: (
      history: Array<{ role: string; content: string | null; reasoning_content?: string }>,
      sessionId?: string,
      opts?: { contextWindowTokens?: number; lastPromptTokens?: number | null },
    ) =>
      ipcRenderer.invoke('compaction:compact', {
        history,
        sessionId,
        contextWindowTokens: opts?.contextWindowTokens,
        lastPromptTokens: opts?.lastPromptTokens,
      }) as Promise<
        | {
            ok: true
            summary: string
            kept: Array<{ role: string; content: string | null; reasoning_content?: string }>
            scrubbedChars?: number
            originalChars?: number
          }
        | { ok: false; error: string }
      >,
  },
  // ADR-027（Flow 8 应用生命周期）：恢复状态 / 上次项目上报 / 退出确认
  lifecycle: {
    status: () =>
      ipcRenderer.invoke('lifecycle:status') as Promise<{
        crashed: boolean
        lastRoot: string | null
      }>,
    setLastRoot: (root: string | null) => ipcRenderer.invoke('lifecycle:set-last-root', { root }),
    quitConfirm: (quit: boolean) => ipcRenderer.invoke('lifecycle:quit-confirm', { quit }),
    /** 退出确认请求推送（主进程拦截关窗/退出时发；pending = 未决变更数） */
    onQuitRequested: (cb: (pending: number) => void) => {
      const listener = (_e: unknown, payload: { pending?: unknown }) =>
        cb(typeof payload?.pending === 'number' ? payload.pending : 0)
      ipcRenderer.on('lifecycle:quit-requested', listener)
      return () => ipcRenderer.removeListener('lifecycle:quit-requested', listener)
    },
  },
})
