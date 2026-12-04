// 2026-12-04 ADR-022：对话压缩策略重构——token 预算触发、压缩输入裁剪、回合边界保留。
//
// 旧实现（src/main/compact.ts）的三个问题（ADR-022 Context）：
//   ① 条数是事实上的触发条件（100 条 ≈ 1M 窗口的 5% 就压）；
//   ② 压缩输入含大量对摘要无价值的信息（read 全文、能力 JSON、只读排查流水）；
//   ③ 尾部按条数切可能打头是 tool 消息 → 孤立 tool_call_id → OpenAI 兼容接口 400。
//
// 本文件是纯函数层（domain）——renderer 与 main 共同导入，L1 可测。
// main 侧 `compaction.shouldCompact` 改为消费本文件的 `shouldCompactHistory`。

// ─────────────────────────────────────────────────────────────────────────
// 1. token 估算
// ─────────────────────────────────────────────────────────────────────────

/** 各模型族的上下文窗口（token）。ADR-022 A：由 ModelProfile 声明，压缩页消费。 */
export const CONTEXT_WINDOW_TOKENS = {
  'deepseek-v4': 1_000_000,
  'generic-openai': 128_000,
} as const

/** 触发线：估算 ≥ 窗口的 60%（为输出与工具结果留余量）。1M → 600K；128K → 76.8K */
export const COMPACT_TRIGGER_RATIO = 0.6
/** 保留预算：窗口的 25%（1M → 250K 原始消息；128K → 32K） */
export const COMPACT_KEEP_RATIO = 0.25
/** 纯防呆条数上限（不是语义触发——防异常长消息数组把内存/请求撑爆） */
export const COMPACT_HARD_MSG_LIMIT = 800

/** 单条消息固定开销估算（role/content 结构、tool 消息的 id 字段等） */
const PER_MESSAGE_OVERHEAD = 4

/**
 * 估算单段文本的 token 数（近似，非精确计量——真实用量由 main 侧 promptTokens 校准）。
 *
 * - CJK（汉字、假名、韩文、CJK 标点）≈ 1 token/字（DeepSeek tokenizer 对中文大致如此）；
 * - ASCII 可打印字符 ≈ 1 token/4 字符（英文平均 3.5–4；JSON/代码偏密，取 4 保守）；
 * - 其余（空白、控制符）按 1 token/4 字符计。
 */
export function estimateTextTokens(text: string | null | undefined): number {
  if (!text) return 0
  let cjk = 0
  let ascii = 0
  let other = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if (
      (cp >= 0x4e00 && cp <= 0x9fff) || // CJK 统一表意
      (cp >= 0x3040 && cp <= 0x30ff) || // 日文
      (cp >= 0xac00 && cp <= 0xd7af) || // 韩文
      (cp >= 0x3000 && cp <= 0x303f) // CJK 标点
    ) {
      cjk++
    } else if (cp >= 0x20 && cp <= 0x7e) {
      ascii++
    } else {
      other++
    }
  }
  return cjk + Math.ceil((ascii + other) / 4)
}

type HistoryLike = { role: string; content: string | null; tool_calls?: unknown[] }

/** tool_calls 的 token 估算（function.arguments 是 JSON 字符串——按 1 token/3 字符，JSON 比英文密） */
function estimateToolCallsTokens(toolCalls: unknown[]): number {
  return Math.ceil(JSON.stringify(toolCalls).length / 3)
}

/** 历史消息的 token 估算（content + 工具调用参数；reasoning_content 不进请求不计） */
export function estimateHistoryTokens(history: ReadonlyArray<HistoryLike>): number {
  let total = 0
  for (const m of history) {
    total += PER_MESSAGE_OVERHEAD
    total += estimateTextTokens(m.content)
    if (m.tool_calls && m.tool_calls.length > 0) total += estimateToolCallsTokens(m.tool_calls)
  }
  return total
}

// ─────────────────────────────────────────────────────────────────────────
// 2. 触发判定（token 预算制）
// ─────────────────────────────────────────────────────────────────────────

