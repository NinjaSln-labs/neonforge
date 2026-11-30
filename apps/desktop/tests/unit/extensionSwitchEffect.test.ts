// 2026-12-01 全量审计 D-24：扩展「停用」对 mcp-bridge / stats 无效果
//
// 审计原文：`pluginSystem.ts:353-384`、`ipc.ts:488-499`——
//   · `mcp-bridge` 声明的能力 `call` 没有任何消费方：真正的 MCP 调用走
//     `mcp:<server>` 每服务器扩展（mcpManager 动态注册），设置页停用 `mcp-bridge`
//     不影响任何 `mcp` 工具调用。
//   · `stats` 扩展没有消费方，也没有实现（纯装饰条目）。
//
// 处置：`mcp-bridge` 成为 MCP 调用的总开关（`tools.ts` 的 `mcp` 工具在调用前
// 检查 `mcp-bridge` 扩展是否 active）；`stats` 删除（不保留空壳开关）。
import { describe, it, expect, beforeEach, vi } from 'vitest'

const { callToolMock, refreshMock } = vi.hoisted(() => ({
  callToolMock: vi.fn(async () => ({ ok: true, data: 'called' })),
  refreshMock: vi.fn(async () => ({ servers: [] })),
}))

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/nf-unit-ext-switch' },
  shell: { openExternal: vi.fn() },
}))
// mcp 工具只在总开关放行后才会走到 McpManager——计数即可证明是否触达
vi.mock('../../src/main/mcpManager.instance.js', () => ({
  getMcpManager: () => ({ refresh: refreshMock, callTool: callToolMock }),
}))

const { PluginRegistry, BUILTIN_EXTENSIONS, pluginRegistry, setPluginTimelineSink, initPlugins } =
  await import('../../src/main/pluginSystem')
const { initTools, toolRegistry } = await import('../../src/main/tools')

describe('D-24：内置扩展开关具有真实效果', () => {
  beforeEach(() => {
    setPluginTimelineSink(() => {})
    initPlugins()
    initTools()
    callToolMock.mockClear()
  })

  it('内置扩展清单不含无实现的 stats（装饰扩展已删除）', () => {
    expect(BUILTIN_EXTENSIONS.map((e) => e.name)).not.toContain('stats')
    // 负对照：删除前清单里有 stats（本断言红）——它没有任何消费方
    expect(BUILTIN_EXTENSIONS).toHaveLength(4)
  })

  it('mcp-bridge 停用 → MCP 调用总开关关闭（canInvoke 拒绝）', () => {
    const r = new PluginRegistry()
    for (const ext of BUILTIN_EXTENSIONS) r.register(ext)
    expect(r.canInvoke('mcp-bridge', 'call')).toMatchObject({ allowed: true })
    expect(r.setActive('mcp-bridge', false)).toBe(true)
    const decision = r.canInvoke('mcp-bridge', 'call')
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toMatch(/未激活|停用|inactive/)
    expect(r.setActive('mcp-bridge', true)).toBe(true)
    expect(r.canInvoke('mcp-bridge', 'call')).toMatchObject({ allowed: true })
  })

  it('mcp 工具在总开关关闭时拒绝调用，且不触达 McpManager', async () => {
    // 单服务器扩展（生产里由 mcpManager 动态注册）——没有它，逐服务器裁决先拒
    pluginRegistry.register({
      name: 'mcp:fs',
      version: '1',
      kind: 'mcp',
      capabilities: [{ id: 'read_file', name: 'read', description: '', risk: 'high' }],
    })
    pluginRegistry.authorize('mcp:fs')
    // 默认启用：调用到达 McpManager（返回其桩数据——证明链路本身是通的）
    const on = await toolRegistry.execute(
      'mcp',
      { action: 'call', server: 'fs', tool: 'read_file', args: {} },
      { approved: true, approvalSource: 'user' },
    )
    expect(on.ok).toBe(true)
    expect(callToolMock).toHaveBeenCalledTimes(1)

    // 停用 mcp-bridge → 整类拒绝；单服务器扩展的存在不改变这一点
    expect(pluginRegistry.setActive('mcp-bridge', false)).toBe(true)
    try {
      callToolMock.mockClear()
      const off = await toolRegistry.execute(
        'mcp',
        { action: 'call', server: 'fs', tool: 'read_file', args: {} },
        { approved: true, approvalSource: 'user' },
      )
      expect(off.ok).toBe(false)
      expect(callToolMock).not.toHaveBeenCalled()
      // 负对照：去掉 tools.ts 入口的总开关检查 → off.ok=true 且 callTool 被调用 → 本断言红
    } finally {
      pluginRegistry.setActive('mcp-bridge', true)
    }
  })
})
