// 协议工具 schema 单源 + 参数校验器 + 调用判定器（V1.5 S1 Task 1.1/1.2）
// 四个协议工具（模型主动产出决策内容的通道——§3.2 值对象对齐）：
//   propose_goal    → GoalProposal（statement + assumptions）
//   propose_plan    → PlanProposal（summary + files[{path,reason}] + assumptions + verificationPlan）
//   report_completion → CompletionClaim（summary + verification[{command,output,passed}] + pending_questions）
//   ask_user        → 提问/给选项（missing_info / approach_choice / risk_confirmation / suggestion）
// 硬约束：
// - 数组一层为限：任何 items.properties 内不得再含 type:'array'（防深层嵌套压垮模型生成质量）
// - parameters 全部 additionalProperties:false + required 齐全（schema 即文档——模型端字段白名单）
// - files[].path 校验先过 splitPathReason 候选拆分再 isLikelyPath（Spike-2b 结论：
//   硬化文案仍兜不住模型漂移——动词前缀/尾括号/冒号说明允许落地拆分，拆不出路径形态才报错）
// 纯逻辑无 React/node 依赖——L1 可测。
// 注意：JSON 解析失败的重试语义（「JSON 解析失败——重试 1 次后仍失败」）由调用方处理，本模块只做参数级校验。

import { isLikelyPath, splitPathReason } from './planProposalParser.js'
import { isPlainObject } from './guards.js'
import type {
  Assumption,
  AssumptionSource,
  ConversationState,
  DecisionContent,
  DecisionKind,
  CompletionClaim,
  GoalProposal,
  PlanProposal,
  VerificationItem,
} from './conversationState.js'

// ============================================================================
// JSON Schema 类型（轻量手写——不引入 ajv/zod 依赖）
// ============================================================================

/** 参数属性节点（数组一层为限——items.properties 内不得再含 array 类型属性） */
export interface ProtocolParamSchema {
  type: 'string' | 'boolean' | 'object' | 'array'
  description: string
  enum?: string[]
  items?: ProtocolItemSchema
  /** 数组上限（模型可见约束——运行时校验同源） */
  maxItems?: number
}

/** 数组条目节点（type 不得为 'array'——扁平约束的类型层承载） */
export interface ProtocolItemSchema {
  type: 'string' | 'boolean' | 'object'
  description: string
  enum?: string[]
  properties?: Record<string, ProtocolParamSchema>
  required?: string[]
}

/** 工具参数根 schema（object + required + 白名单） */
export interface ProtocolToolParameters {
  type: 'object'
  properties: Record<string, ProtocolParamSchema>
  required: string[]
  additionalProperties: false
}

export interface ProtocolToolDef {
  name: string
  description: string
  parameters: ProtocolToolParameters
}

// ============================================================================
// PROTOCOL_TOOL_DEFS（schema 单源——提示词注入与参数校验共用此常量）
// ============================================================================

const PATH_FIELD_DESCRIPTION =
  '只填一个真实存在的或将创建的文件路径本身（如 index.html、src/App.jsx）。禁止：附注/括号说明/『A 或 B』候选/『所有…的文件』这类集合描述；还没定位到的具体文件不要猜——写进 assumptions 字段说明定位策略'

