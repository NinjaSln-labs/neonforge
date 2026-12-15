// 2026-12-15（V1.5 Flow 5③ / ADR-025 同批）：失败包（ErrorBanner）——四段结构的纯映射。
//
// 设计口径（docs/product/02-components.md §12 ErrorBanner + 00-product-design.md「V1.5 明确延后」失败包行）：
//   发生了什么 → 影响 → 回滚点 → 下一步；非模态、从顶部滑入、不打断对话。
//
// 边界：
// - 用户主动停止（cancelled）不是失败——不产失败包（返回 null）。
// - 「影响」只陈述可核实的域事实：producedFiles 是本轮已写入文件数的领域权威；
//   不猜「已回滚」「无需回滚」以外的结论（changeset 细节留给产物区自己的回滚入口）。
// - 文案人话、无术语；severity 两档对齐规格（warning=琥珀 / error=红）。

export type FailureSeverity = 'warning' | 'error'

export type FailureAction = 'retry' | 'update-key' | 'dismiss'

export interface FailurePackage {
  severity: FailureSeverity
  /** 发生了什么（人话一句） */
  title: string
  /** 影响（已写入文件数 / 产出内容是否保留） */
  impact: string
  /** 回滚点 */
  recovery: string
  /** 下一步（按钮序列） */
  actions: FailureAction[]
  /** 本次失败的错误类型（原样带出，供调用方打点/选择） */
  errorType: string
}

export interface FailureInput {
  /** 消息上的 error 字段：'key-invalid' | 'service' | 'unknown' | 'empty-response' | 'cancelled' | … */
  errorType: string | null | undefined
  /** 出错前是否已产出过回复正文（P1-3-14 保留半截内容的事实） */
  partial: boolean
  /** 本轮已写入文件数（stateRef.current.producedFiles.size 的快照） */
  producedFiles: number
}

const TITLE: Record<string, string> = {
  'key-invalid': 'API Key 好像失效了',
  service: '服务暂时不可用',
  unknown: '刚才出错了',
  'empty-response': '搭档这次没有返回内容',
  network: '网络好像断开了',
}

export function buildFailurePackage(input: FailureInput): FailurePackage | null {
  const type = String(input.errorType ?? '').trim()
  if (!type) return null
  // 用户主动停止不是失败——不产失败包（对齐 finishError 的 cancelled 语义）
  if (type === 'cancelled') return null

  const known = TITLE[type]
  const title = known
    ? `${known}——点「重试」继续，不用重新说一遍`
    : TITLE.unknown + '——点「重试」继续，不用重新说一遍'

  // 影响：只陈述可核实的事实
  const n = Math.max(0, Math.floor(input.producedFiles))
  let impact: string
  if (n > 0) {
    impact = `本轮已写入 ${n} 个文件——已产出的对话内容保留。`
  } else if (input.partial) {
    impact = '本轮没有写入文件——已产出的对话内容保留。'
  } else {
    impact = '本轮没有写入文件，也没有产出回复内容。'
  }

  // 回滚点：写入过才有回滚动作可谈
  const recovery = n > 0 ? `产物区可一键回滚本轮 ${n} 处写入（写前快照已建）。` : '无需回滚。'

  const actions: FailureAction[] =
    type === 'key-invalid' ? ['update-key', 'dismiss'] : ['retry', 'dismiss']
  // empty-response 的重试按钮沿用既有消息内「重试」（同一 retryFailedTurn）——包内也放 retry
  return {
    severity: type === 'key-invalid' || type === 'unknown' ? 'error' : 'warning',
    title,
    impact,
    recovery,
    actions,
    errorType: type,
  }
}
