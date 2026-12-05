// P3a（ADR-024）：原子边界 IPC handler 的 L1 锁定——headless 驱动真实 registerIpc 注册的 handler。
// 覆盖：planned-files:reset-task-plan（清单替换 + approved 复位 + planConfirmed 置真 + 外侧放行）
// 与 planned-files:unconfirm-plan（保留存档 + 撤销确认位 + 外侧关门）。
// electron mock 面与 mainEmitters.test.ts 同源（registerIpc 依赖链）。
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { toolRegistry, type ToolResult } from '../../src/main/tools'

const UD = '/tmp/nf-planned-ipc-harness'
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

describe('planned-files 原子边界 IPC（P3a / ADR-024）', { timeout: 30_000 }, () => {
  beforeEach(async () => {
    handlers.clear()
    rmSync(UD, { recursive: true, force: true })
    mkdirSync(path.join(UD, 'config'), { recursive: true })
    mkdirSync(path.join(UD, 'logs'), { recursive: true })
    // 单例的进程内 cache 跨用例残留——每用例复位（磁盘已删，reset 后 cache=EMPTY）
    const store = await import('../../src/main/plannedFilesStore.instance.js')
    store.getPlannedFilesStore().reset()
  })
  afterAll(() => {
    rmSync(UD, { recursive: true, force: true })
  })

  async function boot() {
    const { initTools } = await import('../../src/main/tools.js')
    const { registerIpc } = await import('../../src/main/ipc.js')
    initTools()
    registerIpc()
  }
  // 外侧门观测（与 hardOrderGate 同款）：approve-files 的 policy 分支读 planConfirmedRef
  const inner = (r: ToolResult): ToolResult => r.data as ToolResult
  async function approveGateOpen(): Promise<boolean> {
    const r = await toolRegistry.execute('approve-files', { summary: 'x', files: [] }, {})
    return inner(r).ok === true
  }

  it('reset-task-plan：新清单替换 + approved=false + planConfirmed=true + main 外侧放行', async () => {
    await boot()
    const store = await import('../../src/main/plannedFilesStore.instance.js')
    // 预置上一任务事实：清单 + 已批准
    store.getPlannedFilesStore().add(['/proj/old-task.ts'])
    expect(store.getPlannedFilesStore().loadPlan().approved).toBe(true)

    const handler = handlers.get('planned-files:reset-task-plan')!
    expect(handler).toBeTypeOf('function')
    const data = (await handler({}, ['/proj/new-a.ts', '/proj/new-b.ts'])) as {
      files: string[]
      approved: boolean
      planConfirmed: boolean
    }
    // 上一任务文件绝不混入；批准事实复位；确认位置真
    expect(data).toEqual({
      files: ['/proj/new-a.ts', '/proj/new-b.ts'],
      approved: false,
      planConfirmed: true,
    })
    expect(store.getPlannedFilesStore().loadPlan()).toEqual({
      files: ['/proj/new-a.ts', '/proj/new-b.ts'],
      approved: false,
      planConfirmed: true,
    })
    // 外侧：approve-files 硬序门读到 planConfirmed=true 应放行（syncPlanConfirmed 的一致性）
    expect(await approveGateOpen()).toBe(true)
  })

  it('unconfirm-plan：保留 files 存档 + planConfirmed=false + main 外侧关门', async () => {
    await boot()
    const store = await import('../../src/main/plannedFilesStore.instance.js')
    store.getPlannedFilesStore().addPlan(['/proj/src/app.ts'])
    expect(await approveGateOpen()).toBe(true)

    const handler = handlers.get('planned-files:unconfirm-plan')!
    const data = (await handler({})) as { files: string[]; planConfirmed: boolean }
    expect(data).toEqual({
      files: ['/proj/src/app.ts'],
      approved: false,
      planConfirmed: false,
    })
    expect(await approveGateOpen()).toBe(false)
  })

  it('reset-task-plan 参数非法 → 不改 store（返回当前状态）', async () => {
    await boot()
    const store = await import('../../src/main/plannedFilesStore.instance.js')
    store.getPlannedFilesStore().addPlan(['/proj/keep.ts'])
    const handler = handlers.get('planned-files:reset-task-plan')!
    const data = (await handler({}, 'not-an-array')) as { files: string[]; planConfirmed: boolean }
    expect(data.files).toEqual(['/proj/keep.ts'])
    expect(data.planConfirmed).toBe(true)
  })
})