export interface CompactTriggerInput {
  history: ReadonlyArray<HistoryLike>
  /** 模型上下文窗口（token）；未声明时按 generic-openai 128K */
  contextWindowTokens?: number
  /** main 侧最近一次真实 promptTokens 校准（可选——与估算取大） */
  lastPromptTokens?: number | null
}

export interface CompactTriggerVerdict {
  shouldCompact: boolean
  estimatedTokens: number
  /** 触发线（窗口 × 60%） */
  triggerTokens: number
  reason: 'tokens' | 'hard-limit' | 'ok'
}

/** token 预算触发判定（替代旧 `history.length > 100 || chars > 200K`） */
export function shouldCompactHistory(input: CompactTriggerInput): CompactTriggerVerdict {
  const window = input.contextWindowTokens ?? CONTEXT_WINDOW_TOKENS['generic-openai']
  const triggerTokens = Math.floor(window * COMPACT_TRIGGER_RATIO)
  const estimated = Math.max(
    estimateHistoryTokens(input.history),
    input.lastPromptTokens && input.lastPromptTokens > 0 ? input.lastPromptTokens : 0,
  )
  if (input.history.length > COMPACT_HARD_MSG_LIMIT) {
    return { shouldCompact: true, estimatedTokens: estimated, triggerTokens, reason: 'hard-limit' }
  }
  if (estimated >= triggerTokens) {
    return { shouldCompact: true, estimatedTokens: estimated, triggerTokens, reason: 'tokens' }
  }
  return { shouldCompact: false, estimatedTokens: estimated, triggerTokens, reason: 'ok' }
}

// ─────────────────────────────────────────────────────────────────────────
// 3. 压缩输入裁剪（scrubForCompaction）
// ─────────────────────────────────────────────────────────────────────────

export interface ScrubbedHistoryItem {
  role: string
  content: string | null
}

/** 决策点工具——完整保留调用与参数（体量小、信息关键） */
const DECISION_TOOLS = new Set(['propose_goal', 'propose_plan', 'report_completion', 'ask_user'])
/** 写/改工具——保留文件路径与改动摘要 */
const MUTATION_TOOLS = new Set(['write', 'edit'])
/** 只读排查工具——压成「排查了 X」 */
const READONLY_TOOLS = new Set([
  'read',
  'search',
  'find_definition',
  'find_references',
  'get_type_info',
  'get_diagnostics',
  'get_imports',
  'get_call_chain',
  'check-capability',
  'check-server',
])

/** tool 结果压缩上限（字符）——长输出只留开头，够摘要模型判断「做了什么/成没成」 */
const TOOL_RESULT_KEEP_CHARS = 200

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length <= n ? t : t.slice(0, n) + '…'
}

/** 从工具调用参数里取可读摘要（不整段 JSON） */
function argsSummary(args: Record<string, unknown> | undefined): string {
  if (!args || typeof args !== 'object') return ''
  const cmd = args.command
  if (typeof cmd === 'string' && cmd) return clip(cmd, 120)
  const path = args.path ?? args.file
  if (typeof path === 'string' && path) {
    const oldT = typeof args.old === 'string' ? clip(args.old, 40) : ''
    const newT = typeof args.new === 'string' ? clip(args.new, 40) : ''
    return oldT ? `${path}（改「${oldT}」→「${newT}」）` : String(path)
  }
  const q = args.query
  if (typeof q === 'string' && q) return clip(q, 80)
  const statement = args.statement
  if (typeof statement === 'string' && statement) return clip(statement, 120)
  return ''
}

/**
 * 把 tool 结果裁剪成一句可摘要的结论（ADR-022 B）：
 * - 能力/会话检测 JSON → 只留「齐备」或「缺失 X」；
 * - 只读排查长输出（文件正文、命中列表）→ 只留首行 + 长度；
 * - 一般结果 → 首行 + 前 200 字。
 */