export const PROTOCOL_TOOL_DEFS: readonly ProtocolToolDef[] = [
  {
    name: 'propose_goal',
    description: '目标确认提议：statement 一句话准确目标',
    parameters: {
      type: 'object',
      properties: {
        statement: {
          type: 'string',
          description: '一句话准确目标（用户确认后成为本次会话的目标）',
        },
        assumptions: {
          type: 'array',
          description: '关键假设（用户从未确认过的细节——必须显式列出；每条标注来源）',
          items: {
            type: 'object',
            description: '一条假设 {text, source?}',
            properties: {
              text: { type: 'string', description: '一条假设' },
              source: {
                type: 'string',
                description:
                  '来源：clarification=用户澄清回答/user_choice=用户点选/model_inference=模型推断',
                enum: ['model_inference', 'user_choice', 'clarification'],
              },
            },
            required: ['text'],
          },
        },
      },
      required: ['statement'],
      additionalProperties: false,
    },
  },
  {
    name: 'propose_plan',
    description:
      '执行方案提议：files[{path,reason}] 文件清单 + summary 一句话方案；assumptions 放定位策略等假设，verification_plan 写明怎么证明做成了。intent=quick 表示轻任务（配合用户粒度档自动确认执行）；intent=plan（缺省）走确认卡。goal 一句话目标（轻任务必填，重任务可并入方案）。',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: '一句话方案' },
        intent: {
          type: 'string',
          description:
            '任务大小声明：quick=轻任务（单文件/少量文件、目标明确；受用户粒度档与清单边界约束自动确认）；plan=重任务（缺省，走方案确认卡）',
          enum: ['quick', 'plan'],
        },
        goal: {
          type: 'string',
          description:
            '一句话目标（intent=quick 时必填——轻任务不产生独立目标卡，目标随方案声明；intent=plan 时可省略，走 propose_goal 两卡流程或并入方案卡展示）',
        },
        files: {
          type: 'array',
          description: '文件清单（每条 = 一个文件路径 + 为什么动它）',
          items: {
            type: 'object',
            description: '一个文件条目',
            properties: {
              path: { type: 'string', description: PATH_FIELD_DESCRIPTION },
              reason: { type: 'string', description: '为什么动这个文件（一句话）' },
            },
            required: ['path', 'reason'],
          },
        },
        assumptions: {
          type: 'array',
          description: '方案假设（技术选型/行为细节/文件定位策略——用户审阅点；每条标注来源）',
          items: {
            type: 'object',
            description: '一条假设 {text, source?}',
            properties: {
              text: { type: 'string', description: '一条假设' },
              source: {
                type: 'string',
                description:
                  '来源：clarification=用户澄清回答/user_choice=用户点选/model_inference=模型推断',
                enum: ['model_inference', 'user_choice', 'clarification'],
              },
            },
            required: ['text'],
          },
        },
        verification_plan: {
          type: 'array',
          description: '验证计划（怎么证明做成了——「已解决」的证据承诺）',
          items: { type: 'string', description: '一条验证步骤（如 npx vitest run）' },
        },
      },
      required: ['summary', 'files'],
      additionalProperties: false,
    },
  },
  {
    name: 'report_completion',
    description: '完成声明：verification 只列真实跑过的命令',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: '一句话完成声明' },
        verification: {
          type: 'array',
          description: '可核验证据（真实跑过的命令 + 输出 + 是否通过）',
          items: {
            type: 'object',
            description: '一条验证记录',
            properties: {
              command: { type: 'string', description: '真实执行过的验证命令' },
              output: { type: 'string', description: '命令输出（关键行摘录）' },
              passed: { type: 'boolean', description: '是否通过（true/false——不许 omit）' },
            },
            required: ['command', 'passed'],
          },
        },
        pending_questions: {
          type: 'array',
          description: '自己不确定/需要用户判断的事项（不足项显式声明）',
          items: { type: 'string', description: '一条待确认问题' },
        },
      },
      required: ['summary', 'verification'],
      additionalProperties: false,
    },
  },
  {
    name: 'ask_user',
    description: '向用户提问/给选项',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '问题本身（一句话明确）' },
        type: {
          type: 'string',
          description: '提问种类',
          enum: ['missing_info', 'approach_choice', 'risk_confirmation', 'suggestion'],
        },
        options: {
          type: 'array',
          description: '候选选项（可选——给了则用户可直接点选）',
          items: {
            type: 'object',
            description: '一个候选选项',
            properties: {
              label: { type: 'string', description: '选项短标签' },
              description: { type: 'string', description: '选项说明' },
            },
            required: ['label'],
          },
        },
        assumptions: {
          type: 'array',
          description:
            '待用户逐条核对的假设（可选，最多 6 条——给了则渲染核对卡：用户逐条「符合/不符合」并可修正）',
          items: {
            type: 'string',
            description: '一条非空待核对假设（用肯定句陈述你打算依赖的理解）',
          },
          maxItems: 6,
        },
      },
      required: ['question', 'type'],
      additionalProperties: false,
    },
  },
]

