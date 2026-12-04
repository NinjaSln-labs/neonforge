// 断点续做（ticket 06 / 基线 §21）：对话会话持久化——重启恢复上次会话
// 边界：消息序列存 localStorage；过滤半截 streaming；onNew 清空（台账复开已覆盖「继续昨天那个」）
// S3（§8.2 E）：decisionContent（决策点内容快照）随消息序列化——断点恢复后决策点内容不丢
// 2026-12-04 ADR-022 E：压缩标记随会话存档持久化——请求历史 = 摘要 + 存档尾部；
//   消息存档永远完整（不因压缩拍平/丢工具卡）。
import type { ToolCallMsg } from './ConversationPanel'
import type { DecisionContent } from '../domain/conversationState'
import type { CompactionMarker } from '../domain/conversationArchive'
import type { TaskSnapshot } from '../domain/taskSnapshot'

export const SESSION_KEY = 'nf-session'
export const SESSION_MAX = 50 // 会话消息上限（防膨胀）
export const SESSION_VERSION = 2
export const SESSION_ID_PREFIX = 'nf-session-id'

/**
 * 2026-11-30 全量审计 P1-4：会话消息存档按项目根分键。
 *
 * 原实现只有一个全局 `nf-session` 键，而会话 ID 是按 rootPath 分的
 * （`workspaceSessionIdKey`）。后果：在项目 A 聊完再打开项目 B，B 会恢复出 A 的
 * 消息与任务快照——包括 `goalConfirmed/planConfirmed` 与已批准清单，等于让 A 的确认
 * 为 B 的写入开门。会话必须是「一个项目一份」。
 *
 * 无根路径（启动页/从零开始尚未建目录）沿用原键——那本来就是同一个上下文。
 */
export function sessionKey(rootPath?: string | null): string {
  return rootPath ? `${SESSION_KEY}:${rootPath}` : SESSION_KEY
}

/** 工作区会话 ID 跨重启保留（queue/acceptance/changeset 以 sessionId 为键）。 */
export function workspaceSessionIdKey(rootPath?: string | null): string {
  return rootPath ? `${SESSION_ID_PREFIX}:${rootPath}` : SESSION_ID_PREFIX
}

export function loadWorkspaceSessionId(rootPath?: string | null): string | null {
  try {
    const id = localStorage.getItem(workspaceSessionIdKey(rootPath))
    return id && id.length <= 200 ? id : null
  } catch {
    return null
  }
}

export function saveWorkspaceSessionId(rootPath: string | null | undefined, id: string): void {
  try {
    if (!id) return
    localStorage.setItem(workspaceSessionIdKey(rootPath), id)
  } catch {
    /* 存储不可用——会话仍可用，只是跨重启失联 */
  }
}

// 可持久化消息（过滤半截 streaming——只存完整消息）
export interface StoredMsg {
  role: 'user' | 'assistant'
  content: string
  reasoning?: string
  toolCalls?: ToolCallMsg[]
  id?: string // 2026-08-15 Q5：稳定 id 跨会话保留（断点恢复后 React key 稳定）
  decisionContent?: DecisionContent // S3：决策点内容快照（恢复后卡内容不丢——§8.2 E）
}

// messages → 可存子集（assistant 仅 status done/error；toolCalls 仅完整状态）
export function serializeMessages(
  msgs: Array<{
    role: 'user' | 'assistant'
    content: string
    reasoning?: string
    status?: string
    toolCalls?: ToolCallMsg[]
    id?: string
    decisionContent?: DecisionContent
  }>,
): StoredMsg[] {
  const out: StoredMsg[] = []
  for (const m of msgs) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content, id: m.id })
      continue
    }
    if (m.role === 'assistant' && (m.status === 'done' || m.status === 'error')) {
      out.push({
        role: 'assistant',
        content: m.content,
        reasoning: m.reasoning,
        toolCalls: m.toolCalls?.filter(
          (t) =>
            t.status === 'done' ||
            t.status === 'error' ||
            t.status === 'reverted' ||
            // ADR-013：待授权工具卡跨重启（否则 pending='approval' 恢复后无卡，mount effect 会伪造批准事件）
            t.status === 'need-approval' ||
            t.status === 'file-approval',
        ),
        id: m.id,
        decisionContent: m.decisionContent, // S3：决策点快照随完整消息持久化
      })
    }
  }
  return out.slice(-SESSION_MAX)
}

