// BC-13 扩展与集成（目标态实现）：A16 扩展（Extension）。
// 不变量（I20）：
// - 只有已注册且 active 的扩展能力可被调用；未知扩展/能力 → 拒绝。
// - 激活/停用幂等；单个扩展失败只影响自身。
// - 第三方扩展首次调用外部能力必须经过用户授权；内置扩展按 BC-02 风险分级。
// - 本模块不持有 fs/process/network 权限——执行统一经 BC-02 ToolRegistry。

export type ExtensionKind = 'builtin' | 'mcp' | 'git'
export type ExtensionStatus = 'registered' | 'active' | 'inactive' | 'failed'
export type TrustLevel = 'builtin' | 'user-authorized' | 'untrusted'
export type CapabilityRisk = 'none' | 'low' | 'high'

export interface CapabilityDescriptor {
  /** 扩展内唯一能力标识（MCP 工具名 / git 子命令） */
  id: string
  name: string
  description: string
  /** BC-02 风险分级：none 只读；low 文件操作；high 命令/外部进程 */
  risk: CapabilityRisk
  /**
   * 2026-11-30 审计修复（D9）：参数契约（MCP `inputSchema` 原样保存）。
   * 原实现从 MCP 读到 inputSchema 后在注册时丢弃——spec「能力描述不符」Scenario
   * （调用参数超出已声明能力 → 拒绝）因此**永远无法成立**：没有声明可对。
   * 只有 MCP 能力带它（内置扩展的契约写在各 tool 的 schema 里）；undefined = 未声明，
   * 此时不做参数校验，但也不假装校验过。
   */
  inputSchema?: Record<string, unknown>
}

export interface ExtensionInput {
  id?: string
  name: string
  version: string
  kind?: ExtensionKind
  capabilities?: CapabilityDescriptor[]
  trust?: TrustLevel
}

export interface ExtensionState {
  id: string
  name: string
  version: string
  kind: ExtensionKind
  status: ExtensionStatus
  trust: TrustLevel
  capabilities: CapabilityDescriptor[]
  /** 能力集合指纹（id+risk 稳定排序）——授权范围与能力集合绑定 */
  capabilityDigest: string
  createdAt: string
  updatedAt: string
  failureReason?: string
  authorizedAt?: string
}

export interface InvocationDecision {
  allowed: boolean
  requiresApproval: boolean
  reason?: string
}

function requireText(value: string, field: string): string {
  const trimmed = String(value ?? '').trim()
  if (!trimmed) throw new TypeError(`扩展 ${field} 不能为空`)
  return trimmed
}

function normalizeCapabilities(input: CapabilityDescriptor[] = []): CapabilityDescriptor[] {
  const seen = new Set<string>()
  return input.map((cap) => {
    const id = requireText(cap.id, 'capability.id')
    if (seen.has(id)) throw new TypeError(`扩展能力重复：${id}`)
    seen.add(id)
    return {
      id,
      name: requireText(cap.name, 'capability.name'),
      description: String(cap.description ?? ''),
      risk: cap.risk,
      // 2026-11-30（D9）：参数契约随能力描述保留（原实现归一化时丢掉，校验无从谈起）
      ...(cap.inputSchema ? { inputSchema: cap.inputSchema } : {}),
    }
  })
}

/** 能力集合指纹：同一 id/risk 集合稳定；名称/描述变化不影响授权范围。
 *  2026-11-30（D9）：参数契约变化**属于**授权范围变化——扩展悄悄放宽声明参数
 *  （或收窄）必须让用户重新看一眼，因此 inputSchema 参与指纹。
 *  未声明 schema 时指纹保持原形态（`id:risk`）——不制造无意义的格式变更。 */
export function computeCapabilityDigest(capabilities: readonly CapabilityDescriptor[]): string {
  return capabilities
    .map((cap) =>
      cap.inputSchema
        ? `${cap.id}:${cap.risk}:${JSON.stringify(cap.inputSchema)}`
        : `${cap.id}:${cap.risk}`,
    )
    .sort()
    .join('|')
}

export function createExtension(input: ExtensionInput, at: string): ExtensionState {
  const name = requireText(input.name, 'name')
  const version = requireText(input.version, 'version')
  const kind = input.kind ?? 'builtin'
  const trust = input.trust ?? (kind === 'builtin' ? 'builtin' : 'untrusted')
  const capabilities = normalizeCapabilities(input.capabilities)
  return {
    id: (input.id ?? name).trim() || name,
    name,
    version,
    kind,
    status: 'registered',
    trust,
    capabilities,
    capabilityDigest: computeCapabilityDigest(capabilities),
    createdAt: at,
    updatedAt: at,
  }
}

export function activateExtension(state: ExtensionState, at: string): ExtensionState {
  if (state.status === 'active') return state // 幂等
  if (state.status === 'failed') {
    throw new TypeError(`扩展 ${state.name} 已失败，需重新注册后可激活`)
  }
  return { ...state, status: 'active', updatedAt: at, failureReason: undefined }
}

