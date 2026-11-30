// 2026-11-29 审计修复（P1-3-1）：问题关闭的验收门禁从 renderer 按钮 disabled 移到 main。
// 原实现的「门禁」只是一个 disabled 属性——绕过 UI（直接调 IPC / renderer 竞态 / 陈旧副本）即可
// 把未过验收的问题写成 closed，而台账又是持久化 + 跨设备同步的，错误状态会被复制出去。
//
// 两层断言：
//  1. 领域纯函数（newlyClosedProblems / closeGateRejection）——只拦「新关闭」，缺数据放行
//  2. 真实 IPC handler（problems:save）+ 真实 store——拒绝时**不落盘**，且回传 main 权威列表
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const UD = '/tmp/nf-close-gate'

const handlers = new Map<string, (...args: unknown[]) => unknown>()
vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? UD : path.join(UD, name)),
  },
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn),
  },
  BrowserWindow: { getFocusedWindow: () => null, fromWebContents: () => null },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  Menu: { setApplicationMenu: () => {} },
  shell: { openExternal: async () => {} },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.from(''),
    decryptString: () => '',
  },
}))

import { closeGateRejection, newlyClosedProblems } from '../../src/domain/problemLedger'
import type { LedgerProblem } from '../../src/domain/problemLedger'
import { ProblemLedgerStore } from '../../src/main/problemLedgerStore'

function prob(over: Partial<LedgerProblem> & { id: string }): LedgerProblem {
  return {
    title: '问题 ' + over.id,
    status: 'executing',
    updatedAt: '10:00',
    updatedAtIso: '2026-11-29T10:00:00.000Z',
    revision: 1,
    ...over,
  }
}

describe('newlyClosedProblems / closeGateRejection（领域）', () => {
  it('只挑出「非 closed → closed」的条目（同步/改名重复保存不重复校验）', () => {
    const existing = [prob({ id: 'a', status: 'closed' }), prob({ id: 'b', status: 'executing' })]
    const incoming = [
      prob({ id: 'a', status: 'closed', title: '改名' }),
      prob({ id: 'b', status: 'closed' }),
      prob({ id: 'c', status: 'closed' }), // 新条目直接以 closed 写入也算关闭
    ]
    expect(newlyClosedProblems(incoming, existing).map((p) => p.id)).toEqual(['b', 'c'])
  })

  it('未过验收（failed / incomplete）→ 拒绝并给出可读原因', () => {
    const p = prob({ id: 'a', status: 'closed', sessionId: 's1', title: '登录页' })
    expect(closeGateRejection(p, () => 'failed')).toBe(
      '验收未通过（failed）——不能关闭问题「登录页」',
    )
    expect(closeGateRejection(p, () => 'incomplete')).toMatch(/incomplete/)
  })

  it('passed / passed-with-waivers → 放行', () => {
    const p = prob({ id: 'a', status: 'closed', sessionId: 's1' })
    expect(closeGateRejection(p, () => 'passed')).toBeNull()
    expect(closeGateRejection(p, () => 'passed-with-waivers')).toBeNull()
  })

  it('无 sessionId（旧数据）→ 放行（不因缺字段阻断历史台账）', () => {
    expect(closeGateRejection(prob({ id: 'a', status: 'closed' }), () => 'failed')).toBeNull()
  })

  // 2026-11-30 全量审计 P1-10：有 sessionId 但查不到记录不再默认放行。
  // 原行为让「无验收记录」变成隐形通行证（用户勾选「无验收来源」的显式路径形同虚设）。
  it('有 sessionId 但无验收记录 → 拒绝并指引显式确认', () => {
    const rej = closeGateRejection(prob({ id: 'a', status: 'closed', sessionId: 's1' }), () => null)
    expect(rej).toContain('验收记录缺失')
    expect(rej).toContain('无验收来源')
  })
})

