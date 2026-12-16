// BC-10 变更集应用服务（main）：记录真实变更、基线校验、回滚。
// 领域状态机在 domain/changeSet.ts；文件快照复用 applyDiff 的 `.nf-bak`。
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  applyStateWrites,
  type StateCommitResult,
  type StateCommitSink,
  type StateWrite,
  type StoreEvent,
} from './stateTransaction.js'
import {
  createChangeSet,
  markConflict,
  reviewItem,
  revertChangeSet,
  type ChangeItem,
  type ChangeSet,
} from '../domain/changeSet.js'
import { buildUnifiedDiff } from './unifiedDiff.js'

interface ChangeSetFile {
  sets: Record<string, ChangeSet>
}

function hashContent(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

function itemIdFor(filePath: string): string {
  return `item-${createHash('sha1').update(path.resolve(filePath)).digest('hex').slice(0, 12)}`
}

function readText(filePath: string): string | null {
  try {
    return existsSync(filePath) ? readFileSync(filePath, 'utf-8') : null
  } catch {
    return null
  }
}

/** 变更集自有基线文件（不再复用会被后续快照覆盖的 .nf-bak） */
function baselineFile(baseFilePath: string, sessionId: string, itemId: string): string {
  const safeSession = sessionId.replace(/[^A-Za-z0-9._-]/g, '_')
  return path.join(path.dirname(baseFilePath), 'changeset-baselines', safeSession, `${itemId}.base`)
}

function baselineWrite(target: string, content: string): StateWrite {
  return { filePath: target, content }
}

export interface RevertResult {
  ok: boolean
  reverted: string[]
  conflicted: string[]
  error?: string
}

export type ChangeSetEventSink = (event: StoreEvent) => void

export class ChangeSetService {
  constructor(
    private readonly filePath: string,
    private readonly emit: ChangeSetEventSink = () => {},
    private readonly commit?: StateCommitSink,
    private readonly pendingRead?: (filePath: string) => string | null,
  ) {}

  private loadAll(): ChangeSetFile {
    try {
      const pending = this.pendingRead?.(this.filePath)
      const raw =
        pending ?? (existsSync(this.filePath) ? readFileSync(this.filePath, 'utf-8') : null)
      if (raw === null) return { sets: {} }
      const parsed = JSON.parse(raw) as Partial<ChangeSetFile>
      if (parsed && typeof parsed.sets === 'object' && parsed.sets) return { sets: parsed.sets }
    } catch {
      /* 损坏 → 空（后续可重建） */
    }
    return { sets: {} }
  }

  /** 状态 + 基线文件 + 事件同一事务（有 commit 回调时走 WAL；单测降级为原子写 + emit）。
   * 返回 commit 结果（无事务回调时 null）——回滚等关键路径可检查提交是否真正应用。 */
  private write(
    data: ChangeSetFile,
    events: StoreEvent[],
    extraWrites: StateWrite[] = [],
  ): StateCommitResult | null {
    const writes: StateWrite[] = [
      { filePath: this.filePath, content: JSON.stringify(data, null, 2) },
      ...extraWrites,
    ]
    if (this.commit) {
      return this.commit(writes, events) ?? null
    }
    try {
      applyStateWrites(writes)
    } catch {
      /* 落盘失败不阻断业务 */
    }
    for (const event of events) this.emit(event)
    return null
  }

  get(sessionId: string): ChangeSet | null {
    return this.loadAll().sets[sessionId] ?? null
  }

  /** ADR-027（Flow 8 退出确认）：全部会话中 pending 项总数（跨项目——应用退出是全局动作）。
   *  数据源同状态栏「待审核」：生产上是 strict 档写后待确认（ADR-026）。 */
  pendingCount(): number {
    const sets = this.loadAll().sets
    let n = 0
    for (const id of Object.keys(sets)) {
      n += sets[id]?.items?.filter((i) => i.status === 'pending').length ?? 0
    }
    return n
  }

  list(sessionId: string): ChangeSet | null {
    return this.get(sessionId)
  }

  /** 逐项审核（ADR-019 预留事件 `changeset.reviewed` 的唯一发射点）。
   * 变更集在 recordMutation 后直接是 applied（写前已授权）；逐项审核只对 `pending` 项开放——
   * 该状态今天没有生产者，因此本方法在生产路径上会明确拒绝并给出原因，而不是静默改写已应用的项。
   * 不变量：拒绝必须带原因（用户可追溯「为什么不要这处改动」）；状态转换失败不落盘、不发事件。 */
  review(
    sessionId: string,
    itemId: string,
    decision: 'approved' | 'rejected',
    reason?: string,
  ): { ok: true; set: ChangeSet } | { ok: false; error: string } {
    const set = this.get(sessionId)
    if (!set) return { ok: false, error: '无变更集' }
    const item = set.items.find((i) => i.id === itemId)
    if (!item) return { ok: false, error: `变更项不存在：${itemId}` }
    const trimmed = (reason ?? '').trim()
    // 拒绝必须带原因。写后确认（postWrite）的拒绝 = 回滚该处文件——同样要留痕。
    if (decision === 'rejected' && !trimmed) {
      return { ok: false, error: '拒绝变更项必须填写原因' }
    }
    // P2 Flow 6（ADR-026）：写后确认的拒绝 = 用户不要这处改动 → 先回滚文件再记状态。
    // 回滚走基线校验（用户已手工改过 → 冲突，不覆盖其修改）。
    let revertError: string | null = null
    if (decision === 'rejected' && item.status === 'pending' && item.postWrite) {
      const r = this.revertItem(item)
      if (!r.ok) revertError = r.error
    }
    let next: ChangeSet
    try {
      next = reviewItem(set, itemId, decision, trimmed || undefined)
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
    const data = this.loadAll()
    data.sets[sessionId] = next
    this.write(data, [
      {
        session: sessionId,
        type: 'changeset.reviewed',
        detail: {
          changeId: next.id,
          itemId,
          decision,
          ...(trimmed ? { reason: trimmed } : {}),
          ...(revertError ? { revertError } : {}),
        },
      },
    ])
    if (revertError) {
      return { ok: false, error: `审核已记录，但回滚失败：${revertError}` }
    }
    return { ok: true, set: next }
  }

  /** 记录一次真实文件变更（write/edit/diff apply 后调用）。
   *  默认状态 applied（执行前已经过授权，一体式语义 D10）。
   *  P2 Flow 6（ADR-026）：`postWriteReview=true`（strict 档逐次授权后的写入）→ 状态 pending + postWrite，
   *  文件已落盘（模型可继续读改），待用户在交付包确认为 applied 或拒绝回滚。
   *  首次写入时把写前内容复制为变更集自有基线；后续写入保留首次基线，避免 .nf-bak 被覆盖后回滚错版本。
   *  preWrite：调用方在写入前捕获的原始内容（content=null=新建文件）。缺省时才回退读 .nf-bak——
   *  快照失败/被任务边界清理时，不能把已存在文件误判为新建（回滚会删文件而不是恢复）。 */
  recordMutation(
    sessionId: string,
    filePath: string,
    preWrite?: { content: string | null },
    postWriteReview = false,
  ): ChangeSet {
    const data = this.loadAll()
    const existing = data.sets[sessionId]
    const at = new Date().toISOString()
    const itemId = itemIdFor(filePath)
    const afterContent = readText(filePath)
    const afterHash = afterContent === null ? null : hashContent(afterContent)
    const bakPath = `${filePath}.nf-bak`
    const existingItem = existing?.items.find((i) => i.id === itemId)
    const baselinePath = baselineFile(this.filePath, sessionId, itemId)
    const extraWrites: StateWrite[] = []

    let baseHash: string | null = existingItem?.baseHash ?? null
    let snapshotRef: string | null = null
    let baselineContent: string | null = null

    if (existingItem) {
      // 已有条目：保留首次基线；旧格式 snapshotRef 若仍与 baseHash 一致，可迁移到自有基线文件
      if (baseHash !== null) {
        if (existsSync(baselinePath)) {
          snapshotRef = baselinePath
          baselineContent = this.pendingRead?.(baselinePath) ?? readText(baselinePath)
        } else if (existingItem.snapshotRef && existsSync(existingItem.snapshotRef)) {
          const oldSnapshot = readText(existingItem.snapshotRef)
          if (oldSnapshot !== null && hashContent(oldSnapshot) === baseHash) {
            extraWrites.push(baselineWrite(baselinePath, oldSnapshot))
            snapshotRef = baselinePath
            baselineContent = oldSnapshot
          }
        }
      }
    } else {
      // 新条目：优先用调用方写入前捕获的内容；缺省回退 .nf-bak（本次写入前的内容）
      let baseContent: string | null
      if (preWrite) {
        baseContent = preWrite.content
      } else {
        baseContent = existsSync(bakPath) ? readText(bakPath) : null
      }
      if (baseContent !== null) {
        baseHash = hashContent(baseContent)
        extraWrites.push(baselineWrite(baselinePath, baseContent))
        snapshotRef = baselinePath
        baselineContent = baseContent
      }
    }

    // P2 Flow 6（ADR-026）：真实 diff = 基线内容 ↔ 写后内容。
    const diff = buildUnifiedDiff(filePath, baselineContent, afterContent)
    const item: ChangeItem = {
      id: itemId,
      path: filePath,
      baseHash,
      afterHash,
      snapshotRef,
      status: postWriteReview ? 'pending' : 'applied',
      ...(postWriteReview ? { postWrite: true } : {}),
      ...(diff !== null ? { diff } : {}),
    }
    if (!existing) {
      const set = createChangeSet(`change-${Date.now()}`, [item], at)
      const applied: ChangeSet = {
        ...set,
        items: set.items.map((i) => ({ ...i, status: postWriteReview ? 'pending' : 'applied' })),
        status: postWriteReview ? 'proposed' : 'applied',
        updatedAt: at,
      }
      data.sets[sessionId] = applied
      this.write(
        data,
        [
          {
            session: sessionId,
            type: 'changeset.proposed',
            detail: { changeId: applied.id, files: [filePath], baseHash },
          },
          // 写后确认（pending）不发 applied——等用户确认（changeset.reviewed approved）再体现
          ...(postWriteReview
            ? []
            : [
                {
                  session: sessionId,
                  type: 'changeset.applied' as const,
                  detail: { changeId: applied.id, files: [filePath] },
                },
              ]),
        ],
        extraWrites,
      )
      return applied
    }
    const found = Boolean(existingItem)
    const items = found
      ? existing.items.map((i) => {
          if (i.id !== item.id) return i
          // 已确认 applied 的条目被再次写入：保持 applied（一体式事实不被后续写洗回 pending）；
          // 仍处 pending（写后待确认）的条目保持 pending。postWrite 标记跟随最终状态。
          const status = i.status === 'applied' ? ('applied' as const) : item.status
          return {
            ...item,
            status,
            ...(status === 'applied' ? { postWrite: undefined } : {}),
            ...(i.reviewReason ? { reviewReason: i.reviewReason } : {}),
          } as ChangeItem
        })
      : [...existing.items, item]
    const next: ChangeSet = {
      ...existing,
      items,
      // 其他变更项仍有冲突时不得把整集状态洗成 applied（否则回滚会静默跳过冲突）
      status: items.some((i) => i.status === 'conflicted')
        ? 'conflicted'
        : items.some((i) => i.status === 'pending' && i.postWrite)
          ? 'proposed'
          : 'applied',
      updatedAt: at,
    }
    data.sets[sessionId] = next
    const events: StoreEvent[] = []
    if (!found) {
      events.push({
        session: sessionId,
        type: 'changeset.proposed',
        detail: { changeId: next.id, files: [filePath], baseHash },
      })
    }
    // 写后待确认的写入不发 applied（等用户确认）；一体式写入保持既有事件
    if (!postWriteReview && !(found && item.status === 'pending')) {
      events.push({
        session: sessionId,
        type: 'changeset.applied',
        detail: { changeId: next.id, files: [filePath] },
      })
    }
    this.write(data, events, extraWrites)
    return next
  }

  /** 单文件回滚（基线校验语义与 tools.revertWithBaseline / revert() 一致）：
   *  当前内容必须仍是本变更集产物（afterHash 校验），否则拒绝覆盖。
   *  新建文件（baseHash=null）→ 删除；已有文件 → 写回基线内容。 */
  private revertItem(item: ChangeItem): { ok: true } | { ok: false; error: string } {
    const nowContent = readText(item.path)
    const nowHash = nowContent === null ? null : hashContent(nowContent)
    if (nowHash !== item.afterHash) {
      this.markItemConflict(item.id, `内容已被外部修改（当前哈希与变更集记录不符）`)
      return { ok: false, error: '文件内容已被外部修改，已拒绝覆盖（记为冲突）' }
    }
    if (item.baseHash === null) {
      // 新建文件 → 删除。2026-11-17 的 symlink 教训：不得跟随链接删根外目标（lstat 先判）
      try {
        if (existsSync(item.path) && lstatSync(item.path).isSymbolicLink()) {
          return { ok: false, error: '目标已被替换为符号链接，拒绝删除' }
        }
        if (existsSync(item.path)) unlinkSync(item.path)
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) }
      }
      return { ok: true }
    }
    const baseline = item.snapshotRef
      ? (this.pendingRead?.(item.snapshotRef) ?? readText(item.snapshotRef))
      : null
    if (baseline === null || hashContent(baseline) !== item.baseHash) {
      this.markItemConflict(item.id, '基线内容缺失或与记录不符')
      return { ok: false, error: '基线内容缺失或与记录不符，已拒绝覆盖（记为冲突）' }
    }
    try {
      writeFileSync(item.path, baseline, 'utf-8')
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
    return { ok: true }
  }

  private markItemConflict(itemId: string, reason: string): void {
    // 找到 item 所属的会话并标记冲突（review 的调用方已在 write 后重载——这里只是补状态）
    const data = this.loadAll()
    for (const sid of Object.keys(data.sets)) {
      const set = data.sets[sid]
      const item = set.items.find((i) => i.id === itemId)
      if (!item) continue
      const next = markConflict(set, itemId, item.baseHash, item.afterHash)
      data.sets[sid] = next
      this.write(data, [
        {
          session: sid,
          type: 'changeset.conflict_detected',
          detail: { changeId: next.id, file: item.path, reason },
        },
      ])
      return
    }
  }

  /** 单文件回滚**前**的基线查询：返回本变更集写下的结果**哈希**（供 applyDiff.revert 校验）。
   *  2026-11-29 审计修复（P1-3-11）：原实现先无条件覆盖、再 recordRevert 标记 reverted，
   *  中间没有任何基线校验——用户之后的手工修改被静默冲掉，状态却显示「已回滚」。
   *  变更集不存 after 内容、只存 afterHash（整集回滚也用同一个哈希比较），故这里返回哈希。
   *  返回 undefined 表示该文件不在本变更集的 applied 项里（调用方走旧行为）。 */
  expectedAfterHash(sessionId: string, filePath: string): string | null | undefined {
    const set = this.get(sessionId)
    if (!set) return undefined
    const item = set.items.find((i) => path.resolve(i.path) === path.resolve(filePath))
    // P2（ADR-026）：写后待确认项（pending+postWrite）同样可单文件回滚
    if (!item || (item.status !== 'applied' && !(item.status === 'pending' && item.postWrite)))
      return undefined
    return item.afterHash
  }

  /** 单文件回滚后同步状态。`conflicted=true` 时记成冲突而不是已回滚。 */
  recordRevert(sessionId: string, filePath: string, conflicted = false): ChangeSet | null {
    const set = this.get(sessionId)
    if (!set) return null
    const item = set.items.find((i) => path.resolve(i.path) === path.resolve(filePath))
    if (!item || (item.status !== 'applied' && !(item.status === 'pending' && item.postWrite)))
      return set
    const next = revertChangeSet(set, { [item.id]: !conflicted })
    const data = this.loadAll()
    data.sets[sessionId] = next
    this.write(data, [
      conflicted
        ? {
            session: sessionId,
            type: 'changeset.conflict_detected',
            detail: { changeId: next.id, file: filePath },
          }
        : {
            session: sessionId,
            type: 'changeset.reverted',
            detail: { changeId: next.id, files: [filePath] },
          },
    ])
    return next
  }

  /** 回滚整个变更集：先校验当前内容仍是本变更集产物，否则冲突且不覆盖。 */
  revert(sessionId: string): RevertResult {
    const set = this.get(sessionId)
    if (!set) return { ok: false, reverted: [], conflicted: [], error: '无变更集' }
    let current = set
    const reverted: string[] = []
    // 已处于 conflicted 的项也必须在结果中暴露（不能因状态被洗掉而静默跳过）
    const conflicted: string[] = set.items
      .filter((i) => i.status === 'conflicted')
      .map((i) => i.path)
    const outcomes: Record<string, boolean> = {}
    const restoreWrites: StateWrite[] = []
    for (const item of set.items) {
      // P2（ADR-026）：applied 或 写后待确认（pending+postWrite——文件已落盘）都可回滚
      if (item.status !== 'applied' && !(item.status === 'pending' && item.postWrite)) continue
      const nowContent = readText(item.path)
      const nowHash = nowContent === null ? null : hashContent(nowContent)
      if (nowHash !== item.afterHash) {
        current = markConflict(current, item.id, item.baseHash, nowHash)
        conflicted.push(item.path)
        continue
      }
      if (item.baseHash === null) {
        // 新建文件：回滚 = 删除（仅当仍是本变更集产物）
        try {
          if (existsSync(item.path)) unlinkSync(item.path)
          outcomes[item.id] = true
          reverted.push(item.path)
        } catch {
          outcomes[item.id] = false
          conflicted.push(item.path)
        }
        continue
      }
      // 只使用变更集自有基线（或旧格式快照且内容哈希仍等于 baseHash）
      // WAL 重放窗口：基线写入可能仍待落盘（状态记录已保留）——优先读已提交意图，避免误判 conflict
      const baseline = item.snapshotRef
        ? (this.pendingRead?.(item.snapshotRef) ?? readText(item.snapshotRef))
        : null
      if (baseline === null || hashContent(baseline) !== item.baseHash) {
        current = markConflict(current, item.id, item.baseHash, nowHash)
        outcomes[item.id] = false
        conflicted.push(item.path)
        continue
      }
      // 2026-11-17 审查修复：基线恢复写入交给事务层（与变更集状态同一次 WAL 提交），
      // 不再直写可预测的 `.nf-restore` 临时文件（symlink 可重定向到项目外），也消除“文件已恢复但状态未提交”的崩溃窗口。
      restoreWrites.push({ filePath: item.path, content: baseline })
      outcomes[item.id] = true
      reverted.push(item.path)
    }
    // 冲突项已是 conflicted（revertChangeSet 跳过非 applied 项）
    const next = revertChangeSet(current, outcomes)
    const data = this.loadAll()
    data.sets[sessionId] = next
    const events: StoreEvent[] = []
    for (const file of reverted) {
      events.push({
        session: sessionId,
        type: 'changeset.reverted',
        detail: { changeId: next.id, files: [file] },
      })
    }
    for (const file of conflicted) {
      events.push({
        session: sessionId,
        type: 'changeset.conflict_detected',
        detail: { changeId: next.id, file },
      })
    }
    const commitResult = this.write(data, events, restoreWrites)
    const commitError =
      commitResult && !commitResult.applied
        ? (commitResult.error ?? '变更集状态提交未完成（已保留 WAL 待重放）')
        : undefined
    return {
      ok: conflicted.length === 0 && reverted.length > 0 && !commitError,
      reverted,
      conflicted,
      ...(commitError
        ? { error: commitError }
        : conflicted.length > 0
          ? { error: `有 ${conflicted.length} 个文件与基线不一致，已拒绝覆盖` }
          : {}),
    }
  }

  clear(sessionId: string): void {
    const data = this.loadAll()
    delete data.sets[sessionId]
    this.write(data, [])
    try {
      rmSync(
        path.join(
          path.dirname(this.filePath),
          'changeset-baselines',
          sessionId.replace(/[^A-Za-z0-9._-]/g, '_'),
        ),
        { recursive: true, force: true },
      )
    } catch {
      /* 清理失败不阻断 */
    }
  }
}
