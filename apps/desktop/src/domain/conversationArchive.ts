// 2026-12-04 ADR-022 E 块：压缩标记（请求历史缓存）——UI 存档单一事实源。
//
// 旧实现压缩后 `setMessages` 把 kept 区间重写成无 toolCalls 的纯文本气泡并持久化：
//   ① 用户回看历史时工具卡消失（违反 ADR-013「压缩只改请求历史、不改消息存档」）；
//   ② 存档被拍平后无法还原，新消息积累又到阈值 → 反复压缩、且只能看纯文本；
//   ③ UI 提示阈值（24 条）与真实触发阈值（100 条）不一致，属虚假提示。
//
// 本模块用**压缩标记**代替「重写存档」：
//   - UI 消息存档永远完整（工具卡都在、持久化不拍平）；
//   - 标记 `{ summary, atMsgId, at }` 表示「atMsgId 及其之前的消息已被摘要覆盖」；
//     atMsgId = null 表示「存档窗口之前的历史都被覆盖」（存档被上限截断时重新锚定）。
//   - 请求历史 = system(摘要) + buildHistory(atMsgId 之后的消息)——模型见压缩版，用户见原始版。
//
// 本文件是纯函数层（domain）——renderer 与单测共用，不依赖 React/localStorage。

export interface CompactionMarker {
  /** 摘要正文（五节骨架——ADR-022 C） */
  summary: string
  /** 边界消息 id：存档中该消息及之前的消息已被摘要覆盖。
   *  null = 覆盖范围延伸到存档窗口之前（存档被 `SESSION_MAX` 截断后重新锚定）。 */
  atMsgId: string | null
  /** 生成时间（ISO——诊断/时间线） */
  at: string
}

/** 标记的最小输入形态（只需要 id/role） */
type MsgLike = { id?: string; role: string }

/** 标记边界在当前消息数组中的下标；-1 = 边界消息已不在数组（标记失效） */
export function markerIndex(messages: ReadonlyArray<MsgLike>, marker: CompactionMarker): number {
  if (!marker.atMsgId) return -1
  return messages.findIndex((m) => m.id === marker.atMsgId)
}

/**
 * 标记是否仍可用于构建请求历史：
 *  - atMsgId = null（覆盖到窗口之前）→ 只要存档非空即可用（尾部即整个存档窗口）；
 *  - 边界消息必须还在（否则存档被换过——摘要对应的是别的历史）；
 *  - 且边界之后必须还有消息（kept 至少保留最后一个回合——ADR-022 D）。
 */
export function isMarkerUsable(
  messages: ReadonlyArray<MsgLike>,
  marker: CompactionMarker,
): boolean {
  if (marker.atMsgId === null) return messages.length > 0
  const i = markerIndex(messages, marker)
  return i >= 0 && i < messages.length - 1
}

/** 从标记位置取下一条请求历史所需的存档尾部（边界之后的消息；无标记 = 全部） */
export function archiveTail<T extends MsgLike>(
  messages: ReadonlyArray<T>,
  marker: CompactionMarker | null | undefined,
): { tail: T[]; fromIndex: number; boundary: string | null } {
  if (marker && marker.atMsgId === null) {
    return { tail: messages.slice(), fromIndex: 0, boundary: null }
  }
  if (marker && isMarkerUsable(messages, marker)) {
    const i = markerIndex(messages, marker)
    return { tail: messages.slice(i + 1), fromIndex: i + 1, boundary: marker.atMsgId }
  }
  return { tail: messages.slice(), fromIndex: 0, boundary: null }
}