/** 协议工具名集合（运行时白名单——与 PROTOCOL_TOOL_DEFS 单源派生） */
export const PROTOCOL_TOOL_NAMES: ReadonlySet<string> = new Set(
  PROTOCOL_TOOL_DEFS.map((d) => d.name),
)

// ============================================================================
// validateProtocolArgs（参数校验器——路径化错误，调用方直接回灌给模型修参）
// ============================================================================

export type ProtocolArgsValidationResult = { ok: true } | { ok: false; errors: string[] }

/** 校验可选的字符串数组字段（存在时必须为 string[]） */
function checkStringArray(args: Record<string, unknown>, key: string, errors: string[]): void {
  const v = args[key]
  if (v === undefined) return
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    errors.push(`${key}: 期望字符串数组（["条目一","条目二"] 形态）`)
  }
}

const ASSUMPTION_SOURCES: ReadonlySet<string> = new Set([
  'model_inference',
  'user_choice',
  'clarification',
])

/** 提议假设校验：兼容旧 string[] 与结构化 {text, source?}（ADR-014） */
function checkAssumptions(v: unknown, errors: string[], key: string): void {
  if (v === undefined) return
  if (!Array.isArray(v)) {
    errors.push(`${key}: 期望数组（字符串或 {text, source?} 条目）`)
    return
  }
  v.forEach((item, i) => {
    if (typeof item === 'string') {
      if (!item.trim()) errors.push(`${key}[${i}]: 假设文本不能为空`)
      return
    }
    if (!isPlainObject(item)) {
      errors.push(`${key}[${i}]: 必须是字符串或对象 {text, source?}`)
      return
    }
    if (typeof item.text !== 'string' || !item.text.trim()) {
      errors.push(`${key}[${i}].text: 必填非空字符串（一条假设）`)
    }
    if (item.source !== undefined) {
      if (typeof item.source !== 'string' || !ASSUMPTION_SOURCES.has(item.source)) {
        errors.push(`${key}[${i}].source: 必须是 model_inference/user_choice/clarification 之一`)
      }
    }
  })
}

/** 提议假设归一化：string → {text, source:'model_inference'}；对象来源缺省 model_inference */
function normalizeAssumptions(v: unknown): Assumption[] {
  if (!Array.isArray(v)) return []
  return v.map((item) => {
    if (typeof item === 'string') return { text: item, source: 'model_inference' }
    const raw = item as { text?: unknown; source?: unknown }
    const source =
      typeof raw.source === 'string' && ASSUMPTION_SOURCES.has(raw.source)
        ? (raw.source as AssumptionSource)
        : 'model_inference'
    return { text: typeof raw.text === 'string' ? raw.text : '', source }
  })
}

/** files[].path 校验（Spike-2b：先 splitPathReason 候选拆分再 isLikelyPath） */
function checkPlanFilePath(rawPath: unknown, index: number, errors: string[]): void {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    errors.push(`files[${index}].path: 必填字符串（文件路径本身）`)
    return
  }
  const { path } = splitPathReason(rawPath)
  if (!isLikelyPath(path)) {
    errors.push(`files[${index}].path: 期望文件路径形态——示例：index.html（新建首页）`)
  }
}