function scrubToolResult(name: string, raw: string): string {
  const r = raw.trim()
  if (!r) return '（空结果）'
  if (r.startsWith('{')) {
    try {
      const j = JSON.parse(r) as Record<string, unknown>
      const missing = j.missing
      if (Array.isArray(missing)) {
        return missing.length
          ? `能力缺失：${missing.slice(0, 6).map(String).join('、')}`
          : '能力检测：全部齐备'
      }
      const ok = j.ok
      if (typeof ok === 'boolean') {
        return ok ? `成功` : `失败（${clip(String(j.error ?? ''), 80)}）`
      }
      if (typeof j.port === 'number') return `端口 ${j.port}`
      return clip(r, TOOL_RESULT_KEEP_CHARS)
    } catch {
      /* 非 JSON——按文本处理 */
    }
  }
  const firstLine = r.split('\n').find((l) => l.trim()) ?? ''
  if (READONLY_TOOLS.has(name)) {
    return `（内容 ${r.length} 字，首行：${clip(firstLine, TOOL_RESULT_KEEP_CHARS)}）`
  }
  return clip(firstLine, TOOL_RESULT_KEEP_CHARS)
}

interface ScrubInputItem {
  role: string
  content: string | null
  tool_calls?: ReadonlyArray<{ id?: string; function?: { name?: string; arguments?: string } }>
  tool_call_id?: string
}

/**
 * 压缩输入裁剪（ADR-022 B）——对摘要无价值的长输出压成一句，其余原样。
 *
 * 保留策略：
 * - 用户消息：**完整保留**（澄清回答 = 用户偏好来源）；
 * - 决策点工具（propose_goal/plan/report_completion/ask_user）：完整参数（体量小、关键）；
 * - 写/改工具：保留「工具名 + 文件路径 + 改动摘要」；
 * - 只读排查：结果压成「（内容 N 字，首行：…）」类摘要；
 * - assistant 正文：完整保留（模型的表态与承诺是摘要素材）。
 *
 * 本函数只服务于**摘要请求输入**——真正发给模型的 kept 区间不做裁剪。
 */
export function scrubForCompaction(history: ReadonlyArray<ScrubInputItem>): {
  items: ScrubbedHistoryItem[]
  scrubbedChars: number
  originalChars: number
} {
  // tool_call_id → 工具名（tool 消息只带 id 不带名）
  const callNames = new Map<string, string>()
  for (const m of history) {
    for (const c of m.tool_calls ?? []) {
      if (c.id && c.function?.name) callNames.set(c.id, c.function.name)
    }
  }
  let originalChars = 0
  let scrubbedChars = 0
  const out: ScrubbedHistoryItem[] = []
  for (const m of history) {
    originalChars += (m.content ?? '').length
    for (const c of m.tool_calls ?? []) originalChars += (c.function?.arguments ?? '').length

    if (m.role === 'tool') {
      const name = callNames.get(m.tool_call_id ?? '') ?? 'tool'
      const scrubbed = `[${name} 结果] ${scrubToolResult(name, m.content ?? '')}`
      scrubbedChars += scrubbed.length
      out.push({ role: 'assistant', content: scrubbed })
      continue
    }
    if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
      const lines = m.tool_calls
        .map((c) => {
          const name = c.function?.name ?? 'tool'
          const rawArgs = c.function?.arguments ?? ''
          if (DECISION_TOOLS.has(name)) {
            let a: Record<string, unknown> = {}
            try {
              a = JSON.parse(rawArgs || '{}') as Record<string, unknown>
            } catch {
              /* 坏参数——按空 */
            }
            const s = `- ${name}（${argsSummary(a) || clip(rawArgs, 300)}）`
            scrubbedChars += s.length
            return s
          }
          if (MUTATION_TOOLS.has(name)) {
            let a: Record<string, unknown> = {}
            try {
              a = JSON.parse(rawArgs || '{}') as Record<string, unknown>
            } catch {
              /* 坏参数——按空 */
            }
            const s = `- ${name} ${argsSummary(a)}`
            scrubbedChars += s.length
            return s
          }
          const s = `- ${name}()`
          scrubbedChars += s.length
          return s
        })
        .join('\n')
      const body = m.content ? `${m.content}\n${lines}` : lines
      scrubbedChars += (m.content ?? '').length + lines.length
      out.push({ role: 'assistant', content: body })
      continue
    }
    // 普通 user/assistant 消息——完整保留
    scrubbedChars += (m.content ?? '').length
    out.push({ role: m.role, content: m.content })
  }
  return { items: out, scrubbedChars, originalChars }
}