/**
 * 压缩完成后，把「本次摘要覆盖到存档里的哪条消息」映射成**新边界消息 id**。
 *
 * 输入：
 *  - `messages`：完整存档（含本回合已落下的消息）；
 *  - `fromIndex`：上一次标记之后的起点（`archiveTail` 返回值；无标记 = 0）；
 *  - `messagesBeforeCut`：本次请求历史里 cutIndex 之前的**请求消息条数**
 *    （cutIndex = 请求长度 − kept 长度）。请求历史由 `buildHistory` 从存档展开：
 *    user/普通 assistant → 1 条；assistant(tool_calls) + N 个 tool → 1 + N 条；
 *    压缩摘要 system 行额外 +1（无标记时没有这行）。
 *  - `fallbackAtMsgId`：旧标记边界（本轮只把旧摘要并进新摘要、没有新的存档消息被覆盖时沿用）。
 *
 * 返回 null = 无法映射（调用方**不得**更新标记——本轮不采纳新摘要，下次再试）。
 *
 * 2026-12-04 修正：原实现按「请求里 user 消息数」映射回存档 user 位置——只支持切在
 * user 回合之间。真实长任务「一条 user + 几十轮工具链」切点在链中间，user 数恒为 1，
 * 映射不出任何新边界。现改为按**展开后的请求条数**逐条走下存档（与 buildHistory 同构），
 * 切点落在哪条存档消息里，边界就是它的前一条。
 */
export function boundaryAfterCut(
  messages: ReadonlyArray<MsgLike>,
  fromIndex: number,
  messagesBeforeCut: number,
  fallbackAtMsgId: string | null,
): string | null {
  const tail = messages.slice(fromIndex)
  if (tail.length === 0) return fallbackAtMsgId
  /** 一条存档消息在请求历史里展开的条数（与 buildHistory 一致） */
  const expandCount = (m: MsgLike): number => {
    const calls = (m as { toolCalls?: unknown[] }).toolCalls
    return calls && calls.length > 0 ? 1 + calls.length : 1
  }
  // 摘要 system 行占请求第一条（无标记时没有这行；带 toolCalls 的 assistant 也是 1 条 +
  // N 条 tool——两者统一用「跳过它之后从头走」的方式：把 messagesBeforeCut 解释为
  // 「在请求历史里、跳过摘要行之后覆盖到的条数」）。
  let consumed = 0
  let coveredLast = -1 // 最后一条被摘要覆盖的存档消息下标（-1 = 一条都没覆盖）
  // 摘要行（若有）在请求里占 1 条——由调用方在 messagesBeforeCut 里已扣除，
  // 这里只走存档展开。无摘要时 messagesBeforeCut 从第一条展开消息起算。
  for (let i = 0; i < tail.length; i++) {
    const c = expandCount(tail[i]!)
    if (consumed >= messagesBeforeCut) break
    coveredLast = i
    consumed += c
  }
  if (coveredLast >= 0) return tail[coveredLast]?.id ?? fallbackAtMsgId
  // 一条存档消息都没被覆盖（本轮切点落在存档首条之前——只有摘要行）→ 沿用旧边界
  return fallbackAtMsgId
}

/**
 * 持久化前把标记对齐到**被截断后的存档窗口**（`SESSION_MAX` 只存最近 N 条）。
 *
 * 边界消息若随截断被丢弃，摘要覆盖的消息已经不在存档里了——把 atMsgId 重新锚成
 * null（= 摘要覆盖到存档窗口之前），恢复后请求历史 = 摘要 + 整个存档窗口。
 * 否则标记原样保留。
 */
export function prepareMarkerForSave(
  marker: CompactionMarker | null,
  messages: ReadonlyArray<MsgLike>,
  kept: ReadonlyArray<MsgLike>,
): CompactionMarker | null {
  if (!marker) return null
  if (marker.atMsgId === null) return marker
  if (kept.length === 0 || messages.length === kept.length) return marker
  const firstKeptIdx = kept[0]?.id ? messages.findIndex((m) => m.id === kept[0]!.id) : -1
  if (firstKeptIdx <= 0) return marker
  const boundary = markerIndex(messages, marker)
  if (boundary >= 0 && boundary >= firstKeptIdx) return marker
  return { ...marker, atMsgId: null }
}
