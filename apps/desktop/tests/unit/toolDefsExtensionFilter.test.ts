// 2026-12-02：工具面按扩展可用性过滤（buildToolDefs）。
//
// 缺陷现场：`TOOL_DEFS` 是静态常量，`search` 无条件出现在模型工具面里。
// 但 `search` 的能力由 code-rag 扩展提供——`tools.ts` 执行前会查
// `pluginRegistry.canInvoke('code-rag','search')`。扩展被停用 / 未注册时，
// 模型仍看得到 search，调用必然返回「未知扩展：code-rag」，然后反复重试。
//
// 首次撞见是在性能回归门上：tool-execution.cjs 探针漏调 initPlugins()，
// 于是 search 20+3 次全部失败（「未知扩展：code-rag」）。探针已补上注册，
// 但产品侧同样需要「不可用就不暴露」。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { buildToolDefs, TOOL_DEFS } from '../../src/main/gateway'
import { pluginRegistry, initPlugins } from '../../src/main/pluginSystem'

const names = (defs: typeof TOOL_DEFS) => defs.map((d) => d.function.name)

describe('buildToolDefs（工具面按扩展可用性过滤）', () => {
  let wasActive: boolean | null = null
  beforeEach(() => {
    initPlugins()
    const info = pluginRegistry.getExtension('code-rag')
    wasActive = info ? info.active : null
  })
  afterEach(() => {
    // 还原（测试之间不互相污染）
    if (wasActive !== null) pluginRegistry.setActive('code-rag', wasActive)
  })

  it('code-rag 可用时：search 在工具面里（与静态 TOOL_DEFS 一致）', () => {
    pluginRegistry.setActive('code-rag', true)
    expect(names(buildToolDefs())).toContain('search')
    expect(names(buildToolDefs())).toEqual(names(TOOL_DEFS))
  })

  it('code-rag 停用时：search 被剔除，其余工具不受影响', () => {
    pluginRegistry.setActive('code-rag', false)
    const now = names(buildToolDefs())
    expect(now).not.toContain('search')
    // 其他工具一个不少（只有 search 声明了扩展依赖）
    const expected = names(TOOL_DEFS).filter((n) => n !== 'search')
    expect(now).toEqual(expected)
  })

  it('协议工具与核心工具永不因扩展状态被剔除', () => {
    pluginRegistry.setActive('code-rag', false)
    const now = names(buildToolDefs())
    for (const must of ['read', 'write', 'edit', 'bash', 'propose_plan']) {
      // P3b：propose_goal 已退场
      expect(now, `核心/协议工具 ${must} 不该被扩展过滤影响`).toContain(must)
    }
  })
})
