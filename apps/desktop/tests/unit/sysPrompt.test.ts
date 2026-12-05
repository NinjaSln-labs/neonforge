import { describe, it, expect } from 'vitest'
import { buildSysHint } from '../../src/renderer/sysPrompt'
import { parsePlanProposal } from '../../src/domain/planProposalParser'
import { parseCompletionClaim } from '../../src/domain/completionClaimParser'

// 2026-08-15 Q6：系统提示词外置——完整性锁定（防外置搬运丢规则）
// 2026-12-05 P1a 提示层清理：文本降级通道已从提示词退场（生产不可达）——断言改为协议工具口径；
// 长度硬断言 ≤2,500 字符（原 3,786——⑬⑭⑮ 重复 schema 与三段不可达通道是主要来源）。
describe('buildSysHint（提示词外置——完整性）', () => {
  it('核心规则齐全 + 变量注入', () => {
    const h = buildSysHint('【当前环境】node v20', '【已批准文件清单】a.js', '用中文回复用户')
    expect(h.role).toBe('system')
    expect(h.content).toContain('你是 NeonForge 搭档')
    expect(h.content).toContain('【当前环境】node v20') // envHint 注入
    expect(h.content).toContain('【已批准文件清单】a.js') // planHint 注入
    expect(h.content).toContain('用中文回复用户') // langRule 注入
    // V1.5 S3 + P3b（ADR-024）：协议工具契约锚点——propose_goal 已退场（合并卡唯一入口 propose_plan）
    expect(h.content).toContain('ask_user')
    expect(h.content).not.toContain('propose_goal')
    expect(h.content).toContain('propose_plan')
    expect(h.content).toContain('report_completion')
    expect(h.content).toContain('approve-files')
    expect(h.content).toContain('依据够后调用 propose_plan（goal 必填）') // research→propose 契约
    expect(h.content).toContain('确认这一张卡即同时确认目标与方案') // 合并卡语义
    expect(h.content).toContain('5173/5175')
    expect(h.content).toContain('start-server')
  })

  it('长度 ≤2,800 字符（P1a 压缩 + P2b 快速路径契约——防提示词回涨）', () => {
    const h = buildSysHint('', '', '', '【确认位】目标未确认。')
    expect(h.content.length).toBeLessThanOrEqual(2800)
  })

  it('文本降级通道已退场（不可达路径不教模型）', () => {
    const h = buildSysHint('', '', '')
    // 生产恒发 tools（DEEPSEEK_TOOL_CHOICE=auto）——文本标记只产 protocol.text_fallback + 引导，
    // 不再产生卡片；提示词不再教三种标记格式。
    expect(h.content).not.toContain('降级通道')
    expect(h.content).not.toContain('【目标确认：')
    expect(h.content).not.toContain('npm init')
    // 正文禁尖括号标签（candidates 文本标记同步退场）
    expect(h.content).not.toContain('<candidates>')
  })
})

// S2 spec TDD 网格：解析器保留（历史快照恢复 + 纯文本轮兜底探测消费——taskSnapshot / agentLoop），
// 提示词侧格式契约改为协议工具口径后，本组测试锁定「解析器仍可消费历史格式」（不回归）。
describe('文本解析器兼容（历史快照/兜底探测——非提示词契约）', () => {
  it('parsePlanProposal 仍可消费历史【执行方案】格式', () => {
    const sample = `【执行方案】
- src/a.ts（原因）
关键假设：
- 假设
验证计划：
- npm test
`
    const r = parsePlanProposal(sample)
    expect(r.ok).toBe(true)
  })

  it('parseCompletionClaim 仍可消费历史【已达成】格式', () => {
    const sample = `【已达成】
完成。
验证证据：
- npm test
遗留问题：
- 无
`
    const claim = parseCompletionClaim(sample)
    expect(claim).not.toBeNull()
  })
})

describe('ADR-010/A-024：sysPrompt 硬约束', () => {
  const hint = buildSysHint('', '', '')
  it('禁止确认暗号话术（⑳）', () => {
    expect(hint.content).toContain('严禁要求用户')
    expect(hint.content).toContain('输入特定文字')
  })
  it('verification 只收只读 shell 命令（原 21，并入 ⑮）', () => {
    expect(hint.content).toContain('禁止把 read/write/open/edit 等工具调用名填进 verification')
  })
  it('并行调用允许（③ 契约与实现一致——原「一次一个」已撤）', () => {
    expect(hint.content).toContain('可并行调用多个工具')
    expect(hint.content).not.toContain('工具一次调用一个')
  })
  it('ADR-023：任务大小判断 + 危险动作永远确认（提示层契约）', () => {
    expect(hint.content).toContain('先判断任务大小')
    expect(hint.content).toContain('intent:"quick"')
    expect(hint.content).toContain(
      '危险动作（删除类命令、项目根外的写入、外网请求、全局安装、发布/推送）',
    )
  })
})

// S5 真机 2026-12-01 P1-E：确认位状态注入——模型此前完全看不到 goalConfirmed/planConfirmed，
// 真机 seq 63（goalConfirmed=true）后模型仍回「请在确认卡点一下按钮」（seq 75）。
// 规则⑳ 原文案「用户文本回复永远不构成结构化确认」也与实现矛盾（useChatEngine 的
// isConfirmIntent 分流会把文本确认当成确认）——两处一并锁死。
describe('buildSysHint 确认位注入 + ⑳ 与文本确认实现一致（S5 P1-E）', () => {
  it('confirmHint 注入到系统提示（默认空串不注入——既有调用不受影响）', () => {
    const withHint = buildSysHint('', '', '', '【确认位】目标已确认、方案未确认。')
    expect(withHint.content).toContain('【确认位】目标已确认、方案未确认。')
    const without = buildSysHint('', '', '')
    expect(without.content).not.toContain('【确认位】')
  })
  it('⑳ 不再声称「文本回复永远不构成确认」（与 isConfirmIntent 文本确认通道一致）', () => {
    const c = buildSysHint('', '', '').content
    expect(c).not.toContain('用户文本回复永远不构成结构化确认')
    expect(c).toContain('两条等价通道')
  })
})