/** 按 PROTOCOL_TOOL_DEFS 校验参数（tool 未知名 → ok:false 防御） */
export function validateProtocolArgs(tool: string, args: unknown): ProtocolArgsValidationResult {
  if (!PROTOCOL_TOOL_NAMES.has(tool)) {
    return { ok: false, errors: [`unknown tool: ${tool}（非协议工具）`] }
  }
  if (!isPlainObject(args)) {
    return { ok: false, errors: [`${tool}: 参数必须为 JSON 对象`] }
  }
  const errors: string[] = []

  if (tool === 'propose_goal') {
    if (typeof args.statement !== 'string' || !args.statement.trim()) {
      errors.push('statement: 必填字符串（一句话准确目标）')
    }
    checkAssumptions(args.assumptions, errors, 'assumptions')
  }

  if (tool === 'propose_plan') {
    if (typeof args.summary !== 'string' || !args.summary.trim()) {
      errors.push('summary: 必填字符串（一句话方案）')
    }
    // ADR-023：intent 可选（缺省 plan）；quick 必须带一句非空 goal（轻任务无独立目标卡）
    if (args.intent !== undefined && args.intent !== 'quick' && args.intent !== 'plan') {
      errors.push('intent: 只能是 quick 或 plan（缺省 plan）')
    }
    if (args.goal !== undefined && (typeof args.goal !== 'string' || !args.goal.trim())) {
      errors.push('goal: 非空字符串（一句话目标）')
    }
    if (args.intent === 'quick' && (typeof args.goal !== 'string' || !args.goal.trim())) {
      errors.push('goal: intent=quick 时必填（一句话目标——轻任务不产生独立目标卡）')
    }
    if (!Array.isArray(args.files) || args.files.length === 0) {
      errors.push('files: 必填非空数组（至少一个 {path, reason} 文件条目）')
    } else {
      args.files.forEach((f, i) => {
        if (!isPlainObject(f)) {
          errors.push(`files[${i}]: 必须为对象 {path, reason}`)
          return
        }
        checkPlanFilePath(f.path, i, errors)
        if (typeof f.reason !== 'string') {
          errors.push(`files[${i}].reason: 必填字符串（为什么动这个文件）`)
        }
      })
    }
    checkAssumptions(args.assumptions, errors, 'assumptions')
    checkStringArray(args, 'verification_plan', errors)
  }

  if (tool === 'report_completion') {
    if (typeof args.summary !== 'string' || !args.summary.trim()) {
      errors.push('summary: 必填字符串（一句话完成声明）')
    }
    if (!Array.isArray(args.verification) || args.verification.length === 0) {
      errors.push('verification: 必填非空数组（至少一条真实跑过的验证记录）')
    } else {
      args.verification.forEach((v, i) => {
        if (!isPlainObject(v)) {
          errors.push(`verification[${i}]: 必须为对象 {command, output?, passed}`)
          return
        }
        if (typeof v.command !== 'string' || !v.command.trim()) {
          errors.push(`verification[${i}].command: 必填字符串（真实执行过的命令）`)
        }
        if (typeof v.passed !== 'boolean') {
          errors.push(`verification[${i}].passed: 必填布尔值（true=通过/false=未通过——不许 omit）`)
        }
        if (v.output !== undefined && typeof v.output !== 'string') {
          errors.push(`verification[${i}].output: 可选，但必须为字符串`)
        }
      })
    }
    checkStringArray(args, 'pending_questions', errors)
  }

  if (tool === 'ask_user') {
    if (typeof args.question !== 'string' || !args.question.trim()) {
      errors.push('question: 必填字符串（问题本身）')
    }
    const askTypeDef = PROTOCOL_TOOL_DEFS.find((d) => d.name === 'ask_user')
    const enumValues = askTypeDef?.parameters.properties.type?.enum ?? []
    if (typeof args.type !== 'string' || !enumValues.includes(args.type)) {
      errors.push(`type: 必填枚举之一（${enumValues.join('/')}）`)
    }
    if (args.options !== undefined) {
      if (!Array.isArray(args.options)) {
        errors.push('options: 可选，但必须为对象数组 [{label, description}]')
      } else {
        args.options.forEach((o, i) => {
          if (!isPlainObject(o)) {
            errors.push(`options[${i}]: 必须为对象 {label, description?}`)
            return
          }
          if (typeof o.label !== 'string' || !o.label.trim()) {
            errors.push(`options[${i}].label: 必填字符串（选项短标签）`)
          }
          if (o.description !== undefined && typeof o.description !== 'string') {
            errors.push(`options[${i}].description: 可选，但必须为字符串`)
          }
        })
      }
    }
    if (args.assumptions !== undefined) {
      if (!Array.isArray(args.assumptions)) {
        errors.push('assumptions: 可选，但必须为字符串数组（逐条待核对假设）')
      } else {
        if (args.assumptions.length > 6) errors.push('assumptions: 最多 6 条（一次核对不宜过多）')
        args.assumptions.forEach((a, i) => {
          if (typeof a !== 'string' || !a.trim()) {
            errors.push(`assumptions[${i}]: 必须是非空字符串（一条待核对假设）`)
          }
        })
      }
    }
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors }
}