export function deactivateExtension(state: ExtensionState, at: string): ExtensionState {
  if (state.status === 'inactive' || state.status === 'registered') {
    return { ...state, status: 'inactive', updatedAt: at } // 幂等
  }
  if (state.status === 'failed') return state
  return { ...state, status: 'inactive', updatedAt: at }
}

export function markExtensionFailed(
  state: ExtensionState,
  reason: string,
  at: string,
): ExtensionState {
  return {
    ...state,
    status: 'failed',
    failureReason: String(reason || '未知错误'),
    updatedAt: at,
  }
}

export function updateCapabilities(
  state: ExtensionState,
  capabilities: CapabilityDescriptor[],
  at: string,
): ExtensionState {
  const normalized = normalizeCapabilities(capabilities)
  const nextDigest = computeCapabilityDigest(normalized)
  if (nextDigest === state.capabilityDigest) {
    return { ...state, capabilities: normalized, updatedAt: at }
  }
  // 能力集合变化 = 授权范围变化：第三方已授权状态回退，需用户重新授权；内置信任不变。
  const revoked = state.trust === 'user-authorized'
  return {
    ...state,
    capabilities: normalized,
    capabilityDigest: nextDigest,
    trust: revoked ? 'untrusted' : state.trust,
    authorizedAt: revoked ? undefined : state.authorizedAt,
    updatedAt: at,
  }
}

/** 用户显式授权第三方扩展（首次调用前的信任授予；内置扩展保持 builtin） */
export function grantTrust(state: ExtensionState, at: string): ExtensionState {
  if (state.kind === 'builtin' || state.trust === 'builtin') return state
  return { ...state, trust: 'user-authorized', authorizedAt: at, updatedAt: at }
}

/**
 * 2026-11-30 审计修复（D9）：能力描述 vs 实际调用参数的契约校验（spec「能力描述不符」）。
 *
 * 只校验 JSON Schema 里**能确定性判定**的部分：顶层 type / required / properties 白名单。
 * 这不是通用 JSON Schema 校验器——深层嵌套、oneOf、格式约束都不看。返回 null 表示通过或
 * 无法判定（未声明 schema = 不假装校验过）。
 *
 * 为什么要做：外部扩展的 inputSchema 之前根本没被保存，调用方可以随意塞参数，
 * 「超出已声明能力就拒绝」这句话在生产里从未生效。
 */
export function checkCapabilityArgs(
  capability: CapabilityDescriptor,
  args: Record<string, unknown>,
): string | null {
  const schema = capability.inputSchema
  if (!schema) return null
  const type = schema.type
  if (typeof type === 'string' && type !== 'object') {
    return `能力 ${capability.id} 声明参数类型为 ${type}，实际传入对象`
  }
  const required = schema.required
  if (Array.isArray(required)) {
    const missing = required.filter((k) => typeof k === 'string' && !(k in args))
    if (missing.length > 0) return `能力 ${capability.id} 缺少必填参数：${missing.join('、')}`
  }
  // additionalProperties 显式为 false 时才拒绝未声明字段（默认允许——JSON Schema 语义）
  const props = schema.properties
  if (schema.additionalProperties === false && props && typeof props === 'object') {
    const declared = new Set(Object.keys(props as Record<string, unknown>))
    const extra = Object.keys(args).filter((k) => !declared.has(k))
    if (extra.length > 0) return `能力 ${capability.id} 不接受参数：${extra.join('、')}`
  }
  return null
}

/**
 * 能力调用裁决（不执行）：
 * - 未激活 → 拒绝；
 * - 未知能力 → 拒绝；
 * - 第三方未授权 → 拒绝并标记需要授权（用户授权后重试）；
 * - 其余按风险：none 免授权，low/high 交由 BC-02 授权卡。
 */
export function decideInvocation(state: ExtensionState, capabilityId: string): InvocationDecision {
  if (state.status !== 'active') {
    return { allowed: false, requiresApproval: false, reason: `扩展未激活：${state.name}` }
  }
  const capability = state.capabilities.find((c) => c.id === capabilityId)
  if (!capability) {
    return {
      allowed: false,
      requiresApproval: false,
      reason: `扩展能力不存在：${state.name}/${capabilityId}`,
    }
  }
  if (state.trust === 'untrusted') {
    return {
      allowed: false,
      requiresApproval: true,
      reason: `第三方扩展首次调用需用户授权：${state.name}`,
    }
  }
  if (capability.risk === 'none') return { allowed: true, requiresApproval: false }
  return { allowed: true, requiresApproval: true }
}

/** 扩展快照（UI/审计用；capabilities 为浅拷贝防外部改写） */
export function describeExtension(state: ExtensionState): ExtensionState {
  return { ...state, capabilities: state.capabilities.map((c) => ({ ...c })) }
}