// 持久化（失败忽略——内存态仍工作）。V2：消息 + 任务快照同一记录写入（compaction 基准一致）。
// 2026-12-04 ADR-022 E：额外持久化压缩标记（请求历史缓存）——消息存档本身永远完整。
export function saveSession(
  msgs: StoredMsg[],
  task?: TaskSnapshot,
  rootPath?: string | null,
  compaction?: CompactionMarker | null,
): void {
  try {
    localStorage.setItem(
      sessionKey(rootPath),
      JSON.stringify({
        version: SESSION_VERSION,
        messages: msgs,
        ...(task ? { task } : {}),
        ...(compaction ? { compaction } : {}),
      }),
    )
  } catch {
    /* 存储不可用——忽略 */
  }
}

interface SessionSnapshot {
  messages: StoredMsg[]
  task?: unknown
  /** 2026-12-04 ADR-022 E：压缩标记（请求历史缓存；无 = 从未压缩或旧存档） */
  compaction?: CompactionMarker
}

function parseMarker(v: unknown): CompactionMarker | undefined {
  if (!v || typeof v !== 'object') return undefined
  const m = v as Partial<CompactionMarker>
  if (typeof m.summary !== 'string' || !m.summary) return undefined
  if (!(m.atMsgId === null || typeof m.atMsgId === 'string')) return undefined
  if (typeof m.at !== 'string' || !m.at) return undefined
  return { summary: m.summary, atMsgId: m.atMsgId ?? null, at: m.at }
}

function parseSession(raw: string | null): SessionSnapshot | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    // V1 兼容：旧存档直接是消息数组（无任务快照）
    if (Array.isArray(parsed)) return { messages: parsed as StoredMsg[] }
    if (
      parsed &&
      typeof parsed === 'object' &&
      (parsed as { version?: unknown }).version === SESSION_VERSION &&
      Array.isArray((parsed as { messages?: unknown }).messages)
    ) {
      const compaction = parseMarker((parsed as { compaction?: unknown }).compaction)
      return {
        messages: (parsed as { messages: StoredMsg[] }).messages,
        ...('task' in parsed ? { task: (parsed as { task?: unknown }).task } : {}),
        ...(compaction ? { compaction } : {}),
      }
    }
  } catch {
    /* 损坏——忽略 */
  }
  return null
}

/** 会话快照（消息 + 原始任务快照；任务快照由领域层 fromTaskSnapshot 校验）。
 *  2026-11-30 P1-4：按 rootPath 取对应键。旧版的单一全局存档只在**无根路径**时可读——
 *  有根路径时故意不读它：全局键里不知道属于哪个项目，读进来就可能把 A 的确认位
 *  带到 B（正是本修复要消除的）。旧数据不会自动丢弃，用户可以：
 *    - 在启动页（无根上下文）继续会话，或
 *    - 由后续版本提供显式导入。
 *  2026-12-04 ADR-022 E：附带压缩标记（请求历史缓存）。
 */
export function loadSessionSnapshot(rootPath?: string | null): {
  messages: StoredMsg[]
  task?: unknown
  compaction?: CompactionMarker
} | null {
  try {
    return parseSession(localStorage.getItem(sessionKey(rootPath)))
  } catch {
    return null
  }
}

// 加载（保留旧 API：只取消息；损坏/旧格式忽略）
export function loadSession(rootPath?: string | null): StoredMsg[] | null {
  return loadSessionSnapshot(rootPath)?.messages ?? null
}

// 清空（新会话开始）
export function clearSession(rootPath?: string | null): void {
  try {
    localStorage.removeItem(sessionKey(rootPath))
  } catch {
    /* 忽略 */
  }
}
