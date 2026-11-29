// 2026-11-29 审计修复（P1-3-9 / 不变式 I20）：
// 「只有已注册且 active 的扩展能力可调用」——原先 `canInvoke` 只覆盖 git/mcp，
// `search`（code-rag 扩展能力）与 6 个 LSP 工具直接注册、调用时不查注册表：
// 用户在设置页停用扩展后，模型仍可检索/查询代码。
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/nf-extension-gate', isPackaged: false },
  ipcMain: { handle: () => {} },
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

import { initPlugins, pluginRegistry } from '../../src/main/pluginSystem'
import { initTools, toolRegistry } from '../../src/main/tools'
import { registerLspTools } from '../../src/main/lsp'

type ExecResult = { ok?: boolean; error?: string }

async function exec(name: string, args: Record<string, unknown>): Promise<ExecResult> {
  // 走真实注册表执行入口（含 decide → tool.execute 全链），不是直接调 execute 绕过门禁
  const r = await toolRegistry.execute(name, args, {
    rootPath: '/tmp/nf-extension-gate',
    approved: true,
  })
  return { ok: r.ok, ...(r.error ? { error: r.error } : {}) }
}

describe('I20：停用扩展后其能力不可调用', () => {
  beforeEach(() => {
    initPlugins()
    initTools()
    // LSP 工具不在 initTools 里——由 main 启动时的 registerIpc 注册（ipc.ts:63）
    registerLspTools(toolRegistry)
  })

  it('search：启用时可调用，停用 code-rag 后被拒绝', async () => {
    expect(pluginRegistry.canInvoke('code-rag', 'search').allowed).toBe(true)
    await exec('search', { query: 'anything' }) // 启用时不报门禁错

    pluginRegistry.setActive('code-rag', false)
    const r = await exec('search', { query: 'anything' })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('未激活')
  })

  it('LSP 工具：停用 language-server 后全部被拒绝', async () => {
    pluginRegistry.setActive('language-server', false)
    for (const name of [
      'find_definition',
      'find_references',
      'get_imports',
      'get_call_chain',
      'get_type_info',
      'get_diagnostics',
    ]) {
      const r = await exec(name, {})
      expect(r.ok, `${name} 应被拒绝`).toBe(false)
      expect(r.error, `${name}`).toContain('未激活')
    }
  })

  it('重新启用 → 恢复可调用（生命周期可逆）', async () => {
    pluginRegistry.setActive('code-rag', false)
    expect((await exec('search', { query: 'x' })).ok).toBe(false)
    pluginRegistry.setActive('code-rag', true)
    expect((await exec('search', { query: 'x' })).ok).toBe(true)
  })

  it('git 行为不变（回归：既有门禁仍生效）', async () => {
    pluginRegistry.setActive('git', false)
    const r = await exec('git', { action: 'status' })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('未激活')
  })
})
