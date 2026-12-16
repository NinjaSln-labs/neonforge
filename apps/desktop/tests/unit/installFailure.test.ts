// ADR-028（Flow 4 S12）：安装/启动失败三分支分类 + 安装命令映射。
// 纯函数——不碰 fs/electron。
import { describe, expect, it } from 'vitest'
import { classifyInstallFailure, installCommandFor } from '../../src/renderer/installFailure'

describe('classifyInstallFailure（ADR-028 三分支）', () => {
  it('EADDRINUSE → port-occupied（含「换个端口」动作）', () => {
    const f = classifyInstallFailure({
      error: 'Error: listen EADDRINUSE: address already in use :::5173',
    })
    expect(f.kind).toBe('port-occupied')
    expect(f.message).toContain('端口')
    expect(f.actions).toContain('change-port')
  })

  it('EACCES / permission denied → permission-denied（重试/详情/跳过）', () => {
    for (const err of ['EACCES: permission denied, mkdir', 'npm ERR! permission denied']) {
      const f = classifyInstallFailure({ error: err })
      expect(f.kind).toBe('permission-denied')
      expect(f.actions).toEqual(['retry', 'details', 'skip'])
    }
  })

  it('其他错误 → install-error；空输入同样按 install-error（未知不猜）', () => {
    expect(classifyInstallFailure({ error: 'npm ERR! code EMODULE' }).kind).toBe('install-error')
    const empty = classifyInstallFailure({})
    expect(empty.kind).toBe('install-error')
    expect(empty.details).toBe('')
  })

  it('端口判据优先于权限（文本同时出现时按端口——更具体的可行动作）', () => {
    const f = classifyInstallFailure({
      error: 'EADDRINUSE address already in use；同时 npm 提示 EACCES permission denied',
    })
    expect(f.kind).toBe('port-occupied')
  })

  it('详情尾部：最多 12 行（长输出截取末尾——错误一般在尾部）', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
    const f = classifyInstallFailure({ output: lines.join('\n') })
    const shown = f.details.split('\n')
    expect(shown.length).toBeLessThanOrEqual(12)
    expect(shown[shown.length - 1]).toBe('line 30')
  })

  it('安装命令按包管理器映射；缺省 npm', () => {
    expect(installCommandFor('pnpm')).toBe('pnpm install')
    expect(installCommandFor('yarn')).toBe('yarn install')
    expect(installCommandFor('npm')).toBe('npm install')
  })
})
