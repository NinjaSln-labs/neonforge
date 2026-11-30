// P1-05 阶段 4a：对话历史构建（纯函数，无组件依赖）。
// 把消息列表转换为 OpenAI Chat Completions 历史：保留工具轮完整结果与 reasoning_content。
import type { Msg } from './ConversationPanel'

export interface HistoryMessage {
  role: string
  content: string | null
  tool_calls?: unknown[]
  tool_call_id?: string
  reasoning_content?: string
}

/**
 * 2026-12-01 全量审计 D-23：压缩前判定「是否存在未决授权卡」。
 *
 * 压缩流程先把消息映射成 `{role, content}`（工具状态被拍平），再把 kept 区间重写成
 * 纯文本消息——`toolCalls` 全部丢失。若待授权卡落在被压缩区间，卡从 UI 消失，
 * ConversationPanel 的对账 effect 随后看到「没有授权卡」便静默清掉 pending='approval'，
 * 用户的授权决定就此蒸发（模型侧则永远等不到恢复）。
 *
 * 因此压缩入口必须先问「有没有未决授权」——有就跳过本轮压缩（上下文原样发送，
 * 等用户处理完授权下一轮再压）。纯函数，供 useChatEngine 与单测共用。
 */
export function hasUnresolvedApproval(msgs: Msg[]): boolean {
  return msgs.some((m) =>
    m.toolCalls?.some((c) => c.status === 'need-approval' || c.status === 'file-approval'),
  )
}

export function buildHistory(msgs: Msg[]): HistoryMessage[] {
  let callSeq = 0 // 历史多轮工具的全局唯一 tool_call_id
  return msgs
    .filter((m) => m.role === 'user' || (m.role === 'assistant' && m.status === 'done'))
    .flatMap((m): HistoryMessage[] => {
      // D4：工具轮完整回填——有正文+工具的消息也带 tool_calls；tool 消息用 rawResult 完整内容
      // （原用 UI 摘要 result 且截断 300——模型后续轮看不到 read 内容 → 反复 read）
      // ADR-007/provider 兼容：回放统一带 reasoning_content（DeepSeek V4 多轮 thinking 回放必须带）
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        const calls = m.toolCalls.map((c, i) => ({
          id: `h${callSeq + i}`,
          name: c.name,
          args: c.args,
          result: c.rawResult ?? c.result ?? c.status ?? '执行失败',
        }))
        callSeq += calls.length
        return [
          {
            role: 'assistant',
            content: m.content || null,
            reasoning_content: m.reasoning ?? '',
            tool_calls: calls.map((c) => ({
              id: c.id,
              type: 'function',
              function: { name: c.name, arguments: JSON.stringify(c.args) },
            })),
          },
          ...calls.map((c) => ({
            role: 'tool',
            tool_call_id: c.id,
            content: String(c.result),
          })),
        ]
      }
      return [
        {
          role: m.role,
          content: m.content,
          ...(m.role === 'assistant' ? { reasoning_content: m.reasoning ?? '' } : {}),
        },
      ]
    })
}