// ─────────────────────────────────────────────────────────────────────────
// 4. 回合边界保留（planCompaction）
// ─────────────────────────────────────────────────────────────────────────

type AnyHistoryItem = {
  role: string
  content: string | null
  tool_calls?: unknown[]
  tool_call_id?: string
}

export interface CompactionPlan {
  /** 待摘要的历史（头部到 cutIndex 前） */
  toSummarize: AnyHistoryItem[]
  /** 原样保留的尾部（打头必是 user 消息——回合边界） */
  kept: AnyHistoryItem[]
  /** kept 起始下标（诊断用） */
  cutIndex: number
}

/**
 * 从尾部向前累计 token 到保留预算，再把切割点**向上对齐到非 tool 消息**。
 *
 * 为什么必须对齐：`buildHistory` 每轮工具产生 1 条 assistant(tool_calls) + N 条 tool 消息。
 * 若 kept 打头是 tool 消息，其 `tool_call_id` 在前置 assistant 里找不到 → OpenAI 兼容接口 400。
 *
 * 2026-12-04（真实长任务实测修正）：锚点原为 **user** 消息——但真实长任务通常是
 * 「一条用户指令 → 几十轮工具链」，链中间没有 user 消息，只能一路回退到 index 0
 * → `start <= 0` → 永远不压缩（真实长任务反而压不了）。改为对齐到「任何非 tool 消息」：
 * 工具组（assistant(tool_calls) + tool…）整体留在同一侧，user 必须保留在尾部的需求
 * 由「向上找最近的非 tool」自然满足（user 本身也是非 tool）。
 *
 * 返回 null = 不压缩（历史太短 / 找不到可切边界 / 压缩前半段会为空）。
 */
export function planCompaction(
  history: ReadonlyArray<AnyHistoryItem>,
  keepBudgetTokens: number,
): CompactionPlan | null {
  const n = history.length
  if (n === 0) return null
  // 从尾部累计到保留预算
  let acc = 0
  let start = n
  while (start > 0 && acc < keepBudgetTokens) {
    const m = history[start - 1]!
    acc += PER_MESSAGE_OVERHEAD + estimateTextTokens(m.content)
    if (m.tool_calls && m.tool_calls.length > 0) acc += estimateToolCallsTokens(m.tool_calls)
    start--
  }
  // 向上对齐到非 tool 消息（工具组完整——kept 打头不会是无前置 tool_calls 的 tool 消息）
  while (start > 0 && history[start]?.role === 'tool') start--
  // start === 0 表示回退越过所有边界（整段都不可切）→ 不压缩
  if (start <= 0) return null
  // start === n 表示保留区覆盖整段（压缩前半段为空）→ 不压缩
  if (start >= n) return null
  return {
    toSummarize: [...history.slice(0, start)],
    kept: [...history.slice(start)],
    cutIndex: start,
  }
}

/**
 * 触发 + 计划的一条龙入口（renderer/main 共用）。
 *
 * 返回 plan = null 时调用方不得压缩（未达阈值 / 历史不足一回合 / 找不到 user 边界）。
 */
export function decideCompaction(input: {
  history: ReadonlyArray<AnyHistoryItem>
  contextWindowTokens?: number
  lastPromptTokens?: number | null
}): { verdict: CompactTriggerVerdict; plan: CompactionPlan | null } {
  const window = input.contextWindowTokens ?? CONTEXT_WINDOW_TOKENS['generic-openai']
  const verdict = shouldCompactHistory(input)
  if (!verdict.shouldCompact) return { verdict, plan: null }
  const keepBudgetTokens = Math.floor(window * COMPACT_KEEP_RATIO)
  const plan = planCompaction(input.history, keepBudgetTokens)
  return { verdict, plan }
}