// ============================================================================
// decideProtocolToolCall（协议工具调用判定器——V1.5 S1 Task 1.2/1.2b）
// 硬序门（顺序严格单向——stage-spec r2）只约束「推进提议」（goal/plan/completion）；
// ask_user 是会话级澄清交互（Task 1.2b 裁定——等价旧 <candidates> 文本块）：
// 不进硬序矩阵、任何时点合法（pre-goal 澄清→收敛→propose_goal 是设计主流程）、
// 不置 DecisionPoint（goal/plan/approval/resolution 四点不变）——模型发起后自然停轮等回复。
// 四分支：clarify 分支 + 提议分支 + 硬序拒绝 + invalid 分支。
// 纯函数 L1 可测：不依赖 window/DOM/node；不产生副作用——置 pending/决策内容由
// 调用方（Task 1.3 renderer chunk 分支）按返回的 kind/content 调 setPending 承载。
// ============================================================================

export type ProtocolToolCallDecision =
  | { action: 'pending'; kind: DecisionKind; content: DecisionContent }
  | {
      action: 'clarify'
      content: {
        question: string
        options: Array<{ label: string; description: string }>
        assumptions: string[]
        type: string
      }
    }
  | { action: 'reject'; resultText: string }
  | { action: 'invalid'; resultText: string }

/** 提议分支构造：pending 决策点 + 规范化载荷（DecisionContent 构造对齐 setPending 调用形态）
 * S1-St-1（recorded）：since 由调用方传入——纯函数不取时钟（可测性/无副作用） */
function pendingProposal(
  kind: DecisionKind,
  proposal: GoalProposal | PlanProposal | CompletionClaim,
  since: string,
): ProtocolToolCallDecision {
  return {
    action: 'pending',
    kind,
    content: { kind, proposal, since },
  }
}

/** 硬序拒绝分支构造（合成引导文本——approve-files 模式推广，回灌模型重走顺序） */
function rejectWith(resultText: string): ProtocolToolCallDecision {
  return { action: 'reject', resultText }
}

/** args 可选字符串数组 → 规范化 string[]（校验器已保证存在时为 string[]，缺省置空） */
function stringArrayOf(v: unknown): string[] {
  return Array.isArray(v) ? (v as string[]) : []
}

/**
 * 协议工具调用判定（四分支——ADR-009 拦截点）：
 * - invalid（最优先）：参数校验失败/未知工具名 → 路径化错误模板回模型修参（坏参数即使顺序对也不进决策点）
 * - clarify（会话级澄清——Task 1.2b 裁定）：ask_user 任何 state 下 args 合法即 clarify，
 *   不进硬序矩阵、不置 DecisionPoint（澄清先于目标是设计主流程——⑬ 澄清→收敛→propose_goal）；
 *   不产生状态机决策点，模型发起后自然停轮等用户回复（等价旧 <candidates> 文本块）
 * - reject（硬序门——只约束「推进提议」）：goal 未确认 → propose_plan/report_completion 一律拒绝
 *   （先 propose_goal）；goal 已确认 plan 未确认 → report_completion 拒绝（先 propose_plan）
 * - pending（提议分支）：propose_goal 恒置（ADR-006：goal 已确认后再提议 = 换目标/新任务——确认即任务边界）；
 *   propose_plan goal 确认后恒置（重复提议幂等覆盖）；report_completion goal+plan 确认后置 resolution
 *   （evidence.diffs 恒 []——V1b 系统派生（deriveDiffs），工具无法自证对账）
 */