describe('problems:save 门禁（真实 IPC handler + 真实 store）', { timeout: 30_000 }, () => {
  let baseDir = ''

  beforeEach(() => {
    rmSync(UD, { recursive: true, force: true })
    baseDir = path.join(UD, 'config')
    mkdirSync(baseDir, { recursive: true })
    handlers.clear()
  })
  afterEach(() => {
    rmSync(UD, { recursive: true, force: true })
  })

  it('关闭未过验收的问题 → 整次保存被拒，且台账不被改写', async () => {
    const { registerIpc } = await import('../../src/main/ipc.js')
    const acceptance = await import('../../src/main/acceptanceStore.instance.js')
    registerIpc()

    // 台账先落一条 executing（无人能关它，因为验收门禁不放行）
    const seed = new ProblemLedgerStore({ baseDir })
    const r0 = seed.save([prob({ id: 'a', status: 'executing', sessionId: 'sess-gate' })])
    expect(r0.ok).toBe(true)

    // 验收记录：0 项 → incomplete（没有任何验收来源）
    acceptance.getAcceptanceStore().derive('sess-gate', [], 'manual')

    const save = handlers.get('problems:save')!
    const rejected = (await save(
      {},
      {
        problems: [prob({ id: 'a', status: 'closed', sessionId: 'sess-gate' })],
      },
    )) as { ok: boolean; problems: LedgerProblem[]; error?: string }

    expect(rejected.ok).toBe(false)
    expect(rejected.error).toContain('incomplete')
    // 回传 main 权威（仍是 executing），renderer 据此回滚乐观更新
    expect(rejected.problems[0]?.status).toBe('executing')

    // 磁盘上确实没被改写（拒绝发生在 save 之前，不是只回了个错）
    const onDisk = new ProblemLedgerStore({ baseDir }).load().problems
    expect(onDisk.find((p) => p.id === 'a')?.status).toBe('executing')
  })

  it('验收通过 → 允许关闭（门禁不是一律拒绝）', async () => {
    const { registerIpc } = await import('../../src/main/ipc.js')
    const acceptance = await import('../../src/main/acceptanceStore.instance.js')
    registerIpc()

    const seed = new ProblemLedgerStore({ baseDir })
    seed.save([prob({ id: 'b', status: 'executing', sessionId: 'sess-ok' })])
    const rec = acceptance.getAcceptanceStore().derive('sess-ok', ['跑通登录'], 'manual')!
    // I21：验收通过必须有证据或手工理由——这里给手工理由（无真实执行证据时的人为确认路径）
    acceptance.getAcceptanceStore().mark('sess-ok', rec.items[0]!.id, 'passed', {
      manualReason: '本轮手工回归确认',
    })

    const save = handlers.get('problems:save')!
    const ok = (await save(
      {},
      {
        problems: [prob({ id: 'b', status: 'closed', sessionId: 'sess-ok' })],
      },
    )) as { ok: boolean; error?: string }

    expect(ok.ok).toBe(true)
    expect(ok.error).toBeUndefined()
    expect(
      new ProblemLedgerStore({ baseDir }).load().problems.find((p) => p.id === 'b')?.status,
    ).toBe('closed')
  })

  // 2026-11-29：problem.closed 的发射点从 renderer 移到 main（renderer 乐观发会在门禁拒绝时污染审计链）。
  // 这里直接断言「谁发、发给哪个会话、载荷带 problemId」，而不是靠 renderer 侧的行为推断。
  it('关闭成功 → main 写 problem.closed（session 取自原条目，载荷带 problemId）', async () => {
    const { registerIpc } = await import('../../src/main/ipc.js')
    const acceptance = await import('../../src/main/acceptanceStore.instance.js')
    const { setTimelineUserData, resetTimelineRuntimeState, timelineFile } =
      await import('../../src/main/timelineLogger.js')
    const { readFileSync } = await import('node:fs')

    setTimelineUserData(UD)
    resetTimelineRuntimeState()
    registerIpc()

    const seed = new ProblemLedgerStore({ baseDir })
    seed.save([prob({ id: 'c', status: 'executing', sessionId: 'sess-tl' })])
    const rec = acceptance.getAcceptanceStore().derive('sess-tl', ['跑通登录'], 'manual')!
    acceptance.getAcceptanceStore().mark('sess-tl', rec.items[0]!.id, 'passed', {
      manualReason: '手工确认',
    })

    const save = handlers.get('problems:save')!
    const r = (await save(
      {},
      {
        problems: [prob({ id: 'c', status: 'closed', sessionId: 'sess-tl' })],
      },
    )) as { ok: boolean }
    expect(r.ok).toBe(true)

    const events = readFileSync(timelineFile('sess-tl'), 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { type: string; detail?: Record<string, unknown> })
    const closed = events.filter((e) => e.type === 'problem.closed')
    expect(closed).toHaveLength(1)
    // 2026-11-29（P1-3-17）：载荷补门禁结论——「为什么允许关闭」可回溯
    expect(closed[0]?.detail).toEqual({ problemId: 'c', verdict: 'passed' })
  })

  // 2026-11-29（P1-3-17）：结论必须是**实际算出来的**，不是写死 passed
  it('豁免通过 → verdict 记为 passed-with-waivers（不是硬编码 passed）', async () => {
    const { registerIpc } = await import('../../src/main/ipc.js')
    const acceptance = await import('../../src/main/acceptanceStore.instance.js')
    const { setTimelineUserData, resetTimelineRuntimeState, timelineFile } =
      await import('../../src/main/timelineLogger.js')
    const { readFileSync } = await import('node:fs')

    setTimelineUserData(UD)
    resetTimelineRuntimeState()
    registerIpc()

    const seed = new ProblemLedgerStore({ baseDir })
    seed.save([prob({ id: 'e', status: 'executing', sessionId: 'sess-tl3' })])
    const rec = acceptance.getAcceptanceStore().derive('sess-tl3', ['跑通登录'], 'manual')!
    acceptance
      .getAcceptanceStore()
      .mark('sess-tl3', rec.items[0]!.id, 'waived', { reason: '本轮不适用' })

    const save = handlers.get('problems:save')!
    const r = (await save(
      {},
      {
        problems: [prob({ id: 'e', status: 'closed', sessionId: 'sess-tl3' })],
      },
    )) as { ok: boolean }
    expect(r.ok).toBe(true)

    const closed = readFileSync(timelineFile('sess-tl3'), 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { type: string; detail?: Record<string, unknown> })
      .filter((e) => e.type === 'problem.closed')
    expect(closed[0]?.detail).toEqual({ problemId: 'e', verdict: 'passed-with-waivers' })
  })

  // 无 sessionId（旧数据）：没有门禁可查 → 不带 verdict（不是「通过了」，是「没查」）
  it('旧数据无 sessionId → 事件不带 verdict 字段', async () => {
    const { registerIpc } = await import('../../src/main/ipc.js')
    const { setTimelineUserData, resetTimelineRuntimeState, timelineFile } =
      await import('../../src/main/timelineLogger.js')
    const { readFileSync } = await import('node:fs')

    setTimelineUserData(UD)
    resetTimelineRuntimeState()
    registerIpc()

    const seed = new ProblemLedgerStore({ baseDir })
    seed.save([prob({ id: 'f', status: 'executing' })]) // 无 sessionId

    const save = handlers.get('problems:save')!
    const r = (await save({}, { problems: [prob({ id: 'f', status: 'closed' })] })) as {
      ok: boolean
    }
    expect(r.ok).toBe(true)

    // 无会话 → 落在**日期**文件（timelineFile(undefined)）。
    // 断言「不带 verdict」这一点即可——路径细节不是本用例的关注点。
    const closed = readFileSync(timelineFile(undefined), 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { type: string; detail?: Record<string, unknown> })
      .filter((e) => e.type === 'problem.closed')
    expect(closed).toHaveLength(1)
    expect(closed[0]?.detail).not.toHaveProperty('verdict')
  })

  // 反向：门禁拒绝时不得留下任何 problem.closed（这正是把发射点移进 main 的理由）
  it('关闭被拒 → 不写 problem.closed', async () => {
    const { registerIpc } = await import('../../src/main/ipc.js')
    const acceptance = await import('../../src/main/acceptanceStore.instance.js')
    const { setTimelineUserData, resetTimelineRuntimeState, timelineFile } =
      await import('../../src/main/timelineLogger.js')
    const { existsSync, readFileSync } = await import('node:fs')

    setTimelineUserData(UD)
    resetTimelineRuntimeState()
    registerIpc()

    const seed = new ProblemLedgerStore({ baseDir })
    seed.save([prob({ id: 'd', status: 'executing', sessionId: 'sess-tl2' })])
    acceptance.getAcceptanceStore().derive('sess-tl2', [], 'manual') // 0 项 → incomplete

    const save = handlers.get('problems:save')!
    const r = (await save(
      {},
      {
        problems: [prob({ id: 'd', status: 'closed', sessionId: 'sess-tl2' })],
      },
    )) as { ok: boolean }
    expect(r.ok).toBe(false)

    const file = timelineFile('sess-tl2')
    const events = existsSync(file)
      ? readFileSync(file, 'utf-8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { type: string })
      : []
    expect(events.filter((e) => e.type === 'problem.closed')).toHaveLength(0)
  })
})
