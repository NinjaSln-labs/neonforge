import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { ChangeSetService } from '../../src/main/changeSetService'

const TMP = '/tmp/nf-unit-changeset'

describe('ChangeSetService（BC-10 持久化 + 基线校验）', () => {
  let svc: ChangeSetService
  let proj: string
  beforeEach(() => {
    rmSync(TMP, { recursive: true, force: true })
    mkdirSync(TMP, { recursive: true })
    proj = path.join(TMP, 'proj')
    mkdirSync(proj, { recursive: true })
    svc = new ChangeSetService(path.join(TMP, 'changesets.json'))
  })
  afterEach(() => rmSync(TMP, { recursive: true, force: true }))

  it('recordMutation：记录基线/结果哈希与快照；状态 applied', () => {
    const file = path.join(proj, 'a.txt')
    writeFileSync(file, 'old', 'utf-8')
    writeFileSync(`${file}.nf-bak`, 'old', 'utf-8')
    writeFileSync(file, 'new', 'utf-8')
    const set = svc.recordMutation('s1', file)
    expect(set.items).toHaveLength(1)
    expect(set.items[0].status).toBe('applied')
    expect(set.items[0].snapshotRef).toBeTruthy()
    expect(set.items[0].snapshotRef).not.toBe(`${file}.nf-bak`)
    expect(existsSync(set.items[0].snapshotRef as string)).toBe(true)
    expect(set.items[0].baseHash).toBeTruthy()
    expect(set.items[0].afterHash).not.toBe(set.items[0].baseHash)
  })

  it('多次写入：回滚仍恢复首次基线（不被后续 .nf-bak 覆盖）', () => {
    const file = path.join(proj, 'multi.txt')
    writeFileSync(file, 'v1', 'utf-8')
    writeFileSync(`${file}.nf-bak`, 'v1', 'utf-8')
    writeFileSync(file, 'v2', 'utf-8')
    svc.recordMutation('s1', file)
    // 第二次写：takeSnapshot 会把 .nf-bak 覆盖为 v2
    writeFileSync(`${file}.nf-bak`, 'v2', 'utf-8')
    writeFileSync(file, 'v3', 'utf-8')
    svc.recordMutation('s1', file)
    const r = svc.revert('s1')
    expect(r.ok).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe('v1')
  })

  it('冲突状态不被后续写入洗掉；重复回滚仍报告冲突', () => {
    const a = path.join(proj, 'ca.txt')
    const b = path.join(proj, 'cb.txt')
    writeFileSync(a, 'a1')
    writeFileSync(`${a}.nf-bak`, 'a1')
    writeFileSync(a, 'a2')
    svc.recordMutation('s1', a)
    writeFileSync(a, 'external')
    const first = svc.revert('s1')
    expect(first.ok).toBe(false)
    expect(first.conflicted).toContain(a)
    expect(svc.get('s1')?.status).toBe('conflicted')
    // 另一个文件写入后，冲突项仍必须保留
    writeFileSync(b, 'b1')
    writeFileSync(`${b}.nf-bak`, 'b1')
    writeFileSync(b, 'b2')
    svc.recordMutation('s1', b)
    expect(svc.get('s1')?.status).toBe('conflicted')
    const second = svc.revert('s1')
    expect(second.conflicted).toContain(a)
    expect(second.ok).toBe(false)
  })

  it('revert：恢复快照内容；状态 reverted', () => {
    const file = path.join(proj, 'b.txt')
    writeFileSync(file, 'before', 'utf-8')
    writeFileSync(`${file}.nf-bak`, 'before', 'utf-8')
    writeFileSync(file, 'after', 'utf-8')
    svc.recordMutation('s1', file)
    const r = svc.revert('s1')
    expect(r.ok).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe('before')
    expect(svc.get('s1')?.status).toBe('reverted')
  })

  // 2026-11-17 审查修复：旧 `.nf-restore` 可预测临时名不再使用——预置 symlink 不得把基线写到项目外
  it('revert：预置 .nf-restore symlink 不影响回滚（不跟随到项目外）', () => {
    const file = path.join(proj, 'symlink-base.txt')
    const outside = path.join(TMP, 'outside-target.txt')
    writeFileSync(outside, 'outside-original', 'utf-8')
    writeFileSync(file, 'before', 'utf-8')
    writeFileSync(`${file}.nf-bak`, 'before', 'utf-8')
    writeFileSync(file, 'after', 'utf-8')
    svc.recordMutation('s1', file)
    try {
      rmSync(`${file}.nf-restore`, { force: true })
    } catch {
      /* ignore */
    }
    symlinkSync(outside, `${file}.nf-restore`)
    const r = svc.revert('s1')
    expect(r.ok).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe('before')
    expect(readFileSync(outside, 'utf-8')).toBe('outside-original')
  })

  it('revert：外部修改后拒绝覆盖（conflicted）', () => {
    const file = path.join(proj, 'c.txt')
    writeFileSync(file, 'before', 'utf-8')
    writeFileSync(`${file}.nf-bak`, 'before', 'utf-8')
    writeFileSync(file, 'after', 'utf-8')
    svc.recordMutation('s1', file)
    writeFileSync(file, 'external', 'utf-8')
    const r = svc.revert('s1')
    expect(r.ok).toBe(false)
    expect(readFileSync(file, 'utf-8')).toBe('external')
    expect(svc.get('s1')?.status).toBe('conflicted')
  })

  it('preWrite 提供时即使 .nf-bak 缺失，回滚恢复原文件而非删除', () => {
    const file = path.join(proj, 'snapshot-missing.txt')
    writeFileSync(file, 'original', 'utf-8')
    // 模拟快照失败/已被任务边界清理：写后无 .nf-bak
    writeFileSync(file, 'changed', 'utf-8')
    svc.recordMutation('s1', file, { content: 'original' })
    expect(svc.get('s1')?.items[0].baseHash).toBeTruthy()
    const r = svc.revert('s1')
    expect(r.ok).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe('original')
  })

  it('preWrite content=null 表示新建文件：回滚删除', () => {
    const file = path.join(proj, 'created.txt')
    writeFileSync(file, 'new content', 'utf-8')
    svc.recordMutation('s1', file, { content: null })
    expect(svc.get('s1')?.items[0].baseHash).toBeNull()
    const r = svc.revert('s1')
    expect(r.ok).toBe(true)
    expect(existsSync(file)).toBe(false)
  })

  it('clear / 空会话：返回 null 且不阻断', () => {
    expect(svc.get('none')).toBeNull()
    const file = path.join(proj, 'd.txt')
    writeFileSync(file, 'x', 'utf-8')
    svc.recordMutation('s2', file)
    svc.clear('s2')
    expect(svc.get('s2')).toBeNull()
    expect(existsSync(path.join(TMP, 'changesets.json'))).toBe(true)
  })

  it('commit 回调：变更集状态 + 基线文件 + 事件同一事务', () => {
    const file = path.join(proj, 'tx.txt')
    writeFileSync(file, 'new', 'utf-8')
    const commits: Array<{
      writes: Array<{ filePath: string; content: string }>
      events: Array<{ type: string }>
    }> = []
    let emitted = 0
    const txSvc = new ChangeSetService(
      path.join(TMP, 'changesets.json'),
      () => {
        emitted += 1
      },
      (writes, events) => {
        commits.push({ writes, events })
      },
    )
    txSvc.recordMutation('s1', file, { content: 'old' })
    expect(emitted).toBe(0)
    expect(commits).toHaveLength(1)
    expect(commits[0].writes.some((w) => w.filePath.endsWith('changesets.json'))).toBe(true)
    const baseline = commits[0].writes.find((w) => w.filePath.includes('changeset-baselines'))
    expect(baseline?.content).toBe('old')
    expect(commits[0].events.map((e) => e.type)).toEqual([
      'changeset.proposed',
      'changeset.applied',
    ])
    const [proposed, applied] = commits[0].events as Array<{
      type: string
      detail: Record<string, unknown>
    }>
    expect(proposed.detail.files).toEqual([file])
    expect(typeof proposed.detail.changeId).toBe('string')
    expect(typeof proposed.detail.baseHash).toBe('string')
    expect(applied.detail).toEqual({ changeId: proposed.detail.changeId, files: [file] })
  })

  // 2026-11-25 事件语义补课：回滚/冲突事件载荷（changeId/files/file）与真实结果一致——
  // 时间线消费方可直接区分「已回滚」与「基线冲突拒绝覆盖」。
  it('回滚事件载荷语义：reverted 带 changeId+files；外部修改 → conflict_detected 带 changeId+file', () => {
    const emitted: Array<{ type: string; detail?: Record<string, unknown> }> = []
    const es = new ChangeSetService(path.join(TMP, 'changesets-events.json'), (e) =>
      emitted.push(e as never),
    )
    const clean = path.join(proj, 'clean.txt')
    const dirty = path.join(proj, 'dirty.txt')
    writeFileSync(clean, 'after', 'utf-8')
    writeFileSync(dirty, 'after-dirty', 'utf-8')
    es.recordMutation('s1', clean, { content: 'before' })
    es.recordMutation('s1', dirty, { content: 'before-dirty' })
    writeFileSync(dirty, 'external-edit', 'utf-8') // 基线冲突：外部修改
    const r = es.revert('s1')
    expect(r.reverted).toEqual([clean])
    expect(r.conflicted).toEqual([dirty])
    const revertedEvt = emitted.find((e) => e.type === 'changeset.reverted')
    const conflictEvt = emitted.find((e) => e.type === 'changeset.conflict_detected')
    expect(revertedEvt?.detail).toEqual({ changeId: es.get('s1')?.id, files: [clean] })
    expect(conflictEvt?.detail).toEqual({ changeId: es.get('s1')?.id, file: dirty })
    expect(readFileSync(clean, 'utf-8')).toBe('before')
    expect(readFileSync(dirty, 'utf-8')).toBe('external-edit') // 冲突不覆盖
  })

  it('revert：基线仍在 WAL 待落盘时从已提交意图读取（不误判 conflict）', () => {
    const file = path.join(proj, 'tx-baseline.txt')
    writeFileSync(file, 'new', 'utf-8')
    const csFile = path.join(TMP, 'changesets.json')
    let writes: Array<{ filePath: string; content: string }> = []
    const pending = new Map<string, string>()
    const svc = new ChangeSetService(
      csFile,
      () => {},
      (w) => {
        writes = w
        // 模拟事务层：应用状态/恢复写入；但基线写入保持“待重放”（由 pendingRead 提供）
        for (const x of w) {
          if (!x.filePath.includes('changeset-baselines')) writeFileSync(x.filePath, x.content)
        }
      },
      (target) => pending.get(target) ?? null,
    )
    svc.recordMutation('s1', file, { content: 'old' })
    const csWrite = writes.find((w) => w.filePath === csFile)
    const baselineWrite = writes.find((w) => w.filePath.includes('changeset-baselines'))
    expect(csWrite && baselineWrite).toBeTruthy()
    // 模拟：changesets.json 已落盘，基线写入仍待重放（磁盘无基线文件）
    writeFileSync(csFile, csWrite!.content, 'utf-8')
    pending.set(baselineWrite!.filePath, baselineWrite!.content)
    const r = svc.revert('s1')
    expect(r.ok).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe('old')
  })

  // 2026-11-29：逐项审核接线（ADR-019 预留事件 changeset.reviewed 的发射点）
  describe('review（逐项审核）', () => {
    function pendingSet(): { svc: ChangeSetService; itemId: string; emitted: string[] } {
      const emitted: string[] = []
      const es = new ChangeSetService(path.join(TMP, 'changesets-review.json'), (e) =>
        emitted.push(e.type),
      )
      const file = path.join(proj, 'r.txt')
      writeFileSync(file, 'after')
      const set = es.recordMutation('s1', file, { content: 'before' })
      // 生产路径在记录时即为 applied；审核只对 pending 开放——手工降级模拟「待审核」变更集
      const data = JSON.parse(readFileSync(path.join(TMP, 'changesets-review.json'), 'utf-8'))
      data.sets.s1.items[0].status = 'pending'
      data.sets.s1.status = 'proposed'
      writeFileSync(path.join(TMP, 'changesets-review.json'), JSON.stringify(data))
      return { svc: es, itemId: set.items[0].id, emitted }
    }

    it('批准：状态 → approved、集合 → reviewed，并发射 changeset.reviewed', () => {
      const { svc, itemId, emitted } = pendingSet()
      const r = svc.review('s1', itemId, 'approved')
      expect(r.ok).toBe(true)
      const set = svc.get('s1')
      expect(set?.items[0].status).toBe('approved')
      expect(set?.status).toBe('reviewed')
      expect(emitted).toContain('changeset.reviewed')
    })

    it('拒绝必须带原因：空原因 → 拒绝且不落盘、不发事件', () => {
      const { svc, itemId, emitted } = pendingSet()
      const before = JSON.stringify(svc.get('s1'))
      const r = svc.review('s1', itemId, 'rejected', '   ')
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).toMatch(/原因/)
      expect(JSON.stringify(svc.get('s1'))).toBe(before)
      expect(emitted).not.toContain('changeset.reviewed')
    })

    it('拒绝（有原因）：记录 reviewReason；全部拒绝 → 集合 rejected', () => {
      const { svc, itemId } = pendingSet()
      const r = svc.review('s1', itemId, 'rejected', ' 不需要 ')
      expect(r.ok).toBe(true)
      const set = svc.get('s1')
      expect(set?.items[0]).toMatchObject({ status: 'rejected', reviewReason: '不需要' })
      expect(set?.status).toBe('rejected')
    })

    it('已应用的变更项不可审核（不改写既有授权事实）', () => {
      const file = path.join(proj, 'applied.txt')
      writeFileSync(file, 'after')
      const set = svc.recordMutation('s1', file, { content: 'before' })
      const r = svc.review('s1', set.items[0].id, 'rejected', '事后翻案')
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).toMatch(/不可再审核/)
      expect(svc.get('s1')?.items[0].status).toBe('applied')
    })

    it('无变更集 / 变更项不存在 → 明确错误', () => {
      expect(svc.review('none', 'x', 'approved').ok).toBe(false)
      const file = path.join(proj, 'z.txt')
      writeFileSync(file, 'after')
      svc.recordMutation('s1', file, { content: 'before' })
      const r = svc.review('s1', 'nope', 'approved')
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).toMatch(/变更项不存在/)
    })
  })

  // P2 Flow 6（ADR-026）：写后确认（strict 档）——文件已落盘、变更项 pending+postWrite、
  // 载有真实 diff；确认保留 → applied，拒绝（原因必填）→ 回滚该处并记 rejected。
  describe('ChangeSetService（P2 Flow 6 写后确认）', () => {
    it('postWriteReview=true：pending + postWrite + 真实 diff；确认保留 → applied', () => {
      const file = path.join(proj, 'pw.txt')
      writeFileSync(file, 'old-content\n', 'utf-8')
      writeFileSync(file, 'new-content\n', 'utf-8')
      const set = svc.recordMutation('s1', file, { content: 'old-content\n' }, true)
      const item = set.items[0]!
      expect(item.status).toBe('pending')
      expect(item.postWrite).toBe(true)
      expect(item.diff).toContain('-old-content')
      expect(item.diff).toContain('+new-content')
      expect(set.status).toBe('proposed')
      const r = svc.review('s1', item.id, 'approved')
      expect(r.ok).toBe(true)
      expect(svc.get('s1')?.items[0].status).toBe('applied')
    })

    it('拒绝（原因必填）→ 回滚文件恢复基线并记 rejected；空原因拒绝且不回滚', () => {
      const file = path.join(proj, 'pw-reject.txt')
      writeFileSync(file, 'old-content\n', 'utf-8')
      writeFileSync(file, 'new-content\n', 'utf-8')
      const set = svc.recordMutation('s1', file, { content: 'old-content\n' }, true)
      const itemId = set.items[0]!.id
      const bad = svc.review('s1', itemId, 'rejected', '   ')
      expect(bad.ok).toBe(false)
      expect(readFileSync(file, 'utf-8')).toBe('new-content\n') // 未回滚
      const ok = svc.review('s1', itemId, 'rejected', '这处改动不要')
      expect(ok.ok).toBe(true)
      expect(readFileSync(file, 'utf-8')).toBe('old-content\n') // 已回滚
      expect(svc.get('s1')?.items[0]).toMatchObject({
        status: 'rejected',
        reviewReason: '这处改动不要',
      })
    })

    it('拒绝回滚遇到外部修改 → 冲突拒绝覆盖（文件保留用户修改）', () => {
      const file = path.join(proj, 'pw-conflict.txt')
      writeFileSync(file, 'old\n', 'utf-8')
      writeFileSync(file, 'agent-wrote\n', 'utf-8')
      const set = svc.recordMutation('s1', file, { content: 'old\n' }, true)
      writeFileSync(file, 'user-edited\n', 'utf-8') // 外部修改
      const r = svc.review('s1', set.items[0]!.id, 'rejected', '不要')
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).toMatch(/回滚失败/)
      expect(readFileSync(file, 'utf-8')).toBe('user-edited\n') // 不覆盖
    })

    it('postWrite 新建文件被拒 → 删除文件', () => {
      const file = path.join(proj, 'pw-new.txt')
      writeFileSync(file, 'created\n', 'utf-8')
      const set = svc.recordMutation('s1', file, { content: null }, true)
      const r = svc.review('s1', set.items[0]!.id, 'rejected', '不要这个文件')
      expect(r.ok).toBe(true)
      expect(existsSync(file)).toBe(false)
    })

    it('已应用项再次写入保持 applied（一键回滚仍可用）；pending 项再次写入保持 pending', () => {
      const file = path.join(proj, 'pw-rewrite.txt')
      writeFileSync(file, 'v1\n', 'utf-8')
      writeFileSync(file, 'v2\n', 'utf-8')
      svc.recordMutation('s1', file, { content: 'v1\n' }, false) // 一体式 applied
      writeFileSync(file, 'v3\n', 'utf-8')
      const after = svc.recordMutation('s1', file, undefined, false)
      expect(after.items[0].status).toBe('applied')

      const f2 = path.join(proj, 'pw-rewrite2.txt')
      writeFileSync(f2, 'a\n', 'utf-8')
      writeFileSync(f2, 'b\n', 'utf-8')
      svc.recordMutation('s1', f2, { content: 'a\n' }, true) // 写后待确认
      writeFileSync(f2, 'c\n', 'utf-8')
      const next = svc.recordMutation('s1', f2, undefined, true)
      expect(next.items.find((i) => i.path === f2)?.status).toBe('pending')
    })
  })

  // ADR-027（Flow 8 退出确认）：pending 项跨会话汇总——退出是全局动作，不能只看当前会话。
  describe('ChangeSetService（ADR-027 pendingCount 跨会话计数）', () => {
    function pendingFile(session: string, name: string): void {
      const file = path.join(proj, name)
      writeFileSync(file, 'before\n', 'utf-8')
      writeFileSync(file, 'after\n', 'utf-8')
      svc.recordMutation(session, file, { content: 'before\n' }, true)
    }

    it('无变更集 → 0；applied 项不计；多个会话的 pending 项相加', () => {
      expect(svc.pendingCount()).toBe(0)
      const applied = path.join(proj, 'applied.txt')
      writeFileSync(applied, 'a\n', 'utf-8')
      writeFileSync(applied, 'b\n', 'utf-8')
      svc.recordMutation('s-applied', applied, { content: 'a\n' }, false) // 一体式 applied
      expect(svc.pendingCount()).toBe(0)

      pendingFile('s-a', 'p-a.txt')
      pendingFile('s-b', 'p-b.txt')
      pendingFile('s-b', 'p-c.txt')
      expect(svc.pendingCount()).toBe(3)

      // 确认保留一处 → 计数减一（退出确认只提醒真正未决的改动）
      const itemA = svc.get('s-a')?.items[0]
      const r = svc.review('s-a', itemA!.id, 'approved')
      expect(r.ok).toBe(true)
      expect(svc.pendingCount()).toBe(2)
    })
  })
})
