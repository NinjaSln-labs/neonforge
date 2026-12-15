// 2026-12-15（V1.5 Flow 5③）：失败包四段映射单测（failurePackage.ts 纯函数）。
// 语义来源：docs/product/02-components.md §12 ErrorBanner；ADR-025 同批裁定（cancelled 不是失败）。
import { describe, expect, it } from 'vitest'
import { buildFailurePackage } from '../../src/renderer/failurePackage'

describe('buildFailurePackage（失败包四段映射）', () => {
  it('网络类错误 → warning + 四段齐全 + 重试/关闭', () => {
    const p = buildFailurePackage({ errorType: 'network', partial: false, producedFiles: 0 })
    expect(p).not.toBeNull()
    expect(p!.severity).toBe('warning')
    expect(p!.title).toContain('网络')
    expect(p!.impact).toContain('本轮没有写入文件')
    expect(p!.recovery).toBe('无需回滚。')
    expect(p!.actions).toEqual(['retry', 'dismiss'])
    expect(p!.errorType).toBe('network')
  })

  it('service → 标题人话 + 影响陈述无写入事实', () => {
    const p = buildFailurePackage({ errorType: 'service', partial: true, producedFiles: 0 })
    expect(p!.title).toContain('服务暂时不可用')
    expect(p!.impact).toBe('本轮没有写入文件——已产出的对话内容保留。')
  })

  it('key-invalid → error 档 + 更新 Key 动作（不提供重试）', () => {
    const p = buildFailurePackage({ errorType: 'key-invalid', partial: false, producedFiles: 0 })
    expect(p!.severity).toBe('error')
    expect(p!.actions).toEqual(['update-key', 'dismiss'])
    expect(p!.title).toContain('API Key')
  })

  it('有写入 → 影响带文件数、回滚点指向产物区回滚', () => {
    const p = buildFailurePackage({ errorType: 'service', partial: true, producedFiles: 3 })
    expect(p!.impact).toBe('本轮已写入 3 个文件——已产出的对话内容保留。')
    expect(p!.recovery).toContain('回滚本轮 3 处写入')
  })

  it('unknown / empty-response → 各有专属标题', () => {
    expect(
      buildFailurePackage({ errorType: 'unknown', partial: false, producedFiles: 0 })!.title,
    ).toContain('刚才出错了')
    expect(
      buildFailurePackage({ errorType: 'empty-response', partial: false, producedFiles: 0 })!.title,
    ).toContain('没有返回内容')
  })

  it('cancelled → null（用户停止不是失败）', () => {
    expect(
      buildFailurePackage({ errorType: 'cancelled', partial: true, producedFiles: 1 }),
    ).toBeNull()
  })

  it('空/缺失错误类型 → null（无可陈述的事实）', () => {
    expect(buildFailurePackage({ errorType: '', partial: false, producedFiles: 0 })).toBeNull()
    expect(buildFailurePackage({ errorType: null, partial: false, producedFiles: 0 })).toBeNull()
    expect(
      buildFailurePackage({ errorType: undefined, partial: true, producedFiles: 2 }),
    ).toBeNull()
  })

  it('负值/小数文件数被归一为 0 / 整数（防御性）', () => {
    const p = buildFailurePackage({ errorType: 'service', partial: false, producedFiles: -2 })
    expect(p!.impact).toBe('本轮没有写入文件，也没有产出回复内容。')
    expect(p!.recovery).toBe('无需回滚。')
    const p2 = buildFailurePackage({ errorType: 'service', partial: true, producedFiles: 2.7 })
    expect(p2!.impact).toContain('2 个文件')
  })
})
