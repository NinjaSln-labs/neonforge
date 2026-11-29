// 2026-11-29 审计修复（P1-3-11）：单文件回滚绕过基线校验却仍标记 reverted。
//
// 原实现：`tools:revert` → `applyDiff.revert(path)` **无条件**用 `.nf-bak` 覆盖当前文件，
// 之后才 `recordRevert` 把状态标成 `reverted`。中间没有任何基线校验。
//
// 后果（实测复现）：用户在本任务写完之后手工改了文件，点「回滚」→ 手工修改被静默冲掉，
// 变更集却显示「已回滚」。这与整集回滚（`changeSetService.revert` 先校验
// `nowHash === item.afterHash` 再覆盖）语义矛盾。
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const UD = '/tmp/nf-revert-baseline'
const handlers = new Map<string, (...args: unknown[]) => unknown>()
vi.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'userData' ? UD : path.join(UD, name)) },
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

import { createHash } from 'node:crypto'
import { revert, snapshot } from '../../src/main/applyDiff'

const sha = (c: string) => createHash('sha256').update(c).digest('hex')

const PROJ = path.join(UD, 'proj')
const FILE = path.join(PROJ, 'a.txt')

function writeBoth(base: string, after: string): void {
  writeFileSync(FILE, base, 'utf-8')
  snapshot(FILE) // 写前快照 → .nf-bak = base
  writeFileSync(FILE, after, 'utf-8') // 变更集应用结果
}

describe('applyDiff.revert：基线校验（领域层）', () => {
  beforeEach(() => {
    rmSync(UD, { recursive: true, force: true })
    mkdirSync(PROJ, { recursive: true })
  })
  afterEach(() => rmSync(UD, { recursive: true, force: true }))

  it('内容与本变更集产物一致 → 正常回滚到基线', () => {
    writeBoth('ORIGINAL', 'AGENT-WROTE')
    expect(revert(FILE, { afterHash: sha('AGENT-WROTE') })).toEqual({ ok: true })
    expect(readFileSync(FILE, 'utf-8')).toBe('ORIGINAL')
  })

  it('内容已被后续改动 → 拒绝覆盖并报冲突（用户的手工修改保留）', () => {
    writeBoth('ORIGINAL', 'AGENT-WROTE')
    writeFileSync(FILE, 'USER-EDITED-LATER', 'utf-8')

    const r = revert(FILE, { afterHash: sha('AGENT-WROTE') })
    expect(r.ok).toBe(false)
    expect(r.ok === false && r.conflict).toBe(true)
    // 最关键的一条：用户的修改还在
    expect(readFileSync(FILE, 'utf-8')).toBe('USER-EDITED-LATER')
  })

  it('文件被外部删除 → 视为冲突，不重建', () => {
    writeBoth('ORIGINAL', 'AGENT-WROTE')
    rmSync(FILE)
    const r = revert(FILE, { afterHash: sha('AGENT-WROTE') })
    expect(r.ok).toBe(false)
    expect(r.ok === false && r.conflict).toBe(true)
    expect(existsSync(FILE)).toBe(false)
  })

  it('无快照 → 报错（与校验无关的既有行为不变）', () => {
    writeFileSync(FILE, 'x', 'utf-8')
    expect(revert(FILE, { afterHash: sha('x') }).ok).toBe(false)
  })

  it('省略 expect → 保留旧行为（无变更集记录的兼容路径）', () => {
    writeBoth('ORIGINAL', 'AGENT-WROTE')
    writeFileSync(FILE, 'LATER', 'utf-8')
    expect(revert(FILE)).toEqual({ ok: true }) // 显式选择的兼容行为
    expect(readFileSync(FILE, 'utf-8')).toBe('ORIGINAL')
  })
})

describe('tools:revert 走变更集时的状态记录（真实 IPC handler）', { timeout: 30_000 }, () => {
  beforeEach(() => {
    rmSync(UD, { recursive: true, force: true })
    mkdirSync(PROJ, { recursive: true })
    handlers.clear()
  })
  afterEach(() => rmSync(UD, { recursive: true, force: true }))

  async function setupApplied(): Promise<{ itemId: string; sessionId: string }> {
    const { getChangeSetService } = await import('../../src/main/changeSetService.instance.js')
    const sessionId = 'sess-revert'
    // 与真实路径同形：写前捕获基线与快照，再写入结果并登记 applied
    writeFileSync(FILE, 'ORIGINAL', 'utf-8')
    snapshot(FILE)
    writeFileSync(FILE, 'AGENT-WROTE', 'utf-8')
    const set = getChangeSetService().recordMutation(sessionId, FILE, { content: 'ORIGINAL' })
    return { itemId: set.items[0]!.id, sessionId }
  }

  it('内容未变 → 回滚成功，条目状态 reverted', async () => {
    const { registerIpc } = await import('../../src/main/ipc.js')
    const { getChangeSetService } = await import('../../src/main/changeSetService.instance.js')
    const { itemId, sessionId } = await setupApplied()
    writeFileSync(FILE, 'AGENT-WROTE', 'utf-8') // 恢复成本变更集产物
    registerIpc()

    const r = (await handlers.get('tools:revert')!({}, { path: FILE, sessionId })) as {
      ok: boolean
    }
    expect(r.ok).toBe(true)
    expect(readFileSync(FILE, 'utf-8')).toBe('ORIGINAL')
    expect(
      getChangeSetService()
        .get(sessionId)
        ?.items.find((i) => i.id === itemId)?.status,
    ).toBe('reverted')
  })

  it('内容被后续改动 → 拒绝回滚，条目状态 conflicted（不是 reverted）', async () => {
    const { registerIpc } = await import('../../src/main/ipc.js')
    const { getChangeSetService } = await import('../../src/main/changeSetService.instance.js')
    const { itemId, sessionId } = await setupApplied()
    writeFileSync(FILE, 'USER-EDITED-LATER', 'utf-8')
    registerIpc()

    const r = (await handlers.get('tools:revert')!({}, { path: FILE, sessionId })) as {
      ok: boolean
      conflict?: boolean
    }
    expect(r.ok).toBe(false)
    expect(r.conflict).toBe(true)
    expect(readFileSync(FILE, 'utf-8')).toBe('USER-EDITED-LATER')
    expect(
      getChangeSetService()
        .get(sessionId)
        ?.items.find((i) => i.id === itemId)?.status,
    ).toBe('conflicted')
  })
})
