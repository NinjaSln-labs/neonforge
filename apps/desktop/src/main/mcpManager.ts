// BC-13 MCP 管理器：读取用户配置 → 连接 stdio 服务器 → 工具清单映射为扩展能力。
// 失败隔离：单个服务器失败只标记该扩展 failed，不影响其他服务器与应用。
// 安全：调用入口不在此处直接放行——ToolRegistry/IPC 必须先过授权与信任裁决。
import {
  createStdioTransport,
  McpClient,
  type McpServerConfig,
  type McpToolDescriptor,
} from './mcpClient.js'
import { McpConfigStore } from './mcpConfig.js'
import { pluginRegistry, PluginRegistry } from './pluginSystem.js'

export interface McpClientLike {
  initialize: () => Promise<unknown>
  listTools: () => Promise<McpToolDescriptor[]>
  callTool: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{ ok: boolean; data?: unknown; error?: string }>
  close: () => void
  /** 传输关闭（进程崩溃 / stdin 错误 / 用户关闭）——2026-12-01 审计 P2：
   *  原实现管理器不订阅：服务器崩溃后注册表照旧宣称能力可用，每次调用才在
   *  callTool 里失败一次（15s 超时），且下次 refresh 前不会恢复。 */
  onClose?: (handler: (reason: string) => void) => void
}

export type McpClientFactory = (config: McpServerConfig) => McpClientLike

export interface McpServerStatus {
  name: string
  ok: boolean
  tools: McpToolDescriptor[]
  error?: string
}

export interface McpRefreshResult {
  servers: McpServerStatus[]
  configError?: string
}

export class McpManager {
  private clients = new Map<string, McpClientLike>()
  private statuses: McpServerStatus[] = []
  private refreshPromise: Promise<McpRefreshResult> | null = null

  constructor(
    private readonly configStore: McpConfigStore,
    private readonly registry: PluginRegistry = pluginRegistry,
    private readonly factory: McpClientFactory = (config) =>
      new McpClient(createStdioTransport(config)),
  ) {}

  configPath(): string {
    return this.configStore.path()
  }

  listServers(): McpServerConfig[] {
    return this.configStore.load().servers
  }

  /** 保存用户配置（仅命令/参数/目录；不存凭据值） */
  saveConfig(
    input: unknown,
  ): { ok: true; servers: McpServerConfig[] } | { ok: false; error: string } {
    return this.configStore.save(input)
  }

  /** 拉取所有服务器工具清单并注册为扩展能力（并发保护：同一时刻只跑一次） */
  refresh(): Promise<McpRefreshResult> {
    if (this.refreshPromise) return this.refreshPromise
    this.refreshPromise = this.doRefresh().finally(() => {
      this.refreshPromise = null
    })
    return this.refreshPromise
  }

  private async doRefresh(): Promise<McpRefreshResult> {
    const previousServers = new Set(this.statuses.map((s) => s.name))
    this.closeAll()
    const loaded = this.configStore.load()
    if (loaded.error) return { servers: [], configError: loaded.error }
    const configured = new Set(loaded.servers.map((s) => s.name))
    for (const name of previousServers) {
      if (!configured.has(name)) this.registry.unregister(`mcp:${name}`)
    }
    const servers: McpServerStatus[] = []
    for (const config of loaded.servers) {
      const extName = `mcp:${config.name}`
      let client: McpClientLike | null = null
      try {
        client = this.factory(config)
        await client.initialize()
        const tools = await client.listTools()
        this.registry.register({
          name: extName,
          version: '0.1.0',
          kind: 'mcp',
          capabilities: tools.map((tool) => ({
            id: tool.name,
            name: tool.name,
            description: tool.description ?? '',
            risk: 'high' as const, // 外部进程能力：每次调用都过 BC-02 授权卡
            // 2026-11-30 审计修复（D9）：inputSchema 必须随能力描述入库——
            // 丢弃它等于让「能力描述不符」的校验没有可对的声明。
            ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
          })),
        })
        this.clients.set(config.name, client)
        // 2026-12-01 审计 P2：服务器崩溃后回收能力——把扩展标记 failed 并从客户端表移除，
        // 下次调用立刻得到「重新连接」的明确错误，而不是等满 15s 的 RPC 超时才失败。
        // closeAll() 自己触发的那次（refresh/退出）会走同一条路径，但那时 clients 已被清空，
        // 见 onClose 内的身份校验。
        client.onClose?.((reason) => this.handleServerClose(config.name, client!, reason))
        servers.push({ name: config.name, ok: true, tools })
      } catch (e) {
        try {
          client?.close()
        } catch {
          /* ignore */
        }
        const reason = e instanceof Error ? e.message : String(e)
        this.registry.markFailed(extName, reason)
        servers.push({ name: config.name, ok: false, tools: [], error: reason })
      }
    }
    this.statuses = servers
    return { servers }
  }

  // 2026-11-28 审计（D-1）：删 status()——mcp:status 通道已删，refresh() 返回同样数据。
  /** 传输关闭后回收：仅当登记的仍是这个 client（未被 refresh 替换）才标记失败。 */
  private handleServerClose(name: string, client: McpClientLike, reason: string): void {
    if (this.clients.get(name) !== client) return
    this.clients.delete(name)
    const extName = `mcp:${name}`
    try {
      this.registry.markFailed(extName, `服务器已断开：${reason}`)
    } catch {
      /* 状态记录失败不应影响其余服务器 */
    }
    this.statuses = this.statuses.map((s) =>
      s.name === name ? { ...s, ok: false, error: `服务器已断开：${reason}` } : s,
    )
  }

  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; data?: unknown; error?: string }> {
    const client = this.clients.get(serverName)
    if (!client) {
      return {
        ok: false,
        error: `MCP 服务器未连接：${serverName}——请先在设置页刷新 MCP 工具`,
      }
    }
    try {
      return await client.callTool(toolName, args ?? {})
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  closeAll(): void {
    // 2026-12-01 审计 P2：先清表再逐个 close——transport.close() 会同步触发 close 处理器，
    // 留着表项会让 handleServerClose 把「我们自己主动关闭」当成崩溃标记失败，
    // 紧接着的 refresh 又重新注册成功（一次无谓的 failed→ok 抖动）。
    const clients = [...this.clients.values()]
    this.clients.clear()
    for (const client of clients) {
      try {
        client.close()
      } catch {
        /* ignore */
      }
    }
  }
}
