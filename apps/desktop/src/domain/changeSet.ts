// BC-10 变更与版本（目标态实现）：纯领域状态机。
// 不变量（I17）：
// - 变更项必须有基线信息（可为 null=新建文件；但字段存在，语义明确）。
// - 未审核项不得应用；应用结果必须显式记录（成功 → applied，失败/冲突 → conflicted）。
// - 回滚只处理已应用项；基线冲突不得静默覆盖；失败项显式保留。
// 文件 IO 与哈希在 main/changeSetService.ts；本模块只做状态转换。

export type ChangeItemStatus =
  'pending' | 'approved' | 'rejected' | 'applied' | 'reverted' | 'conflicted'

// 2026-11-28 审计：'superseded' 删除——唯一产生者是 supersedeChangeSet（无调用方）；
// deriveStatus 的 previous==='superseded' 分支随之不可达（ADR-019 同类死值清理）
// 'rejected'：全部变更项被用户拒绝（OpenSpec change-version「全部拒绝」场景）
export type ChangeSetStatus =
  'proposed' | 'reviewed' | 'applied' | 'reverted' | 'rejected' | 'conflicted'

export interface ChangeItemInput {
  id: string
  path: string
  /** null = 新建文件（无应用前内容） */
  baseHash: string | null
  afterHash: string | null
  snapshotRef: string | null
}

export interface ChangeItem extends ChangeItemInput {
  status: ChangeItemStatus
  reviewReason?: string
  /** P2 Flow 6（ADR-026）：写后待确认——文件已落盘（strict 档逐次授权后），
   *  变更项仍为 pending，待用户在交付包确认为 applied 或拒绝回滚。
   *  非写后确认（标准档一体式）为 undefined，保持 applied。 */
  postWrite?: boolean
  /** 真实 unified diff（基线 ↔ 写后内容）；无变化/不可得为 null。
   *  由 ChangeSetService 在记录时派生——diff 卡与逐处审核的数据源。 */
  diff?: string | null
}

export interface ChangeSet {
  id: string
  items: ChangeItem[]
  status: ChangeSetStatus
  createdAt: string
  updatedAt: string
}

function touch(set: ChangeSet, at?: string): ChangeSet {
  return { ...set, updatedAt: at ?? new Date().toISOString() }
}

function replaceItem(
  set: ChangeSet,
  itemId: string,
  fn: (item: ChangeItem) => ChangeItem,
  at?: string,
): ChangeSet {
  let found = false
  const items = set.items.map((item) => {
    if (item.id !== itemId) return item
    found = true
    return fn(item)
  })
  if (!found) throw new TypeError(`变更项不存在：${itemId}`)
  return touch({ ...set, items }, at)
}

function deriveStatus(items: ChangeItem[]): ChangeSetStatus {
  if (items.some((i) => i.status === 'conflicted')) return 'conflicted'
  const appliedLike = items.filter((i) => i.status === 'applied' || i.status === 'reverted')
  if (appliedLike.length > 0) {
    const allReverted = appliedLike.every((i) => i.status === 'reverted')
    const allDone = items.every(
      (i) => i.status === 'applied' || i.status === 'reverted' || i.status === 'rejected',
    )
    if (allReverted && allDone) return 'reverted'
    return 'applied'
  }
  const reviewed = items.filter((i) => i.status === 'approved' || i.status === 'rejected')
  if (reviewed.length > 0) {
    // 全部拒绝 → rejected（不产生文件变化；任务可重新提议变更）
    if (reviewed.length === items.length && reviewed.every((i) => i.status === 'rejected')) {
      return 'rejected'
    }
    return 'reviewed'
  }
  return 'proposed'
}

export function createChangeSet(
  id: string,
  inputs: readonly ChangeItemInput[],
  at: string,
): ChangeSet {
  return {
    id,
    items: inputs.map((input) => ({ ...input, status: 'pending' })),
    status: 'proposed',
    createdAt: at,
    updatedAt: at,
  }
}

export function reviewItem(
  set: ChangeSet,
  itemId: string,
  decision: 'approved' | 'rejected',
  reason?: string,
  at?: string,
): ChangeSet {
  const current = set.items.find((i) => i.id === itemId)
  if (!current) throw new TypeError(`变更项不存在：${itemId}`)
  // 只能审核待审核项：已应用/已回滚/冲突项不得被改写成 approved——否则审核可把真实变更
  // 降级成「待应用」，绕过「执行前已授权」的既有事实（I17 的另一面）。
  if (current.status !== 'pending') {
    throw new TypeError(`变更项状态为 ${current.status}，不可再审核：${itemId}`)
  }
  // P2 Flow 6（ADR-026）写后确认：文件已落盘，确认保留 = applied；拒绝 = rejected（调用方负责回滚文件）。
  // 标准档一体式变更项在记录时即为 applied，不进入本分支。
  const nextStatus: ChangeItemStatus = current.postWrite
    ? decision === 'approved'
      ? 'applied'
      : 'rejected'
    : decision
  const next = replaceItem(
    set,
    itemId,
    (item) => ({
      ...item,
      status: nextStatus,
      ...(reason ? { reviewReason: reason } : {}),
    }),
    at,
  )
  return { ...next, status: deriveStatus(next.items) }
}

export function applyChangeSet(
  set: ChangeSet,
  outcomes: Record<string, boolean>,
  at?: string,
): ChangeSet {
  let items = set.items
  for (const [itemId, ok] of Object.entries(outcomes)) {
    const item = items.find((i) => i.id === itemId)
    if (!item) throw new TypeError(`变更项不存在：${itemId}`)
    if (item.status !== 'approved') {
      throw new TypeError(`变更项未审核，不得应用：${itemId}（不变量 I17）`)
    }
    items = items.map((i) =>
      i.id === itemId ? { ...i, status: ok ? ('applied' as const) : ('conflicted' as const) } : i,
    )
  }
  const next: ChangeSet = { ...set, items, updatedAt: at ?? new Date().toISOString() }
  return { ...next, status: deriveStatus(items) }
}

export function revertChangeSet(
  set: ChangeSet,
  outcomes: Record<string, boolean>,
  at?: string,
): ChangeSet {
  let items = set.items
  for (const [itemId, ok] of Object.entries(outcomes)) {
    const item = items.find((i) => i.id === itemId)
    if (!item) throw new TypeError(`变更项不存在：${itemId}`)
    // 未应用项无需回滚；写后确认的 pending 项（postWrite，文件已落盘）也允许回滚
    if (item.status !== 'applied' && !(item.status === 'pending' && item.postWrite)) continue
    items = items.map((i) =>
      i.id === itemId ? { ...i, status: ok ? ('reverted' as const) : ('conflicted' as const) } : i,
    )
  }
  const next: ChangeSet = { ...set, items, updatedAt: at ?? new Date().toISOString() }
  return { ...next, status: deriveStatus(items) }
}

export function markConflict(
  set: ChangeSet,
  itemId: string,
  expected: string | null,
  actual: string | null,
  at?: string,
): ChangeSet {
  const next = replaceItem(
    set,
    itemId,
    (item) => ({ ...item, status: 'conflicted', baseHash: expected, afterHash: actual }),
    at,
  )
  return { ...next, status: 'conflicted' }
}
