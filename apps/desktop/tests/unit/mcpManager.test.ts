import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { McpConfigStore } from '../../src/main/mcpConfig'
import { McpManager, type McpClientFactory, type McpClientLike } from '../../src/main/mcpManager'
import { PluginRegistry, setPluginTimelineSink } from '../../src/main/pluginSystem'

class FakeClient implements McpClientLike {
  initialized = false
  closed = false
  calls: Array<{ tool: string; args: unknown }> = []
  private closeHandlers: Array<(reason: string) => void> = []
  constructor(
    readonly tools: Array<{ name: string; description?: string }>,
    private readonly failOnInit = false,
  ) {}
  async initialize(): Promise<unknown> {
    if (this.failOnInit) throw new Error('初始化失败')
    this.initialized = true
    return {}
  }
  async listTools() {
    return this.tools
  }
  async callTool(name: string, args: Record<string, unknown>) {
    this.calls.push({ tool: name, args })
    return { ok: true, data: { echoed: name } }
  }
  close(): void {
    this.closed = true
  }
  onClose(handler: (reason: string) => void): void {
    this.closeHandlers.push(handler)
  }
  /** 模拟传输层崩溃（子进程退出 / stdin 错误） */
  crash(reason: string): void {
    for (const h of this.closeHandlers) h(reason)
  }
}

let dir = ''
let registry: PluginRegistry
let manager: McpManager
let clients: FakeClient[]
let store: McpConfigStore

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'nf-mcp-mgr-'))
  store = new McpConfigStore(path.join(dir, 'mcp-servers.json'))
  store.save([
    { name: 'fs', command: 'fake-server' },
    { name: 'broken', command: 'fake-broken' },
  ])
  registry = new PluginRegistry()
  clients = []
  const factory: McpClientFactory = (config) => {
    const client =
      config.name === 'broken'
        ? new FakeClient([], true)
        : new FakeClient([{ name: 'read_file', description: '读文件' }])
    clients.push(client)
    return client
  }
  manager = new McpManager(store, registry, factory)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('McpManager（BC-13 集成编排）', () => {
  it('refresh：成功服务器注册扩展能力；第三方默认未授权', async () => {
    const result = await manager.refresh()
    expect(result.servers.map((s) => s.name)).toEqual(['fs', 'broken'])
    const fsStatus = result.servers.find((s) => s.name === 'fs')
    expect(fsStatus?.ok).toBe(true)
    expect(fsStatus?.tools).toHaveLength(1)
    const ext = registry.getExtension('mcp:fs')
    expect(ext?.kind).toBe('mcp')
    expect(ext?.status).toBe('active')
    expect(ext?.trust).toBe('untrusted')
    expect(ext?.capabilities.map((c) => c.id)).toEqual(['read_file'])
    expect(ext?.capabilities[0].risk).toBe('high')
  })

  it('失败隔离：一个服务器失败 → 标记 failed，另一服务器仍可用', async () => {
    const result = await manager.refresh()
    const broken = result.servers.find((s) => s.name === 'broken')
    expect(broken?.ok).toBe(false)
    expect(broken?.error).toMatch(/初始化失败/)
    expect(registry.getExtension('mcp:broken')?.status).toBe('failed')
    expect(registry.getExtension('mcp:fs')?.status).toBe('active')
  })

  it('callTool：路由到对应客户端；未连接返回错误', async () => {
    await manager.refresh()
    const result = await manager.callTool('fs', 'read_file', { path: 'a.txt' })
    expect(result).toMatchObject({ ok: true })
    const fsClient = clients.find((c) => c.calls.length > 0)
    expect(fsClient?.calls[0]).toEqual({ tool: 'read_file', args: { path: 'a.txt' } })
    expect(await manager.callTool('nope', 'x', {})).toMatchObject({ ok: false })
  })

  // ADR-017：配置删除服务器 → 扩展回收（不残留可调用能力）
  it('刷新回收：移除配置的服务器扩展被 unregister 并记录事件', async () => {
    const events: Array<{ type: string; detail: Record<string, unknown> }> = []
    setPluginTimelineSink((e) => events.push(e))
    try {
      await manager.refresh()
      expect(registry.getExtension('mcp:broken')).not.toBeNull()
      store.save([{ name: 'fs', command: 'fake-server' }])
      const result = await manager.refresh()
      expect(result.servers.map((s) => s.name)).toEqual(['fs'])
      expect(registry.getExtension('mcp:broken')).toBeNull()
      expect(events.some((e) => e.type === 'extension.unregistered')).toBe(true)
    } finally {
      setPluginTimelineSink(() => {})
    }
  })

  it('配置错误：不启动任何服务器并返回原因', async () => {
    const badPath = path.join(dir, 'bad.json')
    writeFileSync(badPath, '{invalid', { mode: 0o600 })
    const badStore = new McpConfigStore(badPath)
    const badManager = new McpManager(badStore, registry, () => new FakeClient([]))
    const result = await badManager.refresh()
    expect(result.servers).toEqual([])
    expect(result.configError).toMatch(/读取失败/)
  })

  // 2026-12-01 审计 P2：服务器崩溃后能力必须回收——原实现注册表照旧宣称可用，
  // 每次调用才在 RPC 层等满 15s 超时才失败。
  it('服务器崩溃 → 扩展标记 failed，后续调用立即得到「未连接」而不是超时', async () => {
    await manager.refresh()
    expect(registry.getExtension('mcp:fs')?.status).toBe('active')
    const fsClient = clients[0]!
    fsClient.crash('进程退出（code=1）')
    // 负对照：去掉 handleServerClose 订阅 → 状态仍 active（断言红），callTool 走旧 client
    const ext = registry.getExtension('mcp:fs')
    expect(ext?.status).toBe('failed')
    expect(ext?.failureReason ?? '').toMatch(/进程退出/)
    const r = await manager.callTool('fs', 'read_file', {})
    expect(r).toMatchObject({ ok: false })
    expect(String((r as { error: string }).error)).toMatch(/未连接/)
    expect(fsClient.calls).toHaveLength(0)
  })

  it('主动刷新关闭服务器不误标 failed（closeAll 先清表再 close）', async () => {
    await manager.refresh()
    const fsClient = clients[0]!
    // 在 close 回调**内部**检查注册表：先清表的顺序下 handleServerClose 会因身份
    // 不匹配提前返回（扩展仍 active）；旧顺序（先 close 后清表）此时表里还是旧
    // client → 扩展被误标 failed。刷新结束后的终态两者相同，只有回调内有区别。
    let statusAtClose: string | null = null
    const closeAllSpy = vi.spyOn(fsClient, 'close').mockImplementation(function (this: FakeClient) {
      fsClient.crash('客户端关闭')
      statusAtClose = registry.getExtension('mcp:fs')?.status ?? null
      this.closed = true
    })
    try {
      await manager.refresh()
      expect(closeAllSpy).toHaveBeenCalled()
      // 负对照：closeAll 改回「先 close 后清表」→ statusAtClose === 'failed'，本断言红
      expect(statusAtClose).toBe('active')
      expect(registry.getExtension('mcp:fs')?.status).toBe('active')
    } finally {
      closeAllSpy.mockRestore()
    }
  })
})