export function decideProtocolToolCall(
  state: ConversationState,
  tool: string,
  args: unknown,
  since?: string,
): ProtocolToolCallDecision {
  const v = validateProtocolArgs(tool, args)
  if (!v.ok) {
    return {
      action: 'invalid',
      resultText: `参数校验失败——请修正后重新调用 ${tool}：\n${v.errors.join('\n')}`,
    }
  }
  const a = args as Record<string, unknown>
  // S1-St-1：since 由调用方传入（renderer 事件层取时钟）；缺省兜底（L1 纯函数测试）
  const ts = since ?? new Date().toISOString()

  if (tool === 'propose_goal') {
    return pendingProposal(
      'goal',
      {
        statement: a.statement as string,
        assumptions: normalizeAssumptions(a.assumptions),
      },
      ts,
    )
  }

  if (tool === 'propose_plan') {
    // ADR-023：intent=quick 是轻任务声明——有用户授权时授权即用户决策（不再要求独立目标确认）；
    // 无授权时保持硬序拒绝（模型走 propose_goal 两卡流程）。重路径（缺省 plan）行为不变。
    const intent = a.intent === 'quick' ? 'quick' : 'plan'
    const quickAuthorized = intent === 'quick' && state.quickAuthorization !== undefined
    if (!state.goalConfirmed && !quickAuthorized) {
      return rejectWith(
        '目标未确认——先调用 propose_goal 提议目标（statement 一句话准确目标），用户确认后才能提出执行方案',
      )
    }
    return pendingProposal(
      'plan',
      {
        summary: a.summary as string,
        // 只在显式声明时携带 intent（重路径缺省——保持既有 proposal 载荷形状不变）
        ...(a.intent === 'quick' ? { intent, goal: (a.goal as string).trim() } : {}),
        ...(a.intent !== 'quick' && typeof a.goal === 'string' && a.goal.trim()
          ? { goal: a.goal.trim() }
          : {}),
        // 2026-11-30 全量审计 P1-11：**持久化的必须是校验时使用的那个路径**。
        //
        // checkPlanFilePath 用 splitPathReason(rawPath).path 通过校验（「index.html（新建首页）」
        // → 校验的是 index.html），但原实现把原始 f.path 原样存进 plannedFiles：
        // 清单里躺着「index.html（新建首页）」，matchesPlannedPath 永远匹配不上真实目标，
        // resolution 不可达（旧「evidence_missing 死锁」的同类回归）。
        // 这里用同一个拆分函数产出，reason 缺省时用拆分出来的那半段补上。
        files: (a.files as Array<{ path: string; reason?: unknown }>).map((f) => {
          const split = splitPathReason(f.path)
          const givenReason = typeof f.reason === 'string' ? f.reason.trim() : ''
          return {
            path: split.path,
            reason: givenReason || split.reason,
          }
        }),
        assumptions: normalizeAssumptions(a.assumptions),
        verificationPlan: stringArrayOf(a.verification_plan),
      },
      ts,
    )
  }

  if (tool === 'report_completion') {
    if (!state.goalConfirmed) {
      return rejectWith('目标未确认——先调用 propose_goal 提议目标，用户确认后才能声明完成')
    }
    if (!state.planConfirmed) {
      return rejectWith(
        '方案未确认——先调用 propose_plan 提出文件清单与验证计划（files+summary），用户确认后才能声明完成',
      )
    }
    return pendingProposal(
      'resolution',
      {
        summary: a.summary as string,
        evidence: {
          verification: (a.verification as VerificationItem[]).map((item) => ({
            command: item.command,
            output: item.output,
            passed: item.passed,
          })),
          diffs: [], // V1b 系统派生（deriveDiffs）——diffs 不进工具 args（ADR-009）
          pendingQuestions: stringArrayOf(a.pending_questions),
        },
      },
      ts,
    )
  }

  if (tool === 'ask_user') {
    // 会话级澄清（Task 1.2b 裁定）：任何 state 下合法——不进硬序矩阵、不置 DecisionPoint；
    // args 校验已先行（非法 → invalid 路径化错误），此处恒 clarify（options 可选——缺省映射空数组）
    return {
      action: 'clarify',
      content: {
        question: a.question as string,
        type: a.type as string,
        options: (Array.isArray(a.options)
          ? (a.options as Array<{ label: string; description?: string }>)
          : []
        ).map((o) => ({
          label: o.label,
          description: typeof o.description === 'string' ? o.description : '',
        })),
        assumptions: Array.isArray(a.assumptions) ? (a.assumptions as string[]) : [],
      },
    }
  }

  // 防御（validateProtocolArgs 已拦未知名——理论不可达，保持 fail-closed）
  return { action: 'invalid', resultText: `unknown tool: ${tool}（非协议工具）` }
}
